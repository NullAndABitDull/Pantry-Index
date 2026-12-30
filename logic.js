export function makeNameKey(name) {
  return String(name || "")
    .toLowerCase()
    .trim()
    .replace(/\s+/g, " ");
}

export function ceilEpsilon(value) {
  return Math.ceil((Number(value) || 0) - 1e-9);
}

export function calculateGroceries(pantryItems, recipes, planEntries) {
  const recipeMap = new Map(recipes.map((r) => [r.id, r]));
  const stockMap = new Map();

  for (const item of pantryItems) {
    const key = `${item.nameKey}||${item.unit}`;
    stockMap.set(key, {
      quantity: Number(item.quantity) || 0,
      category: item.category || "Other",
      name: item.name
    });
  }

  const needMap = new Map();
  const tasteMap = new Map();

  for (const entry of planEntries) {
    if (entry.status !== "planned") continue;
    const recipe = recipeMap.get(entry.recipeId);
    if (!recipe) continue;
    const baseServings = Math.max(1, Number(recipe.baseServings) || 1);
    const scale = (Number(entry.servings) || 0) / baseServings;
    if (scale <= 0) continue;

    for (const ing of recipe.ingredients || []) {
      const nameKey = ing.nameKey || makeNameKey(ing.name);
      if (!nameKey) continue;
      if (ing.unit === "taste") {
        if (!tasteMap.has(nameKey)) {
          tasteMap.set(nameKey, { name: ing.name, nameKey });
        }
        continue;
      }

      const unit = ing.unit === "pc" ? "pc" : "g";
      const key = `${nameKey}||${unit}`;
      const prev = needMap.get(key) || {
        name: ing.name,
        nameKey,
        unit,
        need: 0,
        category: ing.category || "Other"
      };
      // Match cook deduction rounding: ceilEpsilon per recipe serving scale
      const scaledNeed = ceilEpsilon((Number(ing.quantity) || 0) * scale);
      prev.need += scaledNeed;
      if (prev.category === "Other" && ing.category && ing.category !== "Other") {
        prev.category = ing.category;
      }
      needMap.set(key, prev);
    }
  }

  const missingItems = [];
  for (const [key, req] of needMap.entries()) {
    const stockInfo = stockMap.get(key);
    const stockQty = stockInfo ? stockInfo.quantity : 0;
    const rawMissing = req.need - stockQty;
    if (rawMissing > 1e-9) {
      missingItems.push({
        name: stockInfo?.name || req.name,
        nameKey: req.nameKey,
        unit: req.unit,
        need: ceilEpsilon(req.need),
        stock: stockQty,
        missing: ceilEpsilon(rawMissing),
        category: stockInfo?.category || req.category || "Other"
      });
    }
  }

  const grouped = new Map();
  for (const item of missingItems) {
    if (!grouped.has(item.category)) grouped.set(item.category, []);
    grouped.get(item.category).push(item);
  }

  for (const arr of grouped.values()) {
    arr.sort((a, b) => a.name.localeCompare(b.name));
  }

  return {
    missingItems,
    grouped,
    tasteItems: Array.from(tasteMap.values()).sort((a, b) => a.name.localeCompare(b.name))
  };
}

export function getReadyRecipes(pantryItems, recipes) {
  const stockMap = new Map();
  for (const item of pantryItems) {
    stockMap.set(`${item.nameKey}||${item.unit}`, Number(item.quantity) || 0);
  }

  return recipes.filter((recipe) => {
    const nonTaste = (recipe.ingredients || []).filter((ing) => ing.unit !== "taste");
    if (nonTaste.length === 0) return false;
    return nonTaste.every((ing) => {
      const nameKey = ing.nameKey || makeNameKey(ing.name);
      const unit = ing.unit === "pc" ? "pc" : "g";
      const need = ceilEpsilon(Number(ing.quantity) || 0);
      if (need <= 0) return true;
      const have = stockMap.get(`${nameKey}||${unit}`) || 0;
      return have + 1e-9 >= need;
    });
  });
}

export function computeCookDeductions(pantryItems, recipe, servings) {
  const baseServings = Math.max(1, Number(recipe.baseServings) || 1);
  const scale = (Number(servings) || 0) / baseServings;

  const updatedPantry = pantryItems.map((p) => ({ ...p }));
  const indexMap = new Map(updatedPantry.map((p, i) => [`${p.nameKey}||${p.unit}`, i]));
  const deducted = [];

  for (const ing of recipe.ingredients || []) {
    if (ing.unit === "taste") continue;
    const nameKey = ing.nameKey || makeNameKey(ing.name);
    const unit = ing.unit === "pc" ? "pc" : "g";
    // Use ceilEpsilon so what is shown as "Need X" and bought as "X" deducts exactly X (leaving 0)
    const needed = ceilEpsilon((Number(ing.quantity) || 0) * scale);
    if (needed <= 0) continue;

    const idx = indexMap.get(`${nameKey}||${unit}`);
    if (idx === undefined) continue;

    const item = updatedPantry[idx];
    const current = Number(item.quantity) || 0;
    const actualDeduct = Math.min(current, needed);
    const remaining = Math.round((current - actualDeduct) * 100) / 100;
    item.quantity = remaining <= 1e-9 ? 0 : remaining;

    if (actualDeduct > 0) {
      deducted.push({
        name: item.name,
        nameKey,
        unit,
        category: item.category || "Other",
        quantity: Math.round(actualDeduct * 100) / 100
      });
    }
  }

  return { updatedPantry, deducted };
}
