import {
  CATEGORIES,
  makeNameKey,
  getAll,
  putItem,
  getSetting,
  setSetting,
  upsertPantryItem,
  addToPantryStock,
  deleteItem,
  deletePantryItems,
  deleteRecipeAndPlan,
  markPlanCooked,
  exportBackupData,
  importBackupData,
  clearAllPantryData
} from "./db.js";
import { calculateGroceries, computeCookDeductions, getReadyRecipes, ceilEpsilon } from "./logic.js";
import { listGeminiModels, importRecipeWithAI, guessCategoryByName } from "./ai.js";

const TAB_ORDER = ["pantry", "recipes", "cook", "groceries", "settings"];
const TAB_TITLES = {
  pantry: "Pantry",
  recipes: "Recipes",
  cook: "Cook",
  groceries: "Groceries",
  settings: "Settings"
};

const state = {
  tab: "pantry",
  pantryCategory: "All",
  pantrySearch: "",
  pantrySelectMode: false,
  selectedPantryIds: new Set(),
  recipeType: "food",
  recipeSearch: "",
  recipeCategory: "All",
  recipeIngredientFilter: "",
  pantry: [],
  recipes: [],
  plan: []
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function capitalizeFirst(str) {
  const s = String(str || "").trim();
  if (!s) return "";
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function showToast(msg) {
  const t = document.getElementById("toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => t.classList.add("hidden"), 2400);
}

// Theme management (prefixed keys: pantry-appearance-mode, pantry-theme, pantry-custom-colors)
const DEFAULT_THEME_COLORS = {
  day: {
    primary: "#10233F",
    accent: "#B08D57",
    bg: "#F7F4ED",
    surface: "#FFFDF9"
  },
  night: {
    primary: "#D4AF6A",
    accent: "#D4AF6A",
    bg: "#0B1424",
    surface: "#132038"
  }
};

function isValidHexColor(val) {
  return typeof val === "string" && /^#[0-9a-fA-F]{6}$/.test(val.trim());
}

function getCustomPalette() {
  try {
    const raw = localStorage.getItem("pantry-custom-colors");
    const parsed = raw ? JSON.parse(raw) : {};
    const source = parsed && typeof parsed.custom === "object"
      ? parsed.custom
      : (parsed && typeof parsed.day === "object" ? parsed.day : parsed);
    const out = {};
    for (const k of ["primary", "accent", "bg", "surface"]) {
      if (source && isValidHexColor(source[k])) out[k] = source[k];
    }
    return out;
  } catch {
    return {};
  }
}

function saveCustomPalette(palette) {
  const clean = {};
  for (const k of ["primary", "accent", "bg", "surface"]) {
    if (palette && isValidHexColor(palette[k])) clean[k] = palette[k];
  }
  try {
    localStorage.setItem("pantry-custom-colors", JSON.stringify({ custom: clean }));
  } catch {}
}

function getAppearanceMode() {
  const saved = localStorage.getItem("pantry-appearance-mode");
  if (saved === "day" || saved === "night" || saved === "custom") return saved;
  const legacyTheme = localStorage.getItem("pantry-theme");
  return legacyTheme === "night" ? "night" : "day";
}

function mixHex(hexA, hexB, weight = 0.5) {
  const a = [1, 3, 5].map((i) => parseInt(hexA.slice(i, i + 2), 16));
  const b = [1, 3, 5].map((i) => parseInt(hexB.slice(i, i + 2), 16));
  const mix = a.map((v, i) => Math.round(v * (1 - weight) + b[i] * weight));
  return `#${mix.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

function getContrastText(hex) {
  if (!isValidHexColor(hex)) return "#10233F";
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.58 ? "#10233F" : "#FFFDF9";
}

function clearCustomCssVars(root) {
  [
    "--primary",
    "--pill-bg",
    "--accent",
    "--bg",
    "--surface",
    "--text",
    "--surface-alt",
    "--border",
    "--danger-bg",
    "--primary-contrast",
    "--pill-text"
  ].forEach((v) => root.style.removeProperty(v));
}

function syncAppearancePillUI(mode) {
  const pill = document.getElementById("appearance-mode-pill");
  const idx = mode === "night" ? 1 : mode === "custom" ? 2 : 0;
  if (pill) pill.style.transform = `translateX(${idx * 100}%)`;
  document.querySelectorAll("[data-appearance-mode]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.appearanceMode === mode);
  });
}

function syncColorPickerUI(mode, palette) {
  const modeLabel = document.getElementById("custom-color-mode-label");
  if (modeLabel) {
    modeLabel.textContent = mode === "custom"
      ? "Custom mode active. Changing a color updates your Custom palette."
      : "Day and Night are locked. Changing any color switches to Custom.";
  }
  const base = mode === "night" ? DEFAULT_THEME_COLORS.night : DEFAULT_THEME_COLORS.day;
  const fields = {
    "color-primary": isValidHexColor(palette.primary) ? palette.primary : base.primary,
    "color-accent": isValidHexColor(palette.accent) ? palette.accent : base.accent,
    "color-bg": isValidHexColor(palette.bg) ? palette.bg : base.bg,
    "color-surface": isValidHexColor(palette.surface) ? palette.surface : base.surface
  };
  for (const [id, hex] of Object.entries(fields)) {
    const input = document.getElementById(id);
    if (!input) continue;
    input.value = hex;
    const btn = input.closest(".color-rect-btn");
    if (btn) {
      btn.style.backgroundColor = hex;
      btn.style.color = getContrastText(hex);
    }
  }
}

function applyAppearanceMode(mode) {
  const m = mode === "night" || mode === "custom" ? mode : "day";
  localStorage.setItem("pantry-appearance-mode", m);

  const root = document.documentElement;
  const palette = getCustomPalette();

  if (m === "day" || m === "night") {
    root.setAttribute("data-theme", m);
    localStorage.setItem("pantry-theme", m);
    clearCustomCssVars(root);
    const defaults = DEFAULT_THEME_COLORS[m];
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", defaults.bg);
    syncAppearancePillUI(m);
    syncColorPickerUI(m, palette);
    return;
  }

  // Custom mode: apply custom palette on top of clean base
  const effectivePrimary = isValidHexColor(palette.primary) ? palette.primary : DEFAULT_THEME_COLORS.day.primary;
  const effectiveAccent = isValidHexColor(palette.accent) ? palette.accent : DEFAULT_THEME_COLORS.day.accent;
  const effectiveBg = isValidHexColor(palette.bg) ? palette.bg : DEFAULT_THEME_COLORS.day.bg;
  const effectiveSurface = isValidHexColor(palette.surface) ? palette.surface : DEFAULT_THEME_COLORS.day.surface;

  const bgText = getContrastText(effectiveBg);
  root.setAttribute("data-theme", bgText === "#FFFDF9" ? "night" : "day");

  root.style.setProperty("--primary", effectivePrimary);
  root.style.setProperty("--pill-bg", effectivePrimary);
  root.style.setProperty("--accent", effectiveAccent);
  root.style.setProperty("--bg", effectiveBg);
  root.style.setProperty("--surface", effectiveSurface);

  const surfaceText = getContrastText(effectiveSurface);
  const isLightSurface = surfaceText === "#10233F";
  root.style.setProperty("--text", surfaceText);
  root.style.setProperty("--surface-alt", mixHex(effectiveSurface, effectiveBg, 0.25));
  root.style.setProperty("--border", mixHex(effectiveSurface, surfaceText, isLightSurface ? 0.16 : 0.22));
  root.style.setProperty("--danger-bg", mixHex(effectiveSurface, "#C84B4B", isLightSurface ? 0.12 : 0.22));

  const primaryText = getContrastText(effectivePrimary);
  root.style.setProperty("--primary-contrast", primaryText);
  root.style.setProperty("--pill-text", primaryText);

  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", effectiveBg);

  syncAppearancePillUI("custom");
  syncColorPickerUI("custom", palette);
}

// Internal confirmation sheet (matches app bottom sheets)
let confirmResolve = null;
let confirmReturnFocus = null;

function showConfirm({ title = "Confirm", message = "", confirmText = "Confirm", cancelText = "Cancel", danger = false } = {}) {
  return new Promise((resolve) => {
    confirmResolve = resolve;
    confirmReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    byId("confirm-title").textContent = title;
    byId("confirm-message").textContent = message;

    const cancelBtn = byId("confirm-cancel");
    const okBtn = byId("confirm-ok");
    cancelBtn.textContent = cancelText;
    okBtn.textContent = confirmText;
    okBtn.className = `btn ${danger ? "danger" : "primary"}`;

    byId("confirm-backdrop").classList.remove("hidden");
    cancelBtn.focus();
  });
}

function closeConfirm(result) {
  const backdrop = byId("confirm-backdrop");
  if (backdrop.classList.contains("hidden")) return;
  backdrop.classList.add("hidden");

  if (confirmReturnFocus && confirmReturnFocus.isConnected) {
    confirmReturnFocus.focus();
  }
  confirmReturnFocus = null;

  if (confirmResolve) {
    const fn = confirmResolve;
    confirmResolve = null;
    fn(Boolean(result));
  }
}

// Modal sheet
function openModal(title, contentNode, lockBackdrop = false) {
  document.getElementById("modal-title").textContent = title;
  const body = document.getElementById("modal-body");
  body.replaceChildren(contentNode);
  const backdrop = document.getElementById("modal-backdrop");
  backdrop.dataset.lockBackdrop = lockBackdrop ? "1" : "0";
  backdrop.classList.remove("hidden");
}

function closeModal() {
  document.getElementById("modal-backdrop").classList.add("hidden");
  document.getElementById("modal-body").replaceChildren();
}

// Tab switching with gliding pill indicator
function switchTab(tab) {
  if (!TAB_ORDER.includes(tab)) return;
  state.tab = tab;
  document.getElementById("page-title").textContent = TAB_TITLES[tab];

  document.querySelectorAll(".tab-panel").forEach((p) => {
    p.classList.toggle("active", p.dataset.tab === tab);
  });
  document.querySelectorAll(".nav-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === tab);
  });

  const idx = TAB_ORDER.indexOf(tab);
  document.getElementById("nav-pill-indicator").style.transform = `translateX(${idx * 100}%)`;
  renderAll();
}

function updateSuggestions() {
  const list = document.getElementById("ingredient-suggestions");
  const names = new Set();
  for (const p of state.pantry) names.add(capitalizeFirst(p.name));
  for (const r of state.recipes) {
    for (const ing of r.ingredients || []) names.add(capitalizeFirst(ing.name));
  }
  list.replaceChildren();
  for (const n of Array.from(names).sort()) {
    const opt = document.createElement("option");
    opt.value = n;
    list.appendChild(opt);
  }
}

async function refreshData() {
  const [pantry, recipes, plan] = await Promise.all([
    getAll("pantry"),
    getAll("recipes"),
    getAll("plan")
  ]);
  state.pantry = pantry.filter((p) => Number(p.quantity) > 1e-9);
  state.recipes = recipes;
  state.plan = plan;

  // Prune any deleted IDs from selection set
  const validIds = new Set(state.pantry.map((p) => p.id));
  for (const id of Array.from(state.selectedPantryIds)) {
    if (!validIds.has(id)) state.selectedPantryIds.delete(id);
  }

  updateSuggestions();
  renderAll();
}

function renderAll() {
  renderPantry();
  renderRecipes();
  renderCook();
  renderGroceries();
  renderSettingsMeta();
}

// ---------------- PANTRY ----------------
function getFilteredPantry() {
  const q = state.pantrySearch.toLowerCase().trim();
  return state.pantry.filter((item) => {
    const catOk = state.pantryCategory === "All" || item.category === state.pantryCategory;
    const searchOk = !q || item.name.toLowerCase().includes(q);
    return catOk && searchOk;
  });
}

function createJarSvg(have, need) {
  const NS = "http://www.w3.org/2000/svg";
  const ratio = need > 0 ? Math.min(Math.max(Number(have) || 0, 0) / need, 1) : 0;
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 32 44");
  svg.setAttribute("class", "jar-svg");
  svg.setAttribute("aria-hidden", "true");
  const rect = (cls, x, y, width, height, rx) => {
    const r = document.createElementNS(NS, "rect");
    for (const [k, v] of Object.entries({ class: cls, x, y, width, height, rx })) r.setAttribute(k, v);
    svg.appendChild(r);
  };
  rect("jar-lid", 8, 2, 16, 5, 2);
  rect("jar-glass", 5, 10, 22, 30, 6);
  if (ratio > 0) {
    const h = Math.max(3, 30 * ratio);
    rect("jar-fill", 5, 40 - h, 22, h, Math.min(6, h / 2));
  }
  rect("jar-outline", 5, 10, 22, 30, 6);
  return svg;
}

function renderPantry() {
  document.getElementById("kpi-pantry-count").textContent = String(state.pantry.length);
  const usedCats = new Set(state.pantry.map((p) => p.category || "Other"));
  document.getElementById("kpi-pantry-cats").textContent = String(usedCats.size);

  const selectBtn = document.getElementById("btn-select-pantry");
  selectBtn.textContent = state.pantrySelectMode ? "Done" : "Select";
  selectBtn.className = `btn ${state.pantrySelectMode ? "primary" : "secondary"}`;

  const bulkBar = document.getElementById("pantry-bulk-bar");
  bulkBar.classList.toggle("hidden", !state.pantrySelectMode);
  document.getElementById("pantry-selected-count").textContent = `${state.selectedPantryIds.size} selected`;

  const pills = document.getElementById("pantry-category-pills");
  pills.replaceChildren();
  for (const cat of ["All", ...CATEGORIES]) {
    const btn = el("button", `filter-pill${state.pantryCategory === cat ? " active" : ""}`, cat);
    btn.type = "button";
    btn.addEventListener("click", () => {
      state.pantryCategory = cat;
      renderPantry();
    });
    pills.appendChild(btn);
  }

  // Amounts needed by planned dishes (empty stock, so every need is listed)
  const needs = new Map(
    calculateGroceries([], state.recipes, state.plan).missingItems.map((i) => [`${i.nameKey}||${i.unit}`, i.need])
  );

  const filtered = getFilteredPantry();
  const container = document.getElementById("pantry-list");
  container.replaceChildren();

  if (filtered.length === 0) {
    container.appendChild(el("div", "empty-state", "No pantry items in stock. Tap + Add to stock your kitchen."));
    return;
  }

  const grouped = new Map();
  for (const item of filtered) {
    const cat = item.category || "Other";
    if (!grouped.has(cat)) grouped.set(cat, []);
    grouped.get(cat).push(item);
  }

  for (const [cat, items] of grouped.entries()) {
    const card = el("div", "card");
    card.appendChild(el("div", "group-header", cat));
    items.sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      const row = el("div", "list-row");
      const left = el("div", "row-left");

      if (state.pantrySelectMode) {
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.className = "pantry-select-checkbox";
        cb.checked = state.selectedPantryIds.has(item.id);
        cb.addEventListener("change", () => {
          if (cb.checked) state.selectedPantryIds.add(item.id);
          else state.selectedPantryIds.delete(item.id);
          document.getElementById("pantry-selected-count").textContent = `${state.selectedPantryIds.size} selected`;
        });
        left.appendChild(cb);
      }

      const label = el("div");
      label.appendChild(el("div", "", capitalizeFirst(item.name)));
      const needed = needs.get(`${item.nameKey}||${item.unit}`);
      if (needed) {
        left.appendChild(createJarSvg(item.quantity, needed));
        label.appendChild(el("div", "muted-text small", `Have ${item.quantity} • Need ${needed} ${item.unit}`));
      }
      left.appendChild(label);
      row.appendChild(left);

      const right = el("div", "row-gap");
      right.style.marginTop = "0";
      right.style.alignItems = "center";
      right.appendChild(el("span", "qty-badge", `${item.quantity} ${item.unit}`));

      if (!state.pantrySelectMode) {
        const editBtn = el("button", "btn secondary small", "Edit");
        editBtn.type = "button";
        editBtn.addEventListener("click", () => openPantryForm(item));
        right.appendChild(editBtn);
      }

      row.appendChild(right);
      card.appendChild(row);
    }
    container.appendChild(card);
  }
}

function openPantryForm(existing = null) {
  const form = el("form");

  const nameLabel = el("label", "field-label", "Item Name");
  const nameInput = el("input", "input-field");
  nameInput.type = "text";
  nameInput.required = true;
  nameInput.setAttribute("list", "ingredient-suggestions");
  nameInput.value = existing ? capitalizeFirst(existing.name) : "";

  const unitLabel = el("label", "field-label", "Unit");
  const unitSelect = el("select", "input-field");
  for (const u of ["g", "pc"]) {
    const opt = el("option", "", u === "g" ? "Grams (g)" : "Pieces (pc)");
    opt.value = u;
    if (existing && existing.unit === u) opt.selected = true;
    unitSelect.appendChild(opt);
  }

  const qtyLabel = el("label", "field-label", "Quantity (0 removes item)");
  const qtyInput = el("input", "input-field");
  qtyInput.type = "number";
  qtyInput.min = "0";
  qtyInput.step = "any";
  qtyInput.required = true;
  qtyInput.value = existing ? String(existing.quantity) : "0";

  const catLabel = el("label", "field-label", "Category");
  const catSelect = el("select", "input-field");
  for (const c of CATEGORIES) {
    const opt = el("option", "", c);
    opt.value = c;
    if ((existing ? existing.category : "Other") === c) opt.selected = true;
    catSelect.appendChild(opt);
  }

  const actions = el("div", "row-gap");
  const saveBtn = el("button", "btn primary", existing ? "Save Changes" : "Add Item");
  saveBtn.type = "submit";
  actions.appendChild(saveBtn);

  if (existing) {
    const delBtn = el("button", "btn danger", "Delete");
    delBtn.type = "button";
    delBtn.addEventListener("click", async () => {
      const ok = await showConfirm({
        title: "Delete item?",
        message: `Delete "${capitalizeFirst(existing.name)}" from pantry?`,
        confirmText: "Delete",
        danger: true
      });
      if (ok) {
        await deleteItem("pantry", existing.id);
        closeModal();
        showToast("Item deleted");
        await refreshData();
      }
    });
    actions.appendChild(delBtn);
  }

  form.append(nameLabel, nameInput, unitLabel, unitSelect, qtyLabel, qtyInput, catLabel, catSelect, actions);

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const res = await upsertPantryItem({
        id: existing ? existing.id : undefined,
        name: capitalizeFirst(nameInput.value),
        unit: unitSelect.value,
        quantity: Number(qtyInput.value),
        category: catSelect.value,
        onDuplicate: async (match, addQty) =>
          showConfirm({
            title: "Already in pantry",
            message: `"${capitalizeFirst(match.name)}" (${match.unit}) already has ${match.quantity}. Add ${addQty} to it?`,
            confirmText: "Add stock"
          })
      });
      if (res.action === "cancelled") {
        showToast("Cancelled — existing stock kept");
        return;
      }
      closeModal();
      if (res.action === "removed") {
        showToast("Removed from pantry (0 left)");
      } else if (res.action === "ignored") {
        showToast("Enter a quantity above 0 to add");
      } else {
        showToast(res.action === "added" ? `Stock updated to ${res.quantity}` : existing ? "Pantry updated" : "Added to pantry");
      }
      await refreshData();
    } catch (err) {
      showToast(err.message || "Could not save pantry item");
    }
  });

  openModal(existing ? "Edit Pantry Item" : "Add Pantry Item", form, true);
}

// ---------------- RECIPES ----------------
function createRecipeCard(r, isReady = false) {
  const card = el("div", `card${isReady ? " ready-card" : ""}`);
  const top = el("div", "list-row");
  const left = el("div");
  left.appendChild(el("div", "card-title", r.title));
  const catText = r.category ? `${r.category} • ` : "";
  left.appendChild(
    el("div", "muted-text small", `${catText}Serves ${r.baseServings} • ${(r.ingredients || []).length} ingredients`)
  );
  top.appendChild(left);
  if (isReady) {
    top.appendChild(el("span", "badge accent", "In Stock"));
  }
  card.appendChild(top);

  const actions = el("div", "row-gap");
  const viewBtn = el("button", "btn secondary small", "View Steps");
  viewBtn.type = "button";
  viewBtn.addEventListener("click", () => openRecipeViewer(r));

  const cookBtn = el("button", "btn primary small", "+ Plan to Cook");
  cookBtn.type = "button";
  cookBtn.addEventListener("click", async () => {
    await putItem("plan", {
      recipeId: r.id,
      servings: r.baseServings || 1,
      status: "planned"
    });
    showToast(`Added "${r.title}" to Cook`);
    await refreshData();
  });

  const editBtn = el("button", "btn secondary small", "Edit");
  editBtn.type = "button";
  editBtn.addEventListener("click", () => openRecipeForm(r));

  const delBtn = el("button", "btn danger small", "Delete");
  delBtn.type = "button";
  delBtn.addEventListener("click", async () => {
    const ok = await showConfirm({
      title: "Delete recipe?",
      message: `Delete "${r.title}" and remove its planned entries?`,
      confirmText: "Delete",
      danger: true
    });
    if (ok) {
      await deleteRecipeAndPlan(r.id);
      showToast("Recipe deleted");
      await refreshData();
    }
  });

  actions.append(viewBtn, cookBtn, editBtn, delBtn);
  card.appendChild(actions);
  return card;
}

function isDrinkRecipe(recipe) {
  return String(recipe?.category || "").trim().toLowerCase() === "drink";
}

function matchesRecipeQuery(recipe, query) {
  const q = String(query || "").toLowerCase().trim();
  if (!q) return true;
  const terms = q.split(/[\s,]+/).filter(Boolean);
  const title = String(recipe?.title || "").toLowerCase();
  const category = String(recipe?.category || "").toLowerCase();
  const ingText = (recipe?.ingredients || [])
    .map((ing) => String(ing?.name || "").toLowerCase())
    .join(" ");
  const haystack = `${title} ${category} ${ingText}`;
  return terms.every((term) => haystack.includes(term));
}

function getTypeRecipes() {
  const isDrinks = state.recipeType === "drinks";
  return state.recipes.filter((r) => (isDrinks ? isDrinkRecipe(r) : !isDrinkRecipe(r)));
}

function matchesIngredientChip(recipe, chipTerm) {
  const term = String(chipTerm || "").toLowerCase().trim();
  if (!term) return true;
  const normalizedTerm = term.replace(/[^a-z0-9]+/g, " ").trim();
  const escaped = normalizedTerm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  const wordRe = new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`);
  return (recipe?.ingredients || []).some((ing) => {
    const name = String(ing?.name || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const key = String(ing?.nameKey || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    return wordRe.test(name) || wordRe.test(key);
  });
}

function getFilteredRecipes() {
  const typeRecipes = getTypeRecipes();
  return typeRecipes.filter((r) => {
    const catOk = state.recipeCategory === "All" || (r.category || "General") === state.recipeCategory;
    if (!catOk) return false;
    if (state.recipeIngredientFilter && !matchesIngredientChip(r, state.recipeIngredientFilter)) return false;
    if (state.recipeSearch && !matchesRecipeQuery(r, state.recipeSearch)) return false;
    return true;
  });
}

function renderRecipeFilters(typeRecipes) {
  const catPills = document.getElementById("recipe-category-pills");
  if (catPills) {
    catPills.replaceChildren();
    const cats = ["All", ...Array.from(new Set(typeRecipes.map((r) => r.category || "General"))).sort()];
    if (state.recipeCategory !== "All" && !cats.includes(state.recipeCategory)) {
      state.recipeCategory = "All";
    }
    for (const cat of cats) {
      const btn = el("button", `filter-pill${state.recipeCategory === cat ? " active" : ""}`, cat);
      btn.type = "button";
      btn.addEventListener("click", () => {
        state.recipeCategory = cat;
        renderRecipes();
      });
      catPills.appendChild(btn);
    }
  }

  const ingSelect = document.getElementById("recipe-ingredient-filter");
  if (ingSelect) {
    const ingMap = new Map();
    const stopTokens = new Set(["fresh", "frozen", "dried", "ground", "sliced", "chopped", "minced", "organic", "raw", "unsweetened"]);
    for (const r of typeRecipes) {
      for (const ing of r.ingredients || []) {
        const raw = String(ing?.name || "").trim().toLowerCase();
        if (!raw) continue;
        const cleaned = raw
          .split(/[^a-z0-9\s-]+/)
          .join(" ")
          .split(/\s+/)
          .filter((t) => t.length >= 2 && !stopTokens.has(t))
          .join(" ")
          .trim();
        const key = cleaned || raw;
        if (!ingMap.has(key)) ingMap.set(key, capitalizeFirst(key));
      }
    }
    const sortedIngs = Array.from(ingMap.entries()).sort((a, b) => a[1].localeCompare(b[1]));
    if (state.recipeIngredientFilter && !ingMap.has(state.recipeIngredientFilter)) {
      state.recipeIngredientFilter = "";
    }
    ingSelect.replaceChildren();
    const defaultOpt = el("option", "", "All ingredients");
    defaultOpt.value = "";
    ingSelect.appendChild(defaultOpt);
    for (const [val, label] of sortedIngs) {
      const opt = el("option", "", label);
      opt.value = val;
      if (state.recipeIngredientFilter === val) opt.selected = true;
      ingSelect.appendChild(opt);
    }
    ingSelect.disabled = sortedIngs.length === 0;
  }

  const hasFilter = Boolean(
    state.recipeSearch.trim() || state.recipeCategory !== "All" || state.recipeIngredientFilter
  );
  const clearBtn = document.getElementById("btn-clear-recipe-filters");
  if (clearBtn) clearBtn.classList.toggle("hidden", !hasFilter);
}

function renderRecipes() {
  const isDrinks = state.recipeType === "drinks";
  const pill = document.getElementById("recipe-type-pill");
  if (pill) pill.style.transform = isDrinks ? "translateX(100%)" : "translateX(0%)";
  document.querySelectorAll("[data-recipe-type]").forEach((b) => {
    b.classList.toggle("active", b.dataset.recipeType === state.recipeType);
  });

  const typeRecipes = getTypeRecipes();
  renderRecipeFilters(typeRecipes);

  const filteredRecipes = getFilteredRecipes();
  document.getElementById("kpi-recipes-count").textContent = String(filteredRecipes.length);
  const readyRecipes = getReadyRecipes(state.pantry, filteredRecipes);
  document.getElementById("kpi-recipes-ready").textContent = String(readyRecipes.length);

  const readyList = document.getElementById("recipes-ready-list");
  readyList.replaceChildren();
  if (readyRecipes.length === 0) {
    readyList.appendChild(
      el("div", "empty-state", isDrinks ? "No matching drinks have all ingredients in stock right now." : "No matching food recipes have all ingredients in stock right now.")
    );
  } else {
    for (const r of readyRecipes) {
      readyList.appendChild(createRecipeCard(r, true));
    }
  }

  const container = document.getElementById("recipes-list");
  container.replaceChildren();

  if (filteredRecipes.length === 0) {
    const hasFilter = Boolean(
      state.recipeSearch.trim() || state.recipeCategory !== "All" || state.recipeIngredientFilter
    );
    const emptyMsg = hasFilter
      ? "No recipes match your current filter."
      : isDrinks
        ? "No drinks saved yet. Add one manually or use AI Import."
        : "No food recipes saved yet. Add one manually or use AI Import.";
    container.appendChild(el("div", "empty-state", emptyMsg));
    return;
  }

  for (const r of filteredRecipes) {
    container.appendChild(createRecipeCard(r, false));
  }
}

function openRecipeViewer(recipe, targetServings = null) {
  const wrap = el("div");
  const servings = Math.max(1, Number(targetServings || recipe.baseServings || 1));
  const baseServings = Math.max(1, Number(recipe.baseServings || 1));
  const scale = servings / baseServings;

  const meta = el("p", "muted-text small", `Base: ${baseServings} servings • Viewing: ${servings} servings`);
  wrap.appendChild(meta);

  const modeBar = el("div", "row-gap");
  const checklistBtn = el("button", "btn primary small", "Checklist");
  checklistBtn.type = "button";
  const focusBtn = el("button", "btn secondary small", "Step-by-Step");
  focusBtn.type = "button";
  modeBar.append(checklistBtn, focusBtn);
  wrap.appendChild(modeBar);

  const ingCard = el("div", "card");
  ingCard.style.marginTop = "12px";
  ingCard.appendChild(el("div", "group-header", "Ingredients"));
  for (const ing of recipe.ingredients || []) {
    const row = el("div", "list-row");
    row.appendChild(el("div", "", capitalizeFirst(ing.name)));
    if (ing.unit === "taste") {
      row.appendChild(el("span", "qty-badge", "to taste"));
    } else {
      const qty = ceilEpsilon((Number(ing.quantity) || 0) * scale);
      row.appendChild(el("span", "qty-badge", `${qty} ${ing.unit}`));
    }
    ingCard.appendChild(row);
  }
  wrap.appendChild(ingCard);

  const steps = Array.isArray(recipe.steps) && recipe.steps.length > 0
    ? recipe.steps
    : ["No steps saved for this recipe yet."];

  const stepsSection = el("div");
  stepsSection.style.marginTop = "12px";
  wrap.appendChild(stepsSection);

  const doneSet = new Set();
  let stepIndex = 0;
  let mode = "checklist";

  function renderStepsSection() {
    stepsSection.replaceChildren();
    checklistBtn.className = `btn small ${mode === "checklist" ? "primary" : "secondary"}`;
    focusBtn.className = `btn small ${mode === "focus" ? "primary" : "secondary"}`;

    if (mode === "checklist") {
      const card = el("div", "card");
      card.appendChild(el("div", "group-header", "Steps"));
      const ul = el("ul", "step-checklist");
      steps.forEach((stepText, idx) => {
        const li = el("li", `step-check-item${doneSet.has(idx) ? " done" : ""}`);
        li.setAttribute("role", "checkbox");
        li.setAttribute("aria-checked", doneSet.has(idx) ? "true" : "false");
        li.tabIndex = 0;

        const toggleStep = () => {
          if (doneSet.has(idx)) doneSet.delete(idx);
          else doneSet.add(idx);
          renderStepsSection();
        };

        li.addEventListener("click", toggleStep);
        li.addEventListener("keydown", (e) => {
          if (e.key === " " || e.key === "Enter") {
            e.preventDefault();
            toggleStep();
          }
        });

        const txt = el("div", "", `${idx + 1}. ${stepText}`);
        li.appendChild(txt);
        ul.appendChild(li);
      });
      card.appendChild(ul);
      stepsSection.appendChild(card);
    } else {
      const card = el("div", "card");
      card.appendChild(el("div", "step-progress", `Step ${stepIndex + 1} of ${steps.length}`));
      card.appendChild(el("div", "step-card", steps[stepIndex]));

      const nav = el("div", "row-gap");
      const prevBtn = el("button", "btn secondary", "Previous");
      prevBtn.type = "button";
      prevBtn.disabled = stepIndex === 0;
      prevBtn.addEventListener("click", () => {
        if (stepIndex > 0) {
          stepIndex -= 1;
          renderStepsSection();
        }
      });

      const nextBtn = el("button", "btn primary", stepIndex === steps.length - 1 ? "Done" : "Next Step");
      nextBtn.type = "button";
      nextBtn.addEventListener("click", () => {
        doneSet.add(stepIndex);
        if (stepIndex < steps.length - 1) {
          stepIndex += 1;
          renderStepsSection();
        } else {
          showToast("Recipe steps complete");
          closeModal();
        }
      });

      nav.append(prevBtn, nextBtn);
      card.appendChild(nav);
      stepsSection.appendChild(card);
    }
  }

  checklistBtn.addEventListener("click", () => {
    mode = "checklist";
    renderStepsSection();
  });
  focusBtn.addEventListener("click", () => {
    mode = "focus";
    renderStepsSection();
  });

  renderStepsSection();
  openModal(recipe.title, wrap);
}

function openRecipeForm(existing = null, prefillStepsText = "", isReview = false) {
  const form = el("form");

  const titleLabel = el("label", "field-label", "Recipe Title");
  const titleInput = el("input", "input-field");
  titleInput.required = true;
  titleInput.value = existing ? existing.title : "";

  const recCatLabel = el("label", "field-label", "Recipe Category");
  const recCatSelect = el("select", "input-field");
  const RECIPE_CATEGORIES = ["General", "Breakfast", "Lunch", "Dinner", "Snack", "Dessert", "Drink", "Side Dish", "Soup"];
  const currentRecCat = existing?.category || "General";
  if (!RECIPE_CATEGORIES.includes(currentRecCat)) RECIPE_CATEGORIES.push(currentRecCat);
  for (const rc of RECIPE_CATEGORIES) {
    const o = el("option", "", rc);
    o.value = rc;
    if (rc === currentRecCat) o.selected = true;
    recCatSelect.appendChild(o);
  }

  const servLabel = el("label", "field-label", "Base Servings");
  const servInput = el("input", "input-field");
  servInput.type = "number";
  servInput.min = "1";
  servInput.step = "1";
  servInput.required = true;
  servInput.value = existing ? String(existing.baseServings || 1) : "2";

  const ingHeader = el("label", "field-label", "Ingredients (g, pc, or to taste) & Category");
  const ingContainer = el("div");

  function addIngRow(ing = { name: "", unit: "g", quantity: 0, category: "Other", estimated: false }) {
    const wrapper = el("div", "ingredient-cat-row");
    const row = el("div", "ingredient-edit-row");
    const nIn = el("input", "input-field");
    nIn.placeholder = "Name";
    nIn.setAttribute("list", "ingredient-suggestions");
    nIn.value = capitalizeFirst(ing.name || "");

    const qIn = el("input", "input-field");
    qIn.type = "number";
    qIn.min = "0";
    qIn.step = "any";
    qIn.placeholder = "Qty";
    qIn.value = ing.unit === "taste" ? "0" : String(ing.quantity ?? "");

    const uSel = el("select", "input-field");
    for (const u of ["g", "pc", "taste"]) {
      const o = el("option", "", u);
      o.value = u;
      if (ing.unit === u) o.selected = true;
      uSel.appendChild(o);
    }

    const rmBtn = el("button", "icon-btn", "×");
    rmBtn.type = "button";
    rmBtn.addEventListener("click", () => wrapper.remove());

    row.append(nIn, qIn, uSel, rmBtn);

    const cSel = el("select", "input-field");
    cSel.className = "input-field ing-category-select";
    for (const c of CATEGORIES) {
      const o = el("option", "", c);
      o.value = c;
      if ((ing.category || "Other") === c) o.selected = true;
      cSel.appendChild(o);
    }

    nIn.addEventListener("blur", () => {
      if (cSel.value === "Other" && nIn.value.trim()) {
        const guessed = guessCategoryByName(nIn.value);
        if (guessed !== "Other") cSel.value = guessed;
      }
    });

    wrapper.dataset.estimated = ing.estimated ? "1" : "0";
    wrapper.append(row, cSel);
    ingContainer.appendChild(wrapper);
  }

  const initialIngs = existing?.ingredients?.length
    ? existing.ingredients
    : [{ name: "", unit: "g", quantity: "", category: "Other" }];
  initialIngs.forEach(addIngRow);

  const addIngBtn = el("button", "btn secondary small", "+ Add Ingredient");
  addIngBtn.type = "button";
  addIngBtn.addEventListener("click", () => addIngRow());

  const stepsLabel = el("label", "field-label", "Steps (one per line)");
  const stepsArea = el("textarea", "input-field");
  stepsArea.rows = 4;
  stepsArea.value = existing?.steps?.length ? existing.steps.join("\n") : prefillStepsText;

  const actions = el("div", "row-gap");
  const saveBtn = el("button", "btn primary", isReview ? "Save Imported Recipe" : "Save Recipe");
  saveBtn.type = "submit";
  actions.appendChild(saveBtn);

  form.append(
    titleLabel,
    titleInput,
    recCatLabel,
    recCatSelect,
    servLabel,
    servInput,
    ingHeader,
    ingContainer,
    addIngBtn,
    stepsLabel,
    stepsArea,
    actions
  );

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const ingredients = [];
    for (const wrap of ingContainer.querySelectorAll(".ingredient-cat-row")) {
      const [nIn, qIn, uSel] = wrap.querySelectorAll(".ingredient-edit-row input, .ingredient-edit-row select");
      const cSel = wrap.querySelector(".ing-category-select");
      const name = capitalizeFirst(nIn.value);
      if (!name) continue;
      const unit = uSel.value;
      ingredients.push({
        name,
        nameKey: makeNameKey(name),
        unit,
        quantity: unit === "taste" ? 0 : Math.max(0, Number(qIn.value) || 0),
        category: CATEGORIES.includes(cSel?.value) ? cSel.value : "Other",
        estimated: wrap.dataset.estimated === "1"
      });
    }

    const steps = stepsArea.value
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);

    const rec = {
      ...(existing?.id ? { id: existing.id } : {}),
      title: titleInput.value.trim(),
      category: recCatSelect.value || "General",
      baseServings: Math.max(1, Number(servInput.value) || 1),
      ingredients,
      steps,
      sourceUrl: existing?.sourceUrl || ""
    };

    await putItem("recipes", rec);
    closeModal();
    showToast("Recipe saved");
    await refreshData();
  });

  openModal(isReview ? "Review Imported Recipe" : existing?.id ? "Edit Recipe" : "Manual Recipe", form, true);
}

function openAiImportModal() {
  const wrap = el("div");
  const note = el(
    "p",
    "muted-text small",
    "Upload a recipe photo/screenshot, paste recipe text, or enter a URL. If AI import fails or no key is set, the manual form opens with your text kept."
  );

  const photoLabel = el("label", "field-label", "Upload Recipe Photos / Screenshots (optional, multiple allowed)");
  const photoInput = document.createElement("input");
  photoInput.type = "file";
  photoInput.accept = "image/*";
  photoInput.multiple = true;
  photoInput.className = "input-field";

  const previewWrap = el("div", "ai-photo-preview-wrap hidden");
  const previewGrid = el("div", "ai-photo-preview-grid");
  const clearPhotoBtn = el("button", "btn secondary small", "Clear All Photos");
  clearPhotoBtn.type = "button";
  previewWrap.append(previewGrid, clearPhotoBtn);

  let selectedImages = [];

  function renderPhotoPreviews() {
    previewGrid.replaceChildren();
    if (selectedImages.length === 0) {
      previewWrap.classList.add("hidden");
      return;
    }
    previewWrap.classList.remove("hidden");
    selectedImages.forEach((img, idx) => {
      const item = el("div", "ai-photo-thumb");
      const previewImg = document.createElement("img");
      previewImg.className = "ai-photo-preview";
      previewImg.src = img.dataUrl;
      previewImg.alt = `Recipe preview ${idx + 1}`;
      const rmBtn = el("button", "ai-photo-rm", "×");
      rmBtn.type = "button";
      rmBtn.setAttribute("aria-label", `Remove photo ${idx + 1}`);
      rmBtn.addEventListener("click", () => {
        selectedImages.splice(idx, 1);
        renderPhotoPreviews();
      });
      item.append(previewImg, rmBtn);
      previewGrid.appendChild(item);
    });
  }

  photoInput.addEventListener("change", () => {
    const files = Array.from(photoInput.files || []);
    if (files.length === 0) return;
    files.forEach((file) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result || "");
        const commaIdx = result.indexOf(",");
        if (commaIdx !== -1) {
          selectedImages.push({
            mimeType: file.type || "image/jpeg",
            data: result.slice(commaIdx + 1),
            dataUrl: result
          });
          renderPhotoPreviews();
        }
      };
      reader.readAsDataURL(file);
    });
    // Reset input so user can pick additional photos if needed
    photoInput.value = "";
  });

  clearPhotoBtn.addEventListener("click", () => {
    photoInput.value = "";
    selectedImages = [];
    renderPhotoPreviews();
  });

  const textLabel = el("label", "field-label", "Recipe Text, URL, or Notes");
  const input = el("textarea", "input-field");
  input.rows = 5;
  input.placeholder = "Paste recipe text, https://... URL, or notes for the photo";

  const status = el("p", "muted-text small");
  status.style.marginTop = "8px";

  const actions = el("div", "row-gap");
  const runBtn = el("button", "btn primary", "Import with Gemini");
  runBtn.type = "button";
  runBtn.addEventListener("click", async () => {
    const raw = input.value.trim();
    if (!raw && selectedImages.length === 0) {
      showToast("Upload at least one photo or enter recipe text/URL");
      return;
    }
    const apiKey = await getSetting("geminiKey", "");
    const model = await getSetting("geminiModel", "");
    if (!apiKey || !model) {
      openRecipeForm(null, raw, false);
      showToast("No API key/model set — opened manual form");
      return;
    }

    runBtn.disabled = true;
    status.textContent = selectedImages.length > 1
      ? `Analyzing ${selectedImages.length} photos with Gemini...`
      : selectedImages.length === 1
        ? "Analyzing photo with Gemini..."
        : "Calling Gemini...";
    try {
      const pantryNames = state.pantry.map((p) => p.name);
      const parsed = await importRecipeWithAI({
        apiKey,
        model,
        inputText: raw,
        imageDataList: selectedImages.map(({ mimeType, data }) => ({ mimeType, data })),
        pantryNames
      });
      openRecipeForm(parsed, "", true);
    } catch (err) {
      runBtn.disabled = false;
      status.textContent = "";
      const hasUrl = /https?:\/\//i.test(raw);
      openRecipeForm(null, raw, false);
      if (hasUrl && selectedImages.length === 0) {
        showToast("Site blocked URL fetch — paste recipe text or upload screenshots");
      } else {
        showToast(err.message || "AI failed — opened manual form");
      }
    }
  });

  actions.appendChild(runBtn);
  wrap.append(note, photoLabel, photoInput, previewWrap, textLabel, input, status, actions);
  openModal("AI Recipe Import", wrap);
}

