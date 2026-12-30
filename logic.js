export function makeNameKey(name) {
  return String(name || "")
    .toLowerCase()
    .trim()
    .replace(/\s+/g, " ");
}

/**
 * Calculate live consolidated grocery list from pantry, recipes, and plan.
 * Rules:
 * - need = sum over planned dishes of (quantity * servings / baseServings), matched on nameKey + unit
 * - missing = max(0, need - stock), rounded UP to a whole g or pc
 * - 'taste' items listed separately as "check you have these"
 */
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
      const prev = needMap.get(key) || { name: ing.name, nameKey, unit, need: 0 };
      prev.need += (Number(ing.quantity) || 0) * scale;
      needMap.set(key, prev);
    }
  }

  const missingItems = [];
  for (const [key, req] of needMap.entries()) {
    const stockInfo = stockMap.get(key);
    const stockQty = stockInfo ? stockInfo.quantity : 0;
    const rawMissing = req.need - stockQty;
    if (rawMissing > 0) {
      missingItems.push({
        name: stockInfo?.name || req.name,
        nameKey: req.nameKey,
        unit: req.unit,
        need: Math.round(req.need * 100) / 100,
        stock: stockQty,
        missing: Math.ceil(rawMissing),
        category: stockInfo?.category || "Other"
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

/**
 * Pure deduction calculation for marking a dish as cooked.
 * Floors pantry stock at 0 and records exact deducted amounts for Undo.
 */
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
    const needed = (Number(ing.quantity) || 0) * scale;
    if (needed <= 0) continue;

    const idx = indexMap.get(`${nameKey}||${unit}`);
    if (idx === undefined) continue;

    const item = updatedPantry[idx];
    const current = Number(item.quantity) || 0;
    const actualDeduct = Math.min(current, needed);
    item.quantity = Math.max(0, Math.round((current - actualDeduct) * 100) / 100);

    if (actualDeduct > 0) {
      deducted.push({
        nameKey,
        unit,
        quantity: Math.round(actualDeduct * 100) / 100
      });
    }
  }

  return { updatedPantry, deducted };
}
