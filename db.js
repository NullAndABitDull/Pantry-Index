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
    tx.onabort = () => reject(tx.error || new Error("Transaction aborted."));
  });
}

function reqPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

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

export async function deletePantryItems(ids) {
  if (!Array.isArray(ids) || ids.length === 0) return;
  const db = await openDB();
  const tx = db.transaction("pantry", "readwrite");
  const store = tx.objectStore("pantry");
  for (const id of ids) {
    store.delete(id);
  }
  await txDone(tx);
}

export async function getSetting(key, fallback = "") {
  const rec = await getById("settings", key);
  return rec ? rec.value : fallback;
}

export async function setSetting(key, value) {
  return putItem("settings", { key, value });
}

function isValidKeyValue(v) {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

export function validateBackupPayload(payload) {
  if (!payload || typeof payload !== "object") {
    throw new Error("Invalid backup file format.");
  }
  if (payload.app !== "pantry-recipe-book") {
    throw new Error("Backup app identifier does not match.");
  }
  if (payload.version !== 1) {
    throw new Error("Unsupported backup version.");
  }
  if (!Array.isArray(payload.pantry) || !Array.isArray(payload.recipes) || !Array.isArray(payload.plan)) {
    throw new Error("Backup is missing pantry, recipes, or plan arrays.");
  }

  for (const item of payload.pantry) {
    if (!item || typeof item !== "object") throw new Error("Invalid pantry record.");
    if (item.id !== undefined && !isValidKeyValue(item.id)) throw new Error("Invalid pantry id.");
    if (typeof item.name !== "string" || !item.name.trim()) throw new Error("Invalid pantry name.");
    if (item.unit !== "g" && item.unit !== "pc") throw new Error("Invalid pantry unit.");
    if (typeof item.quantity !== "number" || !Number.isFinite(item.quantity)) throw new Error("Invalid pantry quantity.");
  }

  for (const r of payload.recipes) {
    if (!r || typeof r !== "object") throw new Error("Invalid recipe record.");
    if (r.id !== undefined && !isValidKeyValue(r.id)) throw new Error("Invalid recipe id.");
    if (typeof r.title !== "string" || !r.title.trim()) throw new Error("Invalid recipe title.");
    if (!Array.isArray(r.ingredients)) throw new Error("Invalid recipe ingredients.");
  }

  for (const p of payload.plan) {
    if (!p || typeof p !== "object") throw new Error("Invalid plan record.");
    if (p.id !== undefined && !isValidKeyValue(p.id)) throw new Error("Invalid plan id.");
    if (p.status !== "planned" && p.status !== "cooked") throw new Error("Invalid plan status.");
    if (typeof p.servings !== "number" || !Number.isFinite(p.servings)) throw new Error("Invalid plan servings.");
  }
}

export async function upsertPantryItem({ id, name, unit, quantity, category, onDuplicate }) {
  const trimmedName = String(name || "").trim();
  const nameKey = makeNameKey(trimmedName);
  if (!nameKey) throw new Error("Item name is required.");
  const cleanQty = Math.max(0, Number(quantity) || 0);
  const cleanCat = CATEGORIES.includes(category) ? category : "Other";

  const db = await openDB();
  const tx = db.transaction("pantry", "readwrite");
  const store = tx.objectStore("pantry");
  const index = store.index("nameKey_unit");

  try {
    if (id !== undefined && id !== null) {
      const existing = await reqPromise(store.get(id));
      if (!existing) throw new Error("Pantry item not found.");

      if (cleanQty <= 1e-9) {
        store.delete(id);
        await txDone(tx);
        return { action: "removed", id };
      }

      const conflict = await reqPromise(index.get([nameKey, unit]));
      if (conflict && conflict.id !== id) {
        throw new Error(`"${trimmedName}" (${unit}) already exists in your pantry.`);
      }

      store.put({
        ...existing,
        name: trimmedName,
        nameKey,
        unit,
        quantity: cleanQty,
        category: cleanCat
      });
      await txDone(tx);
      return { action: "updated", id };
    }

    if (cleanQty <= 1e-9) {
      tx.abort();
      return { action: "ignored" };
    }

    const match = await reqPromise(index.get([nameKey, unit]));
    if (match) {
      const shouldAdd = typeof onDuplicate === "function" ? await onDuplicate(match, cleanQty) : false;
      if (!shouldAdd) {
        tx.abort();
        return { action: "cancelled", id: match.id };
      }
      const nextQty = Math.round((Number(match.quantity) + cleanQty) * 100) / 100;
      store.put({
        ...match,
        name: trimmedName,
        quantity: nextQty,
        category: cleanCat
      });
      await txDone(tx);
      return { action: "added", id: match.id, quantity: nextQty };
    }

    const newId = await reqPromise(
      store.add({
        name: trimmedName,
        nameKey,
        unit,
        quantity: cleanQty,
        category: cleanCat
      })
    );
    await txDone(tx);
    return { action: "created", id: newId };
  } catch (err) {
    try { tx.abort(); } catch {}
    throw err;
  }
}

export async function addToPantryStock({ name, nameKey, unit, amount, category = "Other" }) {
  const addQty = Math.max(0, Number(amount) || 0);
  if (addQty <= 1e-9) return;
  const key = nameKey || makeNameKey(name);
  const db = await openDB();
  const tx = db.transaction("pantry", "readwrite");
  const store = tx.objectStore("pantry");
  const idx = store.index("nameKey_unit");
  const existing = await reqPromise(idx.get([key, unit]));
  if (existing) {
    store.put({
      ...existing,
      quantity: Math.round((Number(existing.quantity) + addQty) * 100) / 100,
      category: existing.category !== "Other" ? existing.category : (CATEGORIES.includes(category) ? category : "Other")
    });
  } else {
    store.add({
      name: String(name || "").trim(),
      nameKey: key,
      unit,
      quantity: addQty,
      category: CATEGORIES.includes(category) ? category : "Other"
    });
  }
  await txDone(tx);
}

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
    if (Number(item.quantity) <= 1e-9) {
      if (item.id !== undefined) pantryStore.delete(item.id);
    } else {
      pantryStore.put(item);
    }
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
      const displayName = d.name || (d.nameKey ? d.nameKey.charAt(0).toUpperCase() + d.nameKey.slice(1) : "Item");
      pantryStore.add({
        name: displayName,
        nameKey: d.nameKey,
        unit: d.unit,
        quantity: Number(d.quantity),
        category: CATEGORIES.includes(d.category) ? d.category : "Other"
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
      lastBackupAt
    }
  };
}

export async function importBackupData(payload) {
  validateBackupPayload(payload);

  const db = await openDB();
  const tx = db.transaction(["pantry", "recipes", "plan", "settings"], "readwrite");
  try {
    tx.objectStore("pantry").clear();
    tx.objectStore("recipes").clear();
    tx.objectStore("plan").clear();

    for (const item of payload.pantry) {
      if (Number(item.quantity) > 1e-9) {
        tx.objectStore("pantry").put(item);
      }
    }
    for (const r of payload.recipes) tx.objectStore("recipes").put(r);
    for (const p of payload.plan) tx.objectStore("plan").put(p);

    if (payload.settings?.geminiModel) {
      tx.objectStore("settings").put({ key: "geminiModel", value: payload.settings.geminiModel });
    }
    tx.objectStore("settings").put({ key: "lastBackupAt", value: new Date().toISOString() });
    await txDone(tx);
  } catch (err) {
    try { tx.abort(); } catch {}
    throw err;
  }
}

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