// ---------------- COOK ----------------
function renderCook() {
  const recipeMap = new Map(state.recipes.map((r) => [r.id, r]));
  const entries = state.plan.filter((p) => p.status === "planned");

  const container = document.getElementById("cook-list");
  container.replaceChildren();

  if (entries.length === 0) {
    container.appendChild(el("div", "empty-state", "No dishes planned yet."));
    return;
  }

  for (const p of entries) {
    const r = recipeMap.get(p.recipeId);
    if (!r) continue;
    const card = el("div", "card");
    const row = el("div", "list-row");
    const left = el("div");
    left.appendChild(el("div", "card-title", r.title));
    left.appendChild(el("div", "muted-text small", `Base: ${r.baseServings} servings`));
    row.appendChild(left);

    const stepper = el("div", "stepper");
    const minus = el("button", "", "−");
    minus.type = "button";
    minus.addEventListener("click", async () => {
      if (p.servings > 1) {
        await putItem("plan", { ...p, servings: p.servings - 1 });
        await refreshData();
      }
    });
    const val = el("span", "", String(p.servings));
    const plus = el("button", "", "+");
    plus.type = "button";
    plus.addEventListener("click", async () => {
      await putItem("plan", { ...p, servings: p.servings + 1 });
      await refreshData();
    });
    stepper.append(minus, val, plus);
    row.appendChild(stepper);

    card.appendChild(row);

    const actions = el("div", "row-gap");
    const guideBtn = el("button", "btn secondary small", "Follow Steps");
    guideBtn.type = "button";
    guideBtn.addEventListener("click", () => openRecipeViewer(r, p.servings));

    const cookedBtn = el("button", "btn primary small", "Mark Cooked");
    cookedBtn.type = "button";
    cookedBtn.addEventListener("click", async () => {
      const ok = await showConfirm({
        title: "Mark cooked?",
        message: `Mark "${r.title}" as cooked? Its ingredients will be deducted from your pantry and this can’t be undone.`,
        confirmText: "Mark cooked"
      });
      if (!ok) return;
      const res = await markPlanCooked(p.id, computeCookDeductions);
      if (res.ok) {
        showToast("Pantry stock deducted & dish cleared");
        await refreshData();
      }
    });

    const removeBtn = el("button", "btn secondary small", "Remove");
    removeBtn.type = "button";
    removeBtn.addEventListener("click", async () => {
      await deleteItem("plan", p.id);
      showToast("Removed from plan");
      await refreshData();
    });

    actions.append(guideBtn, cookedBtn, removeBtn);
    card.appendChild(actions);
    container.appendChild(card);
  }
}

