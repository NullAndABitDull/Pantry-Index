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

const WALKTHROUGH_STEPS = [
  {
    title: "Stock your shelf.",
    text: "Add what you already have.",
    have: 0,
    need: 10
  },
  {
    title: "Save a recipe.",
    text: "Type it, or paste it for AI import.",
    have: 5,
    need: 10
  },
  {
    title: "Get your list.",
    text: "Pick dishes and see only what’s missing.",
    have: 10,
    need: 10
  }
];

const state = {
  tab: "pantry",
  pantryCategory: "All",
  pantrySearch: "",
  pantrySelectMode: false,
  selectedPantryIds: new Set(),
  recipeType: "food",
  pantry: [],
  recipes: [],
  plan: [],
  walkthroughStep: 0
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

// The jar: inline SVG 32x44px (lid, rounded body, fill)
function createJarSvg(have, need) {
  const SVG_NS = "http://www.w3.org/2000/svg";
  const ratio = need > 0 ? Math.min(Math.max(Number(have) || 0, 0) / Number(need), 1) : 0;
  const bodyTop = 10;
  const bodyHeight = 30;
  const fillHeight = Math.max(0, Math.round(ratio * bodyHeight * 100) / 100);
  const fillY = Math.round((bodyTop + bodyHeight - fillHeight) * 100) / 100;

  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 32 44");
  svg.setAttribute("class", "jar-svg");
  svg.setAttribute("aria-hidden", "true");

  const clipId = `jar-clip-${Math.random().toString(36).slice(2, 9)}`;
  const defs = document.createElementNS(SVG_NS, "defs");
  const clip = document.createElementNS(SVG_NS, "clipPath");
  clip.setAttribute("id", clipId);
  const clipRect = document.createElementNS(SVG_NS, "rect");
  clipRect.setAttribute("x", "5");
  clipRect.setAttribute("y", String(bodyTop));
  clipRect.setAttribute("width", "22");
  clipRect.setAttribute("height", String(bodyHeight));
  clipRect.setAttribute("rx", "6");
  clip.appendChild(clipRect);
  defs.appendChild(clip);
  svg.appendChild(defs);

  // Jar lid
  const lid = document.createElementNS(SVG_NS, "rect");
  lid.setAttribute("x", "8");
  lid.setAttribute("y", "2");
  lid.setAttribute("width", "16");
  lid.setAttribute("height", "5");
  lid.setAttribute("rx", "2");
  lid.setAttribute("fill", "var(--muted)");
  svg.appendChild(lid);

  // Jar glass body
  const body = document.createElementNS(SVG_NS, "rect");
  body.setAttribute("x", "5");
  body.setAttribute("y", String(bodyTop));
  body.setAttribute("width", "22");
  body.setAttribute("height", String(bodyHeight));
  body.setAttribute("rx", "6");
  body.setAttribute("fill", "var(--glass)");
  body.setAttribute("stroke", "var(--muted)");
  body.setAttribute("stroke-width", "1.5");
  svg.appendChild(body);

  // Jar contents fill
  if (fillHeight > 0) {
    const fill = document.createElementNS(SVG_NS, "rect");
    fill.setAttribute("class", "jar-fill");
    fill.setAttribute("x", "5");
    fill.setAttribute("y", String(fillY));
    fill.setAttribute("width", "22");
    fill.setAttribute("height", String(fillHeight));
    fill.setAttribute("clip-path", `url(#${clipId})`);
    svg.appendChild(fill);
  }

  return svg;
}

// Theme management: follow phone setting until user taps Day/Night button
const darkQuery = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;

function getEffectiveTheme() {
  const saved = localStorage.getItem("pantry-theme");
  if (saved === "day" || saved === "night") return saved;
  return darkQuery && darkQuery.matches ? "night" : "day";
}

function updateThemeUI(effective) {
  const btn = document.getElementById("theme-toggle");
  if (btn) btn.textContent = effective === "night" ? "Day" : "Night";
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", effective === "night" ? "#101A16" : "#F3F6F4");
}

function applyTheme(theme, persist = true) {
  const t = theme === "night" ? "night" : "day";
  document.documentElement.setAttribute("data-theme", t);
  if (persist) localStorage.setItem("pantry-theme", t);
  updateThemeUI(t);
}

function initTheme() {
  const saved = localStorage.getItem("pantry-theme");
  if (saved === "day" || saved === "night") {
    document.documentElement.setAttribute("data-theme", saved);
    updateThemeUI(saved);
  } else {
    document.documentElement.removeAttribute("data-theme");
    updateThemeUI(getEffectiveTheme());
  }
  if (darkQuery && darkQuery.addEventListener) {
    darkQuery.addEventListener("change", () => {
      if (!localStorage.getItem("pantry-theme")) {
        updateThemeUI(getEffectiveTheme());
      }
    });
  }
}

function toggleTheme() {
  const cur = getEffectiveTheme();
  applyTheme(cur === "night" ? "day" : "night", true);
}

// Internal confirmation sheet (replaces native browser prompt)
let confirmResolve = null;
let confirmReturnFocusEl = null;

function showConfirm({ title = "Confirm", message = "", confirmText = "Confirm", cancelText = "Cancel", danger = false } = {}) {
  return new Promise((resolve) => {
    confirmResolve = resolve;
    confirmReturnFocusEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    document.getElementById("confirm-title").textContent = title;
    document.getElementById("confirm-message").textContent = message;

    const cancelBtn = document.getElementById("confirm-cancel");
    const okBtn = document.getElementById("confirm-ok");
    cancelBtn.textContent = cancelText;
    okBtn.textContent = confirmText;
    okBtn.className = `btn ${danger ? "danger" : "primary"}`;

    document.getElementById("confirm-backdrop").classList.remove("hidden");
    cancelBtn.focus();
  });
}

function closeConfirm(result) {
  const backdrop = document.getElementById("confirm-backdrop");
  if (backdrop.classList.contains("hidden")) return;
  backdrop.classList.add("hidden");

  if (confirmReturnFocusEl && confirmReturnFocusEl.isConnected) {
    confirmReturnFocusEl.focus();
  }
  confirmReturnFocusEl = null;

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

// Walkthrough sheet
function renderWalkthroughStep() {
  const step = WALKTHROUGH_STEPS[state.walkthroughStep];
  document.getElementById("walkthrough-step-label").textContent = `Step ${state.walkthroughStep + 1} of ${WALKTHROUGH_STEPS.length}`;
  document.getElementById("walkthrough-title").textContent = step.title;
  document.getElementById("walkthrough-text").textContent = step.text;
  const jarWrap = document.getElementById("walkthrough-jar");
  jarWrap.replaceChildren(createJarSvg(step.have, step.need));

  const backBtn = document.getElementById("walkthrough-back");
  backBtn.disabled = state.walkthroughStep === 0;
  backBtn.style.visibility = state.walkthroughStep === 0 ? "hidden" : "visible";

  const nextBtn = document.getElementById("walkthrough-next");
  nextBtn.textContent = state.walkthroughStep === WALKTHROUGH_STEPS.length - 1 ? "Start" : "Next";
}

let walkthroughReturnFocusEl = null;

function readWalkthroughDone() {
  try {
    return localStorage.getItem("pantry-walkthrough-done") === "1";
  } catch {
    return false;
  }
}

function writeWalkthroughDone() {
  try {
    localStorage.setItem("pantry-walkthrough-done", "1");
  } catch {
    // Ignore storage errors
  }
}

function getWalkthroughFocusable() {
  const sheet = document.querySelector("#walkthrough-backdrop .modal-sheet");
  if (!sheet) return [];
  return Array.from(
    sheet.querySelectorAll('button:not([disabled]), [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')
  ).filter((node) => node.offsetParent !== null && getComputedStyle(node).visibility !== "hidden");
}

function openWalkthrough() {
  walkthroughReturnFocusEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  state.walkthroughStep = 0;
  renderWalkthroughStep();
  const backdrop = document.getElementById("walkthrough-backdrop");
  backdrop.classList.remove("hidden");
  const focusables = getWalkthroughFocusable();
  if (focusables.length > 0) focusables[0].focus();
}

function closeWalkthrough() {
  writeWalkthroughDone();
  document.getElementById("walkthrough-backdrop").classList.add("hidden");
  if (walkthroughReturnFocusEl && walkthroughReturnFocusEl.isConnected) {
    walkthroughReturnFocusEl.focus();
  }
  walkthroughReturnFocusEl = null;
}

// Tab switching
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

function computePlannedNeedMap() {
  const recipeMap = new Map(state.recipes.map((r) => [r.id, r]));
  const needMap = new Map();
  for (const entry of state.plan) {
    if (entry.status !== "planned") continue;
    const recipe = recipeMap.get(entry.recipeId);
    if (!recipe) continue;
    const baseServings = Math.max(1, Number(recipe.baseServings) || 1);
    const scale = (Number(entry.servings) || 0) / baseServings;
    if (scale <= 0) continue;
    for (const ing of recipe.ingredients || []) {
      if (ing.unit === "taste") continue;
      const nameKey = ing.nameKey || makeNameKey(ing.name);
      if (!nameKey) continue;
      const unit = ing.unit === "pc" ? "pc" : "g";
      const key = `${nameKey}||${unit}`;
      const scaled = ceilEpsilon((Number(ing.quantity) || 0) * scale);
      needMap.set(key, (needMap.get(key) || 0) + scaled);
    }
  }
  return needMap;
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

function createEmptyState(message, buttonLabel, onClick) {
  const box = el("div", "empty-state");
  box.appendChild(el("p", "", message));
  if (buttonLabel && onClick) {
    const btn = el("button", "btn primary", buttonLabel);
    btn.type = "button";
    btn.addEventListener("click", onClick);
    box.appendChild(btn);
  }
  return box;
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

  const filtered = getFilteredPantry();
  const container = document.getElementById("pantry-list");
  container.replaceChildren();

  if (state.pantry.length === 0) {
    container.appendChild(
      createEmptyState("Your shelf is empty. Add what you have at home.", "Add item", () => openPantryForm())
    );
    return;
  }

  if (filtered.length === 0) {
    container.appendChild(createEmptyState("No pantry items match your search or filter."));
    return;
  }

  const plannedNeedMap = computePlannedNeedMap();
  const grouped = new Map();
  for (const item of filtered) {
    const cat = item.category || "Other";
    if (!grouped.has(cat)) grouped.set(cat, []);
    grouped.get(cat).push(item);
  }

  for (const [cat, items] of grouped.entries()) {
    const block = el("div", "category-block");
    block.appendChild(el("div", "group-header", cat));
    items.sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      const row = el("div", "list-row");
      const left = el("div", "row-left");

      if (state.pantrySelectMode) {
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.className = "pantry-select-checkbox";
        cb.checked = state.selectedPantryIds.has(item.id);
        cb.setAttribute("aria-label", `Select ${capitalizeFirst(item.name)}`);
        cb.addEventListener("change", () => {
          if (cb.checked) state.selectedPantryIds.add(item.id);
          else state.selectedPantryIds.delete(item.id);
          document.getElementById("pantry-selected-count").textContent = `${state.selectedPantryIds.size} selected`;
        });
        left.appendChild(cb);
      }

      const needKey = `${item.nameKey || makeNameKey(item.name)}||${item.unit}`;
      const needed = plannedNeedMap.get(needKey) || 0;
      if (needed > 0) {
        left.appendChild(createJarSvg(item.quantity, needed));
      }

      const textWrap = el("div", "row-text");
      textWrap.appendChild(el("div", "item-name", capitalizeFirst(item.name)));
      if (needed > 0) {
        textWrap.appendChild(el("div", "muted-text small", `have ${item.quantity}, need ${needed} ${item.unit}`));
      }
      left.appendChild(textWrap);
      row.appendChild(left);

      const right = el("div", "row-right");
      right.appendChild(el("span", "qty-badge", `${item.quantity} ${item.unit}`));

      if (!state.pantrySelectMode) {
        const editBtn = el("button", "btn secondary small", "Edit");
        editBtn.type = "button";
        editBtn.addEventListener("click", () => openPantryForm(item));
        right.appendChild(editBtn);
      }

      row.appendChild(right);
      block.appendChild(row);
    }
    container.appendChild(block);
  }
}

function openPantryForm(existing = null) {
  const form = el("form");

  const nameLabel = el("label", "field-label", "Item name");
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
  const saveBtn = el("button", "btn primary", existing ? "Save changes" : "Add item");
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

  openModal(existing ? "Edit pantry item" : "Add pantry item", form, true);
}

// ---------------- RECIPES ----------------
function createRecipeCard(r, isReady = false) {
  const card = el("div", "recipe-row");
  const top = el("div", "recipe-row-top");
  const left = el("div", "row-text");
  left.appendChild(el("div", "item-name", r.title));
  const catText = r.category ? `${r.category} • ` : "";
  left.appendChild(
    el("div", "muted-text small", `${catText}Serves ${r.baseServings} • ${(r.ingredients || []).length} ingredients`)
  );
  top.appendChild(left);
  if (isReady) {
    top.appendChild(el("span", "badge", "In stock"));
  }
  card.appendChild(top);

  const actions = el("div", "row-gap");
  const viewBtn = el("button", "btn secondary small", "View steps");
  viewBtn.type = "button";
  viewBtn.addEventListener("click", () => openRecipeViewer(r));

  const cookBtn = el("button", "btn primary small", "+ Plan to cook");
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

function renderRecipes() {
  const isDrinks = state.recipeType === "drinks";
  const pill = document.getElementById("recipe-type-pill");
  if (pill) pill.style.transform = isDrinks ? "translateX(100%)" : "translateX(0%)";
  document.querySelectorAll("[data-recipe-type]").forEach((b) => {
    b.classList.toggle("active", b.dataset.recipeType === state.recipeType);
  });

  const filteredRecipes = state.recipes.filter((r) => isDrinks ? isDrinkRecipe(r) : !isDrinkRecipe(r));
  document.getElementById("kpi-recipes-count").textContent = String(filteredRecipes.length);
  const readyRecipes = getReadyRecipes(state.pantry, filteredRecipes);
  document.getElementById("kpi-recipes-ready").textContent = String(readyRecipes.length);

  const readyList = document.getElementById("recipes-ready-list");
  readyList.replaceChildren();
  if (readyRecipes.length === 0) {
    readyList.appendChild(
      createEmptyState(isDrinks ? "No drinks have all ingredients in stock right now." : "No food recipes have all ingredients in stock right now.")
    );
  } else {
    for (const r of readyRecipes) {
      readyList.appendChild(createRecipeCard(r, true));
    }
  }

  const container = document.getElementById("recipes-list");
  container.replaceChildren();

  if (state.recipes.length === 0) {
    container.appendChild(
      createEmptyState("No recipes yet. Save one you cook often.", "Add recipe", () => openRecipeForm())
    );
    return;
  }

  if (filteredRecipes.length === 0) {
    container.appendChild(
      createEmptyState(
        isDrinks ? "No drinks saved in this filter yet." : "No food recipes saved in this filter yet.",
        "Add recipe",
        () => openRecipeForm()
      )
    );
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
  const focusBtn = el("button", "btn secondary small", "Step-by-step");
  focusBtn.type = "button";
  modeBar.append(checklistBtn, focusBtn);
  wrap.appendChild(modeBar);

  const ingBlock = el("div", "category-block");
  ingBlock.style.marginTop = "12px";
  ingBlock.appendChild(el("div", "group-header", "Ingredients"));
  for (const ing of recipe.ingredients || []) {
    const row = el("div", "list-row");
    row.appendChild(el("div", "item-name", capitalizeFirst(ing.name)));
    if (ing.unit === "taste") {
      row.appendChild(el("span", "qty-badge", "to taste"));
    } else {
      const qty = ceilEpsilon((Number(ing.quantity) || 0) * scale);
      row.appendChild(el("span", "qty-badge", `${qty} ${ing.unit}`));
    }
    ingBlock.appendChild(row);
  }
  wrap.appendChild(ingBlock);

  const steps = Array.isArray(recipe.steps) && recipe.steps.length > 0
    ? recipe.steps
    : ["No steps saved for this recipe yet."];

  const stepsSection = el("div");
  stepsSection.style.marginTop = "14px";
  wrap.appendChild(stepsSection);

  const doneSet = new Set();
  let stepIndex = 0;
  let mode = "checklist";

  function renderStepsSection() {
    stepsSection.replaceChildren();
    checklistBtn.className = `btn small ${mode === "checklist" ? "primary" : "secondary"}`;
    focusBtn.className = `btn small ${mode === "focus" ? "primary" : "secondary"}`;

    if (mode === "checklist") {
      const block = el("div", "category-block");
      block.appendChild(el("div", "group-header", "Steps"));
      const ul = el("ul", "step-checklist");
      steps.forEach((stepText, idx) => {
        const li = el("li", `step-check-item${doneSet.has(idx) ? " done" : ""}`);
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = doneSet.has(idx);
        cb.addEventListener("change", () => {
          if (cb.checked) doneSet.add(idx);
          else doneSet.delete(idx);
          renderStepsSection();
        });
        const txt = el("div", "", `${idx + 1}. ${stepText}`);
        li.append(cb, txt);
        ul.appendChild(li);
      });
      block.appendChild(ul);
      stepsSection.appendChild(block);
    } else {
      const block = el("div", "settings-section");
      block.appendChild(el("div", "step-progress", `Step ${stepIndex + 1} of ${steps.length}`));
      block.appendChild(el("div", "step-card", steps[stepIndex]));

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

      const nextBtn = el("button", "btn primary", stepIndex === steps.length - 1 ? "Done" : "Next step");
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
      block.appendChild(nav);
      stepsSection.appendChild(block);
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

  const titleLabel = el("label", "field-label", "Recipe title");
  const titleInput = el("input", "input-field");
  titleInput.required = true;
  titleInput.value = existing ? existing.title : "";

  const recCatLabel = el("label", "field-label", "Recipe category");
  const recCatSelect = el("select", "input-field");
  const RECIPE_CATEGORIES = ["General", "Breakfast", "Lunch", "Dinner", "Snack", "Dessert", "Drink", "Side dish", "Soup"];
  const currentRecCat = existing?.category || "General";
  if (!RECIPE_CATEGORIES.includes(currentRecCat)) RECIPE_CATEGORIES.push(currentRecCat);
  for (const rc of RECIPE_CATEGORIES) {
    const o = el("option", "", rc);
    o.value = rc;
    if (rc === currentRecCat) o.selected = true;
    recCatSelect.appendChild(o);
  }

  const servLabel = el("label", "field-label", "Base servings");
  const servInput = el("input", "input-field");
  servInput.type = "number";
  servInput.min = "1";
  servInput.step = "1";
  servInput.required = true;
  servInput.value = existing ? String(existing.baseServings || 1) : "2";

  const ingHeader = el("label", "field-label", "Ingredients (g, pc, or to taste) & category");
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
    rmBtn.setAttribute("aria-label", "Remove ingredient");
    rmBtn.addEventListener("click", () => wrapper.remove());

    row.append(nIn, qIn, uSel, rmBtn);

    const cSel = el("select", "input-field ing-category-select");
    cSel.setAttribute("aria-label", "Ingredient category");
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

  const addIngBtn = el("button", "btn secondary small", "+ Add ingredient");
  addIngBtn.type = "button";
  addIngBtn.addEventListener("click", () => addIngRow());

  const stepsLabel = el("label", "field-label", "Steps (one per line)");
  const stepsArea = el("textarea", "input-field");
  stepsArea.rows = 4;
  stepsArea.value = existing?.steps?.length ? existing.steps.join("\n") : prefillStepsText;

  const actions = el("div", "row-gap");
  const saveBtn = el("button", "btn primary", isReview ? "Save imported recipe" : "Save recipe");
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

  openModal(isReview ? "Review imported recipe" : existing?.id ? "Edit recipe" : "Manual recipe", form, true);
}

function openAiImportModal() {
  const wrap = el("div");
  const note = el(
    "p",
    "muted-text small",
    "Upload recipe photos or screenshots, paste recipe text, or enter a URL. If AI import fails or no key is set, the manual form opens with your text kept."
  );

  const photoLabel = el("label", "field-label", "Upload recipe photos / screenshots (optional, multiple allowed)");
  const photoInput = document.createElement("input");
  photoInput.type = "file";
  photoInput.accept = "image/*";
  photoInput.multiple = true;
  photoInput.className = "input-field";

  const previewWrap = el("div", "ai-photo-preview-wrap hidden");
  const previewGrid = el("div", "ai-photo-preview-grid");
  const clearPhotoBtn = el("button", "btn secondary small", "Clear all photos");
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
    photoInput.value = "";
  });

  clearPhotoBtn.addEventListener("click", () => {
    photoInput.value = "";
    selectedImages = [];
    renderPhotoPreviews();
  });

  const textLabel = el("label", "field-label", "Recipe text, URL, or notes");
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
      openRecipeForm(null, raw, false);
      showToast(err.message || "AI failed — opened manual form");
    }
  });

  actions.appendChild(runBtn);
  wrap.append(note, photoLabel, photoInput, previewWrap, textLabel, input, status, actions);
  openModal("AI recipe import", wrap);
}

// ---------------- COOK ----------------
function renderCook() {
  const recipeMap = new Map(state.recipes.map((r) => [r.id, r]));
  const entries = state.plan.filter((p) => p.status === "planned");

  const container = document.getElementById("cook-list");
  container.replaceChildren();

  if (entries.length === 0) {
    container.appendChild(
      createEmptyState("Pick a dish to plan your next meal.", "Choose recipe", () => switchTab("recipes"))
    );
    return;
  }

  for (const p of entries) {
    const r = recipeMap.get(p.recipeId);
    if (!r) continue;
    const card = el("div", "recipe-row");
    const row = el("div", "recipe-row-top");
    const left = el("div", "row-text");
    left.appendChild(el("div", "item-name", r.title));
    left.appendChild(el("div", "muted-text small", `Base: ${r.baseServings} servings`));
    row.appendChild(left);

    const stepper = el("div", "stepper");
    const minus = el("button", "", "−");
    minus.type = "button";
    minus.setAttribute("aria-label", `Decrease servings for ${r.title}`);
    minus.addEventListener("click", async () => {
      if (p.servings > 1) {
        await putItem("plan", { ...p, servings: p.servings - 1 });
        await refreshData();
      }
    });
    const val = el("span", "", String(p.servings));
    const plus = el("button", "", "+");
    plus.type = "button";
    plus.setAttribute("aria-label", `Increase servings for ${r.title}`);
    plus.addEventListener("click", async () => {
      await putItem("plan", { ...p, servings: p.servings + 1 });
      await refreshData();
    });
    stepper.append(minus, val, plus);
    row.appendChild(stepper);
    card.appendChild(row);

    const actions = el("div", "row-gap");
    const guideBtn = el("button", "btn secondary small", "Follow steps");
    guideBtn.type = "button";
    guideBtn.addEventListener("click", () => openRecipeViewer(r, p.servings));

    const cookedBtn = el("button", "btn primary small", "Mark cooked");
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

  const hasPlanned = state.plan.some((p) => p.status === "planned");
  document.getElementById("kpi-grocery-missing").textContent = String(missingItems.length);
  document.getElementById("kpi-grocery-taste").textContent = String(tasteItems.length);

  const list = document.getElementById("groceries-list");
  list.replaceChildren();

  if (!hasPlanned) {
    list.appendChild(
      createEmptyState("Nothing to buy. Plan a dish to see what's missing.", "Go to Cook", () => switchTab("cook"))
    );
  } else if (missingItems.length === 0) {
    list.appendChild(createEmptyState("You have everything you need."));
  } else {
    for (const [cat, items] of grouped.entries()) {
      const block = el("div", "category-block");
      block.appendChild(el("div", "group-header", cat));
      for (const item of items) {
        const row = el("div", "list-row");
        const left = el("div", "row-left");
        left.appendChild(createJarSvg(item.stock, item.need));

        const textWrap = el("div", "row-text");
        textWrap.appendChild(el("div", "item-name", capitalizeFirst(item.name)));
        textWrap.appendChild(
          el("div", "muted-text small", `have ${item.stock}, need ${item.need} ${item.unit}`)
        );
        left.appendChild(textWrap);
        row.appendChild(left);

        const right = el("div", "row-right");
        right.appendChild(el("span", "qty-badge missing-text", `${item.missing} ${item.unit}`));
        const boughtBtn = el("button", "btn primary small", "Bought");
        boughtBtn.type = "button";
        boughtBtn.addEventListener("click", () => openBoughtPrompt(item));
        right.appendChild(boughtBtn);

        row.appendChild(right);
        block.appendChild(row);
      }
      list.appendChild(block);
    }
  }

  const tasteWrap = document.getElementById("groceries-taste");
  tasteWrap.replaceChildren();
  if (tasteItems.length > 0) {
    const block = el("div", "category-block");
    block.style.marginTop = "14px";
    block.appendChild(el("div", "group-header", "Check you have these (to taste)"));
    for (const t of tasteItems) {
      block.appendChild(el("div", "list-row", capitalizeFirst(t.name)));
    }
    tasteWrap.appendChild(block);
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

  const btn = el("button", "btn primary", "Add to pantry");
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

  openModal("Mark bought", form);
}

function formatGroceryText() {
  const { missingItems, grouped, tasteItems } = calculateGroceries(
    state.pantry,
    state.recipes,
    state.plan
  );
  if (missingItems.length === 0 && tasteItems.length === 0) return "Grocery list is empty.";
  const lines = ["Pantry grocery list:"];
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
function bindEvents() {
  document.getElementById("theme-toggle").addEventListener("click", toggleTheme);
  document.getElementById("btn-settings-theme").addEventListener("click", toggleTheme);
  document.getElementById("btn-replay-walkthrough").addEventListener("click", openWalkthrough);
  document.getElementById("walkthrough-skip").addEventListener("click", closeWalkthrough);
  document.getElementById("walkthrough-close").addEventListener("click", closeWalkthrough);
  document.getElementById("walkthrough-back").addEventListener("click", () => {
    if (state.walkthroughStep > 0) {
      state.walkthroughStep -= 1;
      renderWalkthroughStep();
    }
  });
  document.getElementById("walkthrough-next").addEventListener("click", () => {
    if (state.walkthroughStep < WALKTHROUGH_STEPS.length - 1) {
      state.walkthroughStep += 1;
      renderWalkthroughStep();
      const focusables = getWalkthroughFocusable();
      if (focusables.length > 0) focusables[0].focus();
    } else {
      closeWalkthrough();
    }
  });
  document.getElementById("walkthrough-backdrop").addEventListener("keydown", (e) => {
    const backdrop = document.getElementById("walkthrough-backdrop");
    if (backdrop.classList.contains("hidden")) return;
    if (e.key === "Escape") {
      e.preventDefault();
      closeWalkthrough();
      return;
    }
    if (e.key === "Tab") {
      const focusables = getWalkthroughFocusable();
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  });

  document.getElementById("confirm-cancel").addEventListener("click", () => closeConfirm(false));
  document.getElementById("confirm-ok").addEventListener("click", () => closeConfirm(true));
  document.getElementById("confirm-backdrop").addEventListener("click", (e) => {
    if (e.target.id === "confirm-backdrop") closeConfirm(false);
  });
  document.getElementById("confirm-backdrop").addEventListener("keydown", (e) => {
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
      renderRecipes();
    });
  });

  document.getElementById("btn-copy-groceries").addEventListener("click", async () => {
    await navigator.clipboard.writeText(formatGroceryText());
    showToast("Grocery list copied");
  });

  document.getElementById("btn-share-groceries").addEventListener("click", async () => {
    const text = formatGroceryText();
    try {
      if (navigator.share) {
        await navigator.share({ title: "Grocery list", text });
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
      showToast("Backup exported (API key excluded)");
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
      message: "Clear all Pantry + Recipe Book data? Your Bills tracker data will NOT be touched.",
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
  initTheme();
  bindEvents();
  await refreshData();
  if (!readWalkthroughDone()) {
    openWalkthrough();
  }
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }
})();
