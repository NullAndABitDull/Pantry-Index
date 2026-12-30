const DB_NAME = "pantry-db";
const DB_VERSION = 1;

export const CATEGORIES = [
  "Produce",
  "Dairy & Eggs",
  "Dry Goods",
  "Protein",
  "Condiments",
  "Other"
];

let dbPromise = null;

export function makeNameKey(name) {
  return String(name || "")
    .toLowerCase()
    .trim()
    .replace(/\s+/g, " ");
}

export function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains("pantry")) {
        const pantry = db.createObjectStore("pantry", { keyPath: "id", autoIncrement: true });
        pantry.createIndex("nameKey_unit", ["nameKey", "unit"], { unique: true });
      }
      if (!db.objectStoreNames.contains("recipes")) {
        db.createObjectStore("recipes", { keyPath: "id", autoIncrement: true });
      }
      if (!db.objectStoreNames.contains("plan")) {
        db.createObjectStore("plan", { keyPath: "id", autoIncrement: true });
      }
      if (!db.objectStoreNames.contains("settings")) {
        db.createObjectStore("settings", { keyPath: "key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

function reqPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// Generic helpers
export async function getAll(storeName) {
  const db = await openDB();
  const tx = db.transaction(storeName, "readonly");
  return reqPromise(tx.objectStore(storeName).getAll());
}

export async function getById(storeName, id) {
  const db = await openDB();
  const tx = db.transaction(storeName, "readonly");
  return reqPromise(tx.objectStore(storeName).get(id));
}

export async function putItem(storeName, value) {
  const db = await openDB();
  const tx = db.transaction(storeName, "readwrite");
  const id = await reqPromise(tx.objectStore(storeName).put(value));
  await txDone(tx);
  return id;
}

export async function deleteItem(storeName, id) {
  const db = await openDB();
  const tx = db.transaction(storeName, "readwrite");
  tx.objectStore(storeName).delete(id);
  await txDone(tx);
}

// Settings helpers
export async function getSetting(key, fallback = "") {
  const rec = await getById("settings", key);
  return rec ? rec.value : fallback;
}

export async function setSetting(key, value) {
  return putItem("settings", { key, value });
}

// Pantry helpers (unique on nameKey + unit)
export async function upsertPantryItem({ id, name, unit, quantity, category }) {
  const nameKey = makeNameKey(name);
  const cleanQty = Math.max(0, Number(quantity) || 0);
  const cleanCat = CATEGORIES.includes(category) ? category : "Other";
  const db = await openDB();
  const tx = db.transaction("pantry", "readwrite");
  const store = tx.objectStore("pantry");

  if (id) {
    const existing = await reqPromise(store.get(id));
    if (existing) {
      store.put({
        ...existing,
        name: name.trim(),
        nameKey,
        unit,
        quantity: cleanQty,
        category: cleanCat
      });
      await txDone(tx);
      return id;
    }
  }

  const index = store.index("nameKey_unit");
  const match = await reqPromise(index.get([nameKey, unit]));
  if (match) {
    store.put({
      ...match,
      name: name.trim(),
      quantity: cleanQty,
      category: cleanCat
    });
    await txDone(tx);
    return match.id;
  }

  const newId = await reqPromise(
    store.add({
      name: name.trim(),
      nameKey,
      unit,
      quantity: cleanQty,
      category: cleanCat
    })
  );
  await txDone(tx);
  return newId;
}

export async function addToPantryStock({ name, nameKey, unit, amount, category = "Other" }) {
  const addQty = Math.max(0, Number(amount) || 0);
  const key = nameKey || makeNameKey(name);
  const db = await openDB();
  const tx = db.transaction("pantry", "readwrite");
  const store = tx.objectStore("pantry");
  const idx = store.index("nameKey_unit");
  const existing = await reqPromise(idx.get([key, unit]));
  if (existing) {
    store.put({
      ...existing,
      quantity: Math.round((Number(existing.quantity) + addQty) * 100) / 100
    });
  } else {
    store.add({
      name: name.trim(),
      nameKey: key,
      unit,
      quantity: addQty,
      category: CATEGORIES.includes(category) ? category : "Other"
    });
  }
  await txDone(tx);
}

// Delete recipe + its planned entries in one transaction
export async function deleteRecipeAndPlan(recipeId) {
  const db = await openDB();
  const tx = db.transaction(["recipes", "plan"], "readwrite");
  tx.objectStore("recipes").delete(recipeId);
  const planStore = tx.objectStore("plan");
  const plans = await reqPromise(planStore.getAll());
  for (const p of plans) {
    if (p.recipeId === recipeId) {
      planStore.delete(p.id);
    }
  }
  await txDone(tx);
}

// Mark dish cooked in a single transaction
export async function markPlanCooked(planId, computeDeductionsFn) {
  const db = await openDB();
  const tx = db.transaction(["plan", "recipes", "pantry"], "readwrite");
  const planStore = tx.objectStore("plan");
  const recipeStore = tx.objectStore("recipes");
  const pantryStore = tx.objectStore("pantry");

  const plan = await reqPromise(planStore.get(planId));
  if (!plan || plan.status === "cooked") {
    await txDone(tx);
    return { ok: false, reason: "already_cooked" };
  }

  const recipe = await reqPromise(recipeStore.get(plan.recipeId));
  if (!recipe) {
    await txDone(tx);
    return { ok: false, reason: "missing_recipe" };
  }

  const pantryItems = await reqPromise(pantryStore.getAll());
  const { updatedPantry, deducted } = computeDeductionsFn(pantryItems, recipe, plan.servings);

  for (const item of updatedPantry) {
    pantryStore.put(item);
  }

  planStore.put({
    ...plan,
    status: "cooked",
    cookedAt: new Date().toISOString(),
    deducted
  });

  await txDone(tx);
  return { ok: true, deducted };
}

// Undo cooked dish in a single transaction
export async function undoPlanCooked(planId) {
  const db = await openDB();
  const tx = db.transaction(["plan", "pantry"], "readwrite");
  const planStore = tx.objectStore("plan");
  const pantryStore = tx.objectStore("pantry");

  const plan = await reqPromise(planStore.get(planId));
  if (!plan || plan.status !== "cooked") {
    await txDone(tx);
    return { ok: false };
  }

  const idx = pantryStore.index("nameKey_unit");
  for (const d of plan.deducted || []) {
    if (!d.quantity || d.quantity <= 0) continue;
    const match = await reqPromise(idx.get([d.nameKey, d.unit]));
    if (match) {
      pantryStore.put({
        ...match,
        quantity: Math.round((Number(match.quantity) + Number(d.quantity)) * 100) / 100
      });
    } else {
      pantryStore.add({
        name: d.nameKey,
        nameKey: d.nameKey,
        unit: d.unit,
        quantity: Number(d.quantity),
        category: "Other"
      });
    }
  }

  planStore.put({
    ...plan,
    status: "planned",
    cookedAt: null,
    deducted: []
  });

  await txDone(tx);
  return { ok: true };
}

// Backup export (excludes geminiKey)
export async function exportBackupData() {
  const [pantry, recipes, plan, geminiModel, lastBackupAt] = await Promise.all([
    getAll("pantry"),
    getAll("recipes"),
    getAll("plan"),
    getSetting("geminiModel", ""),
    getSetting("lastBackupAt", "")
  ]);
  return {
    app: "pantry-recipe-book",
    version: 1,
    exportedAt: new Date().toISOString(),
    pantry,
    recipes,
    plan,
    settings: {
      geminiModel,
      lastBackupAt: new Date().toISOString()
    }
  };
}

export async function importBackupData(payload) {
  if (
    !payload ||
    typeof payload !== "object" ||
    !Array.isArray(payload.pantry) ||
    !Array.isArray(payload.recipes) ||
    !Array.isArray(payload.plan)
  ) {
    throw new Error("Invalid backup file format.");
  }
  const db = await openDB();
  const tx = db.transaction(["pantry", "recipes", "plan", "settings"], "readwrite");
  tx.objectStore("pantry").clear();
  tx.objectStore("recipes").clear();
  tx.objectStore("plan").clear();

  for (const item of payload.pantry) tx.objectStore("pantry").put(item);
  for (const r of payload.recipes) tx.objectStore("recipes").put(r);
  for (const p of payload.plan) tx.objectStore("plan").put(p);

  if (payload.settings?.geminiModel) {
    tx.objectStore("settings").put({ key: "geminiModel", value: payload.settings.geminiModel });
  }
  tx.objectStore("settings").put({ key: "lastBackupAt", value: new Date().toISOString() });
  await txDone(tx);
}

// Clear only pantry-db and pantry- prefixed localStorage keys (never localStorage.clear())
export async function clearAllPantryData() {
  const db = await openDB();
  const tx = db.transaction(["pantry", "recipes", "plan", "settings"], "readwrite");
  tx.objectStore("pantry").clear();
  tx.objectStore("recipes").clear();
  tx.objectStore("plan").clear();
  tx.objectStore("settings").clear();
  await txDone(tx);

  for (let i = localStorage.length - 1; i >= 0; i--) {
    const k = localStorage.key(i);
    if (k && k.startsWith("pantry-")) {
      localStorage.removeItem(k);
    }
  }
}