// ---------------- GROCERIES ----------------
function renderGroceries() {
  const { missingItems, grouped, tasteItems } = calculateGroceries(
    state.pantry,
    state.recipes,
    state.plan
  );

  document.getElementById("kpi-grocery-missing").textContent = String(missingItems.length);
  document.getElementById("kpi-grocery-taste").textContent = String(tasteItems.length);

  const list = document.getElementById("groceries-list");
  list.replaceChildren();

  if (missingItems.length === 0) {
    list.appendChild(el("div", "empty-state", "Nothing missing for your planned dishes."));
  } else {
    for (const [cat, items] of grouped.entries()) {
      const card = el("div", "card");
      card.appendChild(el("div", "group-header", cat));
      for (const item of items) {
        const row = el("div", "list-row");
        const left = el("div", "row-left");
        const label = el("div");
        label.appendChild(el("div", "", capitalizeFirst(item.name)));
        label.appendChild(
          el("div", "muted-text small", `Need ${item.need} ${item.unit} • Have ${item.stock} ${item.unit}`)
        );
        left.append(createJarSvg(item.stock, item.need), label);
        row.appendChild(left);

        const right = el("div", "row-gap");
        right.style.marginTop = "0";
        right.style.alignItems = "center";
        right.appendChild(el("span", "qty-badge", `${item.missing} ${item.unit}`));
        const boughtBtn = el("button", "btn primary small", "Bought");
        boughtBtn.type = "button";
        boughtBtn.addEventListener("click", () => openBoughtPrompt(item));
        right.appendChild(boughtBtn);

        row.appendChild(right);
        card.appendChild(row);
      }
      list.appendChild(card);
    }
  }

  const tasteWrap = document.getElementById("groceries-taste");
  tasteWrap.replaceChildren();
  if (tasteItems.length > 0) {
    const card = el("div", "card");
    card.style.marginTop = "12px";
    card.appendChild(el("div", "group-header", "Check you have these (to taste)"));
    for (const t of tasteItems) {
      card.appendChild(el("div", "list-row", capitalizeFirst(t.name)));
    }
    tasteWrap.appendChild(card);
  }
}

function openBoughtPrompt(item) {
  const form = el("form");
  const label = el("label", "field-label", `Amount bought for ${capitalizeFirst(item.name)} (${item.unit})`);
  const input = el("input", "input-field");
  input.type = "number";
  input.min = "0";
  input.step = "any";
  input.required = true;
  input.value = String(item.missing);

  const btn = el("button", "btn primary", "Add to Pantry");
  btn.type = "submit";
  btn.style.marginTop = "12px";

  form.append(label, input, btn);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    await addToPantryStock({
      name: capitalizeFirst(item.name),
      nameKey: item.nameKey,
      unit: item.unit,
      amount: Number(input.value),
      category: item.category
    });
    closeModal();
    showToast(`Added ${input.value} ${item.unit} to pantry`);
    await refreshData();
  });

  openModal("Mark Bought", form);
}

function formatGroceryText() {
  const { missingItems, grouped, tasteItems } = calculateGroceries(
    state.pantry,
    state.recipes,
    state.plan
  );
  if (missingItems.length === 0 && tasteItems.length === 0) return "Grocery list is empty.";
  const lines = ["Pantry Grocery List:"];
  for (const [cat, items] of grouped.entries()) {
    lines.push(`\n${cat}`);
    for (const i of items) lines.push(`- ${capitalizeFirst(i.name)}: ${i.missing} ${i.unit}`);
  }
  if (tasteItems.length > 0) {
    lines.push("\nCheck you have these (to taste):");
    for (const t of tasteItems) lines.push(`- ${capitalizeFirst(t.name)}`);
  }
  return lines.join("\n");
}

// ---------------- SETTINGS ----------------
async function renderSettingsMeta() {
  const key = await getSetting("geminiKey", "");
  const model = await getSetting("geminiModel", "");
  const lastBackupAt = await getSetting("lastBackupAt", "");

  const keyInput = document.getElementById("setting-gemini-key");
  if (!keyInput.value && key) keyInput.value = key;

  const modelSel = document.getElementById("setting-gemini-model");
  if (model && !Array.from(modelSel.options).some((o) => o.value === model)) {
    const opt = el("option", "", model);
    opt.value = model;
    opt.selected = true;
    modelSel.appendChild(opt);
  }

  const label = document.getElementById("last-backup-label");
  const banner = document.getElementById("backup-reminder-banner");
  if (lastBackupAt) {
    const days = Math.floor((Date.now() - new Date(lastBackupAt).getTime()) / 86400000);
    label.textContent = `Last backup: ${new Date(lastBackupAt).toLocaleDateString()} (${days}d ago)`;
    if (days > 30) {
      banner.textContent = `Your last backup was ${days} days ago. Consider exporting a new backup.`;
      banner.classList.remove("hidden");
    } else {
      banner.classList.add("hidden");
    }
  } else {
    label.textContent = "No backup recorded yet.";
    banner.classList.add("hidden");
  }
}

// ---------------- INIT ----------------
const WALKTHROUGH_STEPS = [
  ["Stock your shelf.", "Add what you already have.", 0],
  ["Save a recipe.", "Type it, or paste it for AI import.", 5],
  ["Get your list.", "Pick dishes and see only what’s missing.", 10]
];
let walkthroughStep = 0;
let walkthroughReturnFocus = null;
const byId = (id) => document.getElementById(id);

function renderWalkthroughStep() {
  const [title, text, have] = WALKTHROUGH_STEPS[walkthroughStep];
  byId("walkthrough-step-label").textContent = `Step ${walkthroughStep + 1} of 3`;
  byId("walkthrough-title").textContent = title;
  byId("walkthrough-text").textContent = text;
  byId("walkthrough-jar").replaceChildren(createJarSvg(have, 10));
  byId("walkthrough-back").style.visibility = walkthroughStep ? "visible" : "hidden";
  byId("walkthrough-next").textContent = walkthroughStep === 2 ? "Start" : "Next";
}

function openWalkthrough() {
  walkthroughReturnFocus = document.activeElement;
  walkthroughStep = 0;
  renderWalkthroughStep();
  byId("walkthrough-backdrop").classList.remove("hidden");
  byId("walkthrough-next").focus();
}

function closeWalkthrough() {
  try { localStorage.setItem("pantry-walkthrough-done", "1"); } catch {}
  byId("walkthrough-backdrop").classList.add("hidden");
  walkthroughReturnFocus?.focus?.();
}

function setupWalkthrough() {
  byId("btn-replay-walkthrough").addEventListener("click", openWalkthrough);
  byId("walkthrough-skip").addEventListener("click", closeWalkthrough);
  byId("walkthrough-back").addEventListener("click", () => {
    walkthroughStep = Math.max(0, walkthroughStep - 1);
    renderWalkthroughStep();
  });
  byId("walkthrough-next").addEventListener("click", () => {
    if (walkthroughStep === 2) return closeWalkthrough();
    walkthroughStep += 1;
    renderWalkthroughStep();
  });
  byId("walkthrough-backdrop").addEventListener("keydown", (e) => {
    if (e.key === "Escape") return closeWalkthrough();
    if (e.key !== "Tab") return;
    const items = [...e.currentTarget.querySelectorAll("button")].filter((b) => b.style.visibility !== "hidden");
    const edge = e.shiftKey ? items[0] : items[items.length - 1];
    if (document.activeElement === edge) {
      e.preventDefault();
      items[e.shiftKey ? items.length - 1 : 0].focus();
    }
  });
  let done = false;
  try { done = localStorage.getItem("pantry-walkthrough-done") === "1"; } catch {}
  if (!done) openWalkthrough();
}

// Automatic device & browser detection (desktop / tablet / mobile)
function detectDeviceProfile() {
  const ua = navigator.userAgent || "";
  const width = window.innerWidth || document.documentElement.clientWidth || 1024;
  const maxTouch = navigator.maxTouchPoints || 0;
  const coarsePointer = window.matchMedia && window.matchMedia("(pointer: coarse)").matches;
  const isIPadOS = /Macintosh/.test(ua) && maxTouch > 1;
  const isTabletUA = /iPad|Android(?!.*Mobile)|Tablet/i.test(ua) || isIPadOS;
  const isMobileUA = /iPhone|iPod|Android.*Mobile|Windows Phone|BlackBerry/i.test(ua);

  let formFactor = "desktop";
  if (width < 768 && (isMobileUA || coarsePointer)) {
    formFactor = "mobile";
  } else if (width < 1024 && (isTabletUA || coarsePointer)) {
    formFactor = "tablet";
  } else if (width < 640) {
    formFactor = "mobile";
  }

  const isStandalone =
    window.matchMedia?.("(display-mode: standalone)")?.matches ||
    window.navigator.standalone === true;
  const orientation = window.innerHeight >= window.innerWidth ? "portrait" : "landscape";

  const root = document.documentElement;
  root.dataset.device = formFactor;
  root.dataset.input = coarsePointer ? "touch" : "pointer";
  root.dataset.orientation = orientation;
  root.dataset.standalone = isStandalone ? "1" : "0";
}

function bindDeviceDetection() {
  detectDeviceProfile();
  let resizeTimer = null;
  const scheduleDetect = () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(detectDeviceProfile, 120);
  };
  window.addEventListener("resize", scheduleDetect, { passive: true });
  window.addEventListener("orientationchange", scheduleDetect, { passive: true });
  window.matchMedia?.("(pointer: coarse)")?.addEventListener?.("change", detectDeviceProfile);
  window.matchMedia?.("(display-mode: standalone)")?.addEventListener?.("change", detectDeviceProfile);
}

function bindEvents() {
  setupWalkthrough();
  document.querySelectorAll("[data-appearance-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const mode = btn.dataset.appearanceMode;
      applyAppearanceMode(mode);
      showToast(mode === "custom" ? "Custom appearance enabled" : `${mode === "night" ? "Night" : "Day"} theme active`);
    });
  });

  const colorInputMap = [
    ["color-primary", "primary"],
    ["color-accent", "accent"],
    ["color-bg", "bg"],
    ["color-surface", "surface"]
  ];
  for (const [id, key] of colorInputMap) {
    const input = document.getElementById(id);
    if (!input) continue;
    input.addEventListener("input", (e) => {
      const val = e.target.value;
      if (!isValidHexColor(val)) return;
      const currentMode = getAppearanceMode();
      const palette = getCustomPalette();
      if (currentMode !== "custom") {
        const base = currentMode === "night" ? DEFAULT_THEME_COLORS.night : DEFAULT_THEME_COLORS.day;
        palette.primary = palette.primary || base.primary;
        palette.accent = palette.accent || base.accent;
        palette.bg = palette.bg || base.bg;
        palette.surface = palette.surface || base.surface;
      }
      palette[key] = val;
      saveCustomPalette(palette);
      applyAppearanceMode("custom");
    });
  }

  const resetColorsBtn = document.getElementById("btn-reset-colors");
  if (resetColorsBtn) {
    resetColorsBtn.addEventListener("click", () => {
      saveCustomPalette({});
      applyAppearanceMode("day");
      showToast("Custom colors reset • Switched to Day");
    });
  }
  byId("confirm-cancel").addEventListener("click", () => closeConfirm(false));
  byId("confirm-ok").addEventListener("click", () => closeConfirm(true));
  byId("confirm-backdrop").addEventListener("click", (e) => {
    if (e.target.id === "confirm-backdrop") closeConfirm(false);
  });
  byId("confirm-backdrop").addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      closeConfirm(false);
    }
  });
  document.getElementById("modal-close").addEventListener("click", closeModal);
  document.getElementById("modal-backdrop").addEventListener("click", (e) => {
    if (e.target.id === "modal-backdrop" && e.currentTarget.dataset.lockBackdrop !== "1") closeModal();
  });

  document.querySelectorAll(".nav-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  document.getElementById("pantry-search").addEventListener("input", (e) => {
    state.pantrySearch = e.target.value;
    renderPantry();
  });
  document.getElementById("btn-add-pantry").addEventListener("click", () => openPantryForm());

  document.getElementById("btn-select-pantry").addEventListener("click", () => {
    state.pantrySelectMode = !state.pantrySelectMode;
    if (!state.pantrySelectMode) state.selectedPantryIds.clear();
    renderPantry();
  });

  document.getElementById("btn-select-all-pantry").addEventListener("click", () => {
    const filtered = getFilteredPantry();
    const allSelected = filtered.length > 0 && filtered.every((i) => state.selectedPantryIds.has(i.id));
    if (allSelected) {
      filtered.forEach((i) => state.selectedPantryIds.delete(i.id));
    } else {
      filtered.forEach((i) => state.selectedPantryIds.add(i.id));
    }
    renderPantry();
  });

  document.getElementById("btn-delete-selected-pantry").addEventListener("click", async () => {
    const count = state.selectedPantryIds.size;
    if (count === 0) return;
    const ok = await showConfirm({
      title: "Delete selected items?",
      message: `Delete ${count} selected item${count > 1 ? "s" : ""} from pantry?`,
      confirmText: "Delete",
      danger: true
    });
    if (ok) {
      await deletePantryItems(Array.from(state.selectedPantryIds));
      state.selectedPantryIds.clear();
      state.pantrySelectMode = false;
      showToast(`Deleted ${count} item${count > 1 ? "s" : ""}`);
      await refreshData();
    }
  });

  document.getElementById("btn-add-recipe").addEventListener("click", () => openRecipeForm());
  document.getElementById("btn-ai-import").addEventListener("click", openAiImportModal);

  document.querySelectorAll("[data-recipe-type]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.recipeType = btn.dataset.recipeType;
      state.recipeCategory = "All";
      state.recipeIngredientFilter = "";
      state.recipeSearch = "";
      const searchEl = document.getElementById("recipe-search");
      if (searchEl) searchEl.value = "";
      const ingEl = document.getElementById("recipe-ingredient-filter");
      if (ingEl) ingEl.value = "";
      renderRecipes();
    });
  });

  document.getElementById("recipe-search").addEventListener("input", (e) => {
    state.recipeSearch = e.target.value;
    renderRecipes();
  });

  document.getElementById("recipe-ingredient-filter").addEventListener("change", (e) => {
    state.recipeIngredientFilter = e.target.value;
    renderRecipes();
  });

  document.getElementById("btn-clear-recipe-filters").addEventListener("click", () => {
    state.recipeSearch = "";
    state.recipeCategory = "All";
    state.recipeIngredientFilter = "";
    const searchEl = document.getElementById("recipe-search");
    if (searchEl) searchEl.value = "";
    const ingEl = document.getElementById("recipe-ingredient-filter");
    if (ingEl) ingEl.value = "";
    renderRecipes();
  });

  document.getElementById("btn-copy-groceries").addEventListener("click", async () => {
    await navigator.clipboard.writeText(formatGroceryText());
    showToast("Grocery list copied");
  });

  document.getElementById("btn-share-groceries").addEventListener("click", async () => {
    const text = formatGroceryText();
    try {
      if (navigator.share) {
        await navigator.share({ title: "Grocery List", text });
      } else {
        await navigator.clipboard.writeText(text);
        showToast("Copied to clipboard");
      }
    } catch (err) {
      if (err?.name !== "AbortError") showToast("Share failed");
    }
  });

  document.getElementById("btn-save-settings").addEventListener("click", async () => {
    const key = document.getElementById("setting-gemini-key").value.trim();
    const model = document.getElementById("setting-gemini-model").value;
    await setSetting("geminiKey", key);
    if (model) await setSetting("geminiModel", model);
    showToast("Settings saved locally");
  });

  document.getElementById("btn-load-models").addEventListener("click", async () => {
    const key = document.getElementById("setting-gemini-key").value.trim();
    try {
      await setSetting("geminiKey", key);
      const prevModel = await getSetting("geminiModel", "");
      const models = await listGeminiModels(key);
      const sel = document.getElementById("setting-gemini-model");
      sel.replaceChildren();
      for (const m of models) {
        const opt = el("option", "", m.displayName);
        opt.value = m.name;
        sel.appendChild(opt);
      }
      const flash = models.find((m) => /flash/i.test(m.name));
      const chosen = models.some((m) => m.name === prevModel)
        ? prevModel
        : (flash?.name || models[0]?.name || "");
      if (chosen) {
        sel.value = chosen;
        await setSetting("geminiModel", chosen);
      }
      showToast(`Key saved • Loaded ${models.length} models`);
    } catch (err) {
      showToast(err.message);
    }
  });

  document.getElementById("setting-gemini-model").addEventListener("change", async (e) => {
    await setSetting("geminiModel", e.target.value);
  });

  document.getElementById("btn-export-backup").addEventListener("click", async () => {
    try {
      const data = await exportBackupData();
      const [geminiKey, geminiModel] = await Promise.all([
        getSetting("geminiKey", ""),
        getSetting("geminiModel", "")
      ]);
      const appearanceMode = getAppearanceMode();
      const theme = localStorage.getItem("pantry-theme") || "day";
      const customColors = { custom: getCustomPalette() };
      data.settings = {
        ...(data.settings || {}),
        ...(geminiKey ? { geminiKey } : {}),
        ...(geminiModel ? { geminiModel } : {}),
        appearanceMode,
        theme,
        customColors
      };
      const filename = `pantry-backup-${new Date().toISOString().slice(0, 10)}.json`;
      const jsonStr = JSON.stringify(data, null, 2);
      const blob = new Blob([jsonStr], { type: "application/json" });
      const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);
      const file = typeof File !== "undefined" ? new File([blob], filename, { type: "application/json" }) : null;

      if (isIOS && file && navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: filename });
      } else {
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1500);
      }

      const nowIso = new Date().toISOString();
      await setSetting("lastBackupAt", nowIso);
      showToast("Backup exported (API key included)");
      renderSettingsMeta();
    } catch (err) {
      if (err?.name !== "AbortError") showToast(err.message || "Export failed");
    }
  });

  document.getElementById("input-import-backup").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const ok = await showConfirm({
        title: "Restore backup?",
        message: "Replace all current pantry, recipes, and plan data with this backup?",
        confirmText: "Restore",
        danger: true
      });
      if (ok) {
        const res = await importBackupData(parsed);
        const importedKey = parsed?.settings?.geminiKey || parsed?.geminiKey || "";
        const importedModel = parsed?.settings?.geminiModel || parsed?.geminiModel || "";
        if (typeof importedKey === "string" && importedKey.trim()) {
          await setSetting("geminiKey", importedKey.trim());
          const keyInput = document.getElementById("setting-gemini-key");
          if (keyInput) keyInput.value = importedKey.trim();
        }
        if (typeof importedModel === "string" && importedModel.trim()) {
          await setSetting("geminiModel", importedModel.trim());
        }
        const importedColors = parsed?.settings?.customColors;
        if (importedColors && typeof importedColors === "object") {
          const source = importedColors.custom && typeof importedColors.custom === "object"
            ? importedColors.custom
            : (importedColors.day && typeof importedColors.day === "object" ? importedColors.day : importedColors);
          const clean = {};
          for (const k of ["primary", "accent", "bg", "surface"]) {
            if (source && isValidHexColor(source[k])) clean[k] = source[k];
          }
          saveCustomPalette(clean);
        }
        const importedMode = parsed?.settings?.appearanceMode;
        const importedTheme = parsed?.settings?.theme;
        if (importedMode === "day" || importedMode === "night" || importedMode === "custom") {
          applyAppearanceMode(importedMode);
        } else if (importedTheme === "night") {
          applyAppearanceMode("night");
        } else {
          applyAppearanceMode("day");
        }
        const msg = res?.skippedCooked > 0
          ? `Backup restored (${res.skippedCooked} old cooked entries skipped)`
          : "Backup restored";
        showToast(msg);
        await refreshData();
      }
    } catch (err) {
      showToast(err.message || "Invalid backup file");
    }
    e.target.value = "";
  });

  document.getElementById("btn-clear-data").addEventListener("click", async () => {
    const ok = await showConfirm({
      title: "Clear all data?",
      message: "Clear all Pantry + Recipe Book data? This cannot be undone.",
      confirmText: "Clear data",
      danger: true
    });
    if (ok) {
      await clearAllPantryData();
      document.getElementById("setting-gemini-key").value = "";
      showToast("Pantry data cleared");
      await refreshData();
    }
  });
}

(async function init() {
  bindDeviceDetection();
  applyAppearanceMode(getAppearanceMode());
  bindEvents();
  await refreshData();
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }
})();
