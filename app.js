"use strict";
/* SSBfarm 畜牧器具訂購 — GitHub Pages 前台
 * 正式模式：透過 Google Apps Script 讀寫 Google Sheet（見 apps-script/Code.gs）
 * 展示模式：config.js 的 API_URL 為空時，使用 catalog-fallback.js，
 *           訂單只存在這台裝置，不會寫進 Google Sheet。
 */

// ---------- 純邏輯（與 apps-script/Code.gs 的同名邏輯保持一致） ----------

const CATEGORIES = ["繁殖授精", "注射針筒", "手術器械", "記號與耳牌", "飲水設備", "飼養設備", "保溫燈具", "防疫清潔", "其他"];

function baseUnitOf(product) {
  return (product.unit || "").trim() || "個";
}

function normalizeUnit(unit) {
  const u = String(unit || "").trim();
  if (u === "顆") return "個";
  if (u.toUpperCase() === "KG") return "公斤";
  return u;
}

/**
 * 從廠商正式名稱解析可選訂購單位。
 * 例：「子母授精管(大頭)5支/包 500支/箱」基本單位支
 *     → 支(factor 1)、包(factor 5)、箱(factor 500)
 * factor = 1 個該單位換算成基本單位的數量；無法確定時為 null（不亂猜）。
 */
function parseUnitOptions(product) {
  const base = baseUnitOf(product);
  const vendor = String(product.vendorName || "");
  const found = new Map(); // unit -> factor|null

  const add = (unit, numeratorQty, numeratorUnit) => {
    unit = String(unit || "").trim();
    if (!unit || unit === base) return;
    let factor = null;
    if (numeratorQty != null && normalizeUnit(numeratorUnit) === normalizeUnit(base)) {
      factor = Number(numeratorQty);
    }
    if (!found.has(unit) || (found.get(unit) == null && factor != null)) {
      found.set(unit, factor);
    }
  };

  let m;
  // 500支/箱、12小盒/簍、20瓶/箱、25KG/包、100個/大包
  const reSlash = /(\d+(?:\.\d+)?)\s*(支|個|顆|瓶|片|盒|小盒|包|大包|小包|捆|串|組|雙|公斤|KG|kg)\s*\/\s*(箱|大包|小包|包|串|組|盒|簍|捆)/g;
  while ((m = reSlash.exec(vendor)) !== null) add(m[3], m[1], m[2]);

  // 10個1串、100片1小盒
  const reOne = /(\d+(?:\.\d+)?)\s*(支|個|顆|瓶|片)\s*1\s*(串|包|組|小盒|盒)/g;
  while ((m = reOne.exec(vendor)) !== null) add(m[3] === "小盒" ? "盒" : m[3], m[1], m[2]);

  // 每盒100支
  const rePerBox = /每盒\s*(\d+(?:\.\d+)?)\s*(支|片|個|顆)/g;
  while ((m = rePerBox.exec(vendor)) !== null) add("盒", m[1], m[2]);

  // (60/箱)：只有數字沒有單位，視為基本單位數量
  const reBareBox = /(\d+(?:\.\d+)?)\s*\/\s*箱/g;
  while ((m = reBareBox.exec(vendor)) !== null) {
    if (!found.has("箱")) found.set("箱", Number(m[1]));
  }

  // 最低購買量提到的包裝單位也要能選：1包(5支)、1組(100片)、訂購1箱、1捆
  const minimum = String(product.minimum || "");
  const minUnit = minimum.match(/(?:訂購)?\s*\d+\s*(箱|大包|小包|包|串|組|捆)/);
  if (minUnit && minUnit[1] !== base && !found.has(minUnit[1])) {
    const paren = minimum.match(/\((\d+(?:\.\d+)?)\s*(支|個|顆|瓶|片)\)/);
    add(minUnit[1], paren ? paren[1] : null, paren ? paren[2] : null);
  }

  const options = [{ unit: base, factor: 1, isBase: true }];
  for (const [unit, factor] of found) options.push({ unit, factor, isBase: false });
  return options;
}

/**
 * 解析最低購買量。
 * 回傳 { text, minBaseQty, mustUnit }
 *  - minBaseQty：用基本單位訂購時至少要訂的數量（無法確定為 null）
 *  - mustUnit：只能用某包裝單位訂（如「訂購1箱」且換算不明時為「箱」）
 */
function parseMinimum(product) {
  const text = String(product.minimum || "").trim();
  const base = baseUnitOf(product);
  const result = { text, minBaseQty: null, mustUnit: null };
  if (!text) return result;

  // 1包(5支) / 1組(100片) / 1串(10個) / 1小包(10個)
  const paren = text.match(/\((\d+(?:\.\d+)?)\s*(支|個|顆|瓶|片)\)/);
  if (paren && normalizeUnit(paren[2]) === normalizeUnit(base)) {
    result.minBaseQty = Number(paren[1]);
    return result;
  }

  // 5支 / 5個 / 10支 / 1盒 / 1捆（單位與基本單位相同時）
  const plain = text.match(/^(\d+(?:\.\d+)?)\s*(\S+)$/);
  if (plain && normalizeUnit(plain[2]) === normalizeUnit(base)) {
    result.minBaseQty = Number(plain[1]);
    return result;
  }

  // 訂購1箱 / 1箱 / 1串 / 1捆 等包裝單位最低量
  const pack = text.match(/(?:訂購)?\s*(\d+(?:\.\d+)?)\s*(箱|大包|小包|包|串|組|捆)/);
  if (pack) {
    const qty = Number(pack[1]);
    const unit = pack[2];
    const option = parseUnitOptions(product).find((o) => o.unit === unit);
    if (option && option.factor != null) {
      result.minBaseQty = qty * option.factor;
    } else if (unit === "箱") {
      result.mustUnit = "箱";
    }
  }
  return result;
}

function validateItem(product, qty, unit) {
  const name = product.shortName || product.code;
  if (!(Number(qty) > 0)) return `「${name}」數量要大於 0`;
  const decimalOk = unit === "公斤" || unit === "尺";
  if (!decimalOk && !Number.isInteger(Number(qty))) return `「${name}」數量請填整數`;
  const min = parseMinimum(product);
  if (min.mustUnit && unit !== min.mustUnit) {
    return `「${name}」最低購買量是「${min.text}」，請改選「${min.mustUnit}」訂購`;
  }
  if (unit === baseUnitOf(product) && min.minBaseQty != null && Number(qty) < min.minBaseQty) {
    return `「${name}」最低購買量是「${min.text}」，用「${unit}」訂至少要 ${min.minBaseQty}${unit}`;
  }
  return null;
}

function convertedQty(product, qty, unit) {
  const option = parseUnitOptions(product).find((o) => o.unit === unit);
  if (!option || option.factor == null) return null;
  return Number(qty) * option.factor;
}

function defaultSelection(product) {
  const min = parseMinimum(product);
  if (min.mustUnit) return { qty: 1, unit: min.mustUnit };
  return { qty: min.minBaseQty || 1, unit: baseUnitOf(product) };
}

function normalizePhotoUrl(url) {
  const u = String(url || "").trim();
  if (!u) return "";
  const driveFile = u.match(/drive\.google\.com\/file\/d\/([\w-]+)/);
  if (driveFile) return `https://drive.google.com/thumbnail?id=${driveFile[1]}&sz=w600`;
  const driveOpen = u.match(/drive\.google\.com\/open\?id=([\w-]+)/);
  if (driveOpen) return `https://drive.google.com/thumbnail?id=${driveOpen[1]}&sz=w600`;
  return u;
}

function aggregateOrders(orders, includeSent) {
  const map = new Map();
  for (const order of orders) {
    if (order.status === "已取消") continue;
    if (!includeSent && order.status !== "待彙總") continue;
    for (const item of order.items) {
      const key = `${item.vendorName}\u0000${item.unit}`;
      if (!map.has(key)) map.set(key, { vendorName: item.vendorName, unit: item.unit, qty: 0 });
      map.get(key).qty += Number(item.qty) || 0;
    }
  }
  return [...map.values()];
}

function vendorListText(month, aggregated) {
  const lines = [`【SSBfarm 畜牧器具訂購彙總】${month}`];
  for (const row of aggregated) lines.push(`${row.vendorName} × ${row.qty}${row.unit}`);
  return lines.join("\n");
}

function farmDetailsText(month, orders, includeSent) {
  const lines = [`【SSBfarm 各場訂購明細】${month}`];
  for (const order of orders) {
    if (order.status === "已取消") continue;
    if (!includeSent && order.status !== "待彙總") continue;
    lines.push("", `${order.farm}｜${order.orderer}｜訂單 ${order.orderNo}`);
    for (const item of order.items) lines.push(`- ${item.vendorName} × ${item.qty}${item.unit}`);
    if (order.note) lines.push(`備註：${order.note}`);
  }
  return lines.join("\n");
}

function validateCheckout(farm, orderer) {
  const missing = [];
  if (!String(farm || "").trim()) missing.push("場別");
  if (!String(orderer || "").trim()) missing.push("訂購人姓名");
  return missing;
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function formatDateTime(value) {
  if (!value) return "";
  const d = new Date(value);
  if (isNaN(d)) return String(value);
  return d.toLocaleString("zh-TW", { timeZone: "Asia/Taipei", hour12: false });
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    CATEGORIES, baseUnitOf, parseUnitOptions, parseMinimum, validateItem,
    convertedQty, defaultSelection, normalizePhotoUrl, aggregateOrders,
    vendorListText, farmDetailsText, validateCheckout,
  };
}

// ---------- 瀏覽器介面 ----------

if (typeof document !== "undefined") {
  const config = window.SSBFARM_CONFIG || {};
  const API_URL = String(config.API_URL || "").trim();
  const DEMO = !API_URL;
  const fallback = window.SSBFARM_FALLBACK || { products: [], farms: [] };

  const state = {
    products: [],
    farms: [],
    settings: { orderingMonth: currentMonth(), deadline: "", isOpen: true, announcement: "" },
    category: "全部",
    search: "",
    cart: loadJson("ssbfarm_cart", []), // [{code, qty, unit}]
    adminOrders: [],
    catalogFromFallback: false,
  };

  const $ = (id) => document.getElementById(id);

  function currentMonth() {
    const now = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Taipei" }));
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  }
  function loadJson(key, fallbackValue) {
    try { return JSON.parse(localStorage.getItem(key)) ?? fallbackValue; }
    catch { return fallbackValue; }
  }
  function saveJson(key, value) { localStorage.setItem(key, JSON.stringify(value)); }
  function productByCode(code) { return state.products.find((p) => p.code === code); }

  let toastTimer = null;
  function toast(message) {
    const el = $("toast");
    el.textContent = message;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 2600);
  }

  // ----- API（Apps Script：POST 用 text/plain 避免 CORS preflight） -----
  async function apiGet(action) {
    const res = await fetch(`${API_URL}?action=${encodeURIComponent(action)}`);
    return parseApiResponse(res);
  }
  async function apiPost(action, payload) {
    const res = await fetch(API_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ action, ...payload }),
    });
    return parseApiResponse(res);
  }
  async function parseApiResponse(res) {
    let data;
    try { data = await res.json(); }
    catch { throw new Error("伺服器回應異常，請稍後再試"); }
    if (!data.ok) throw new Error(data.error || "發生錯誤，請稍後再試");
    return data;
  }

  // ----- 載入商品 -----
  async function loadCatalog() {
    if (DEMO) {
      state.products = fallback.products;
      state.farms = fallback.farms;
      state.settings = { ...state.settings, ...loadJson("ssbfarm_demo_settings", {}) };
      state.catalogFromFallback = true;
    } else {
      try {
        const data = await apiGet("catalog");
        state.products = data.products || [];
        state.farms = data.farms || [];
        state.settings = { ...state.settings, ...(data.settings || {}) };
      } catch (err) {
        state.products = fallback.products;
        state.farms = fallback.farms;
        state.catalogFromFallback = true;
        toast(`商品清單連線失敗，先顯示備援清單：${err.message}`);
      }
    }
    renderBanner();
    renderCategories();
    renderProducts();
    renderFarmOptions();
    renderCart();
    $("adminMonth").value = state.settings.orderingMonth || currentMonth();
    fillSettingsForm();
  }

  function renderBanner() {
    const parts = [];
    if (DEMO) {
      parts.push(`<div class="demo"><strong>展示模式：</strong>目前還沒連接 Google Sheet，送出的訂單只存在這台裝置，<strong>不會</strong>寫進試算表。正式上線前請依 README 設定。</div>`);
    } else if (state.catalogFromFallback) {
      parts.push(`<div class="demo">商品清單暫時連不上，先顯示備援清單；送出訂單前請確認網路正常。</div>`);
    }
    if (!state.settings.isOpen) {
      parts.push(`<div class="closed">目前暫停接單${state.settings.deadline ? `（${escapeHtml(state.settings.deadline)}）` : ""}，可以先看商品，開放後再送出。</div>`);
    } else if (state.settings.deadline) {
      parts.push(`<div class="info">本月訂購（${escapeHtml(state.settings.orderingMonth)}）${escapeHtml(state.settings.deadline)}</div>`);
    }
    if (state.settings.announcement) {
      parts.push(`<div class="info">${escapeHtml(state.settings.announcement)}</div>`);
    }
    $("banner").innerHTML = parts.join("");
    $("banner").hidden = parts.length === 0;
  }

  function renderCategories() {
    const present = CATEGORIES.filter((c) => state.products.some((p) => p.category === c));
    const extra = [...new Set(state.products.map((p) => p.category).filter((c) => c && !CATEGORIES.includes(c)))];
    const all = ["全部", ...present, ...extra];
    $("categoryBar").innerHTML = all.map((c) =>
      `<button type="button" class="category-chip${c === state.category ? " active" : ""}" data-category="${escapeHtml(c)}">${escapeHtml(c)}</button>`
    ).join("");
  }

  function unitOptionsHtml(product, selectedUnit) {
    return parseUnitOptions(product).map((o) =>
      `<option value="${escapeHtml(o.unit)}"${o.unit === selectedUnit ? " selected" : ""}>${escapeHtml(o.unit)}${o.factor && !o.isBase ? `（${o.factor}${escapeHtml(baseUnitOf(product))}）` : ""}</option>`
    ).join("");
  }

  function renderProducts() {
    const keyword = state.search.trim().toLowerCase();
    const list = state.products.filter((p) => {
      if (state.category !== "全部" && p.category !== state.category) return false;
      if (!keyword) return true;
      return [p.shortName, p.vendorName, p.code, p.category].join(" ").toLowerCase().includes(keyword);
    });
    $("shopStatus").textContent = `共 ${list.length} 項商品（${state.settings.orderingMonth} 訂購）`;
    $("emptyShop").hidden = list.length > 0;
    $("productGrid").innerHTML = list.map((p) => {
      const sel = defaultSelection(p);
      const photo = normalizePhotoUrl(p.photoUrl);
      const photoHtml = photo
        ? `<img src="${escapeHtml(photo)}" alt="${escapeHtml(p.shortName)}" loading="lazy" onerror="this.outerHTML='<div class=&quot;photo-fallback&quot;>${escapeHtml((p.category || "其")[0])}</div>'">`
        : `<div class="photo-fallback">${escapeHtml((p.category || "其")[0])}</div>`;
      return `<article class="product-card" data-code="${escapeHtml(p.code)}">
        <div class="product-photo">${photoHtml}</div>
        <div class="product-name">${escapeHtml(p.shortName)}</div>
        <div class="vendor-name">${escapeHtml(p.vendorName)}</div>
        <div class="product-meta">
          <span class="tag">${escapeHtml(p.category || "其他")}</span>
          <span>單位：${escapeHtml(baseUnitOf(p))}</span>
          ${p.minimum ? `<span>最低：${escapeHtml(p.minimum)}</span>` : ""}
        </div>
        <div class="qty-row">
          <div class="qty-stepper">
            <button type="button" data-step="-1" aria-label="減少數量">−</button>
            <input class="qty-input" type="number" min="0" step="any" value="${sel.qty}" aria-label="數量">
            <button type="button" data-step="1" aria-label="增加數量">＋</button>
          </div>
          <select class="unit-select" aria-label="訂購單位">${unitOptionsHtml(p, sel.unit)}</select>
        </div>
        <button type="button" class="add-button">加入購物車</button>
      </article>`;
    }).join("");
  }

  // ----- 購物車 -----
  function cartCount() { return state.cart.reduce((sum, i) => sum + (Number(i.qty) || 0), 0); }

  function renderCartBadge() {
    const count = state.cart.length;
    $("cartCount").textContent = count;
    $("cartCount").hidden = count === 0;
    $("navCartCount").textContent = count;
    $("navCartCount").hidden = count === 0;
  }

  function renderFarmOptions() {
    const saved = loadJson("ssbfarm_checkout", {});
    $("farmSelect").innerHTML = `<option value="">請選擇場別</option>` +
      state.farms.map((f) => `<option value="${escapeHtml(f.name)}"${f.name === saved.farm ? " selected" : ""}>${escapeHtml(f.name)}</option>`).join("");
    if (saved.orderer) $("ordererInput").value = saved.orderer;
  }

  function renderCart() {
    renderCartBadge();
    const items = state.cart.filter((i) => productByCode(i.code));
    $("emptyCart").hidden = items.length > 0;
    $("checkoutForm").hidden = items.length === 0;
    $("cartItems").innerHTML = items.map((item, index) => {
      const p = productByCode(item.code);
      const converted = convertedQty(p, item.qty, item.unit);
      return `<div class="cart-item" data-index="${index}">
        <div class="cart-item-head">
          <strong>${escapeHtml(p.shortName)}</strong>
          <button type="button" class="remove-button">移除</button>
        </div>
        <div class="vendor-name">${escapeHtml(p.vendorName)}${converted != null && item.unit !== baseUnitOf(p) ? `（約 ${converted}${escapeHtml(baseUnitOf(p))}）` : ""}</div>
        <div class="qty-row">
          <div class="qty-stepper">
            <button type="button" data-step="-1" aria-label="減少數量">−</button>
            <input class="qty-input" type="number" min="0" step="any" value="${item.qty}" aria-label="數量">
            <button type="button" data-step="1" aria-label="增加數量">＋</button>
          </div>
          <select class="unit-select" aria-label="訂購單位">${unitOptionsHtml(p, item.unit)}</select>
        </div>
      </div>`;
    }).join("");
    $("submitOrderButton").disabled = !state.settings.isOpen;
    $("submitOrderButton").textContent = state.settings.isOpen ? "送出訂單" : "目前暫停接單";
  }

  function saveCart() { saveJson("ssbfarm_cart", state.cart); }

  function addToCart(code, qty, unit) {
    const product = productByCode(code);
    const error = validateItem(product, qty, unit);
    if (error) { toast(error); return; }
    const existing = state.cart.find((i) => i.code === code && i.unit === unit);
    if (existing) existing.qty = Number(existing.qty) + Number(qty);
    else state.cart.push({ code, qty: Number(qty), unit });
    saveCart();
    renderCart();
    toast(`已加入購物車：${product.shortName} × ${qty}${unit}`);
  }

  async function submitOrder(event) {
    event.preventDefault();
    const farm = $("farmSelect").value;
    const orderer = $("ordererInput").value.trim();
    const note = $("noteInput").value.trim();
    const errorEl = $("checkoutError");
    const showError = (msg) => { errorEl.textContent = msg; errorEl.hidden = false; };
    errorEl.hidden = true;

    const farmEl = $("farmSelect");
    const ordererEl = $("ordererInput");
    farmEl.classList.toggle("field-invalid", !farm);
    ordererEl.classList.toggle("field-invalid", !orderer);
    farmEl.setAttribute("aria-invalid", String(!farm));
    ordererEl.setAttribute("aria-invalid", String(!orderer));
    if (!state.settings.isOpen) return showError("目前暫停接單，開放後再送出。");
    const missing = validateCheckout(farm, orderer);
    if (missing.length) {
      showError(`無法下單：${missing.join("、")}為必填，請先填寫。`);
      (!farm ? farmEl : ordererEl).focus();
      return;
    }
    if (state.cart.length === 0) return showError("購物車是空的。");
    for (const item of state.cart) {
      const error = validateItem(productByCode(item.code), item.qty, item.unit);
      if (error) return showError(error);
    }
    saveJson("ssbfarm_checkout", { farm, orderer });

    const button = $("submitOrderButton");
    button.disabled = true;
    button.textContent = "送出中…";
    try {
      let order;
      if (DEMO) {
        order = {
          orderNo: `DEMO-${Math.random().toString(36).slice(2, 6).toUpperCase()}`,
          month: state.settings.orderingMonth,
          submittedAt: new Date().toISOString(),
          farm, orderer, note, status: "待彙總",
          items: state.cart.map((i) => {
            const p = productByCode(i.code);
            return { code: i.code, shortName: p.shortName, vendorName: p.vendorName, qty: i.qty, unit: i.unit, convertedQty: convertedQty(p, i.qty, i.unit) };
          }),
        };
        const demoOrders = loadJson("ssbfarm_demo_orders", []);
        demoOrders.unshift(order);
        saveJson("ssbfarm_demo_orders", demoOrders);
      } else {
        const data = await apiPost("submitOrder", {
          farm, orderer, note,
          items: state.cart.map((i) => ({ code: i.code, qty: Number(i.qty), unit: i.unit })),
        });
        order = data.order;
        const tokens = loadJson("ssbfarm_order_tokens", []);
        tokens.unshift({ orderNo: order.orderNo, token: data.token });
        saveJson("ssbfarm_order_tokens", tokens.slice(0, 100));
      }
      state.cart = [];
      saveCart();
      renderCart();
      $("orderSuccess").hidden = false;
      $("orderSuccess").innerHTML = `
        <h3>訂單送出成功</h3>
        <p>訂單編號：<strong>${escapeHtml(order.orderNo)}</strong>（${escapeHtml(order.farm)}｜${escapeHtml(order.orderer)}）</p>
        ${DEMO ? `<p class="error">提醒：這是展示模式，訂單只存在這台裝置，<strong>沒有</strong>寫進 Google Sheet。</p>` : `<p>訂單已寫入管理試算表，可在「我的訂單」查看或取消。</p>`}
        <button type="button" class="primary-button" id="successMyOrdersButton">查看我的訂單</button>`;
      $("successMyOrdersButton").addEventListener("click", () => switchView("myorders"));
    } catch (err) {
      showError(`送出失敗：${err.message}。購物車內容還在，請確認網路後再送一次。`);
    } finally {
      button.disabled = !state.settings.isOpen;
      button.textContent = state.settings.isOpen ? "送出訂單" : "目前暫停接單";
    }
  }

  // ----- 我的訂單 -----
  function orderCardHtml(order, { cancellable }) {
    const badgeClass = order.status === "已傳廠商" ? "sent" : order.status === "已取消" ? "cancelled" : "";
    return `<div class="order-card" data-order-no="${escapeHtml(order.orderNo)}">
      <div class="order-head">
        <strong>${escapeHtml(order.farm)}｜${escapeHtml(order.orderer)}</strong>
        <span class="status-badge ${badgeClass}">${escapeHtml(order.status)}</span>
      </div>
      <div class="order-meta">訂單 ${escapeHtml(order.orderNo)}｜${escapeHtml(order.month || "")}｜${escapeHtml(formatDateTime(order.submittedAt))}</div>
      <ul class="order-items">
        ${order.items.map((i) => `<li>${escapeHtml(i.vendorName)} × ${i.qty}${escapeHtml(i.unit)}</li>`).join("")}
      </ul>
      ${order.note ? `<div class="order-meta">備註：${escapeHtml(order.note)}</div>` : ""}
      ${cancellable && order.status === "待彙總" ? `<button type="button" class="secondary-button cancel-order-button">取消這筆訂單</button>` : ""}
    </div>`;
  }

  async function loadMyOrders() {
    const listEl = $("myOrdersList");
    listEl.innerHTML = `<p class="hint">載入中…</p>`;
    try {
      let orders;
      if (DEMO) {
        orders = loadJson("ssbfarm_demo_orders", []);
      } else {
        const tokens = loadJson("ssbfarm_order_tokens", []);
        if (tokens.length === 0) {
          listEl.innerHTML = `<p class="empty">這台裝置還沒有送出過訂單。送出訂單後，記得按「送出訂單」才算完成喔。</p>`;
          return;
        }
        const data = await apiPost("myOrders", { tokens: tokens.map((t) => t.token) });
        orders = data.orders || [];
      }
      listEl.innerHTML = orders.length
        ? orders.map((o) => orderCardHtml(o, { cancellable: true })).join("")
        : `<p class="empty">找不到訂單。換手機或清除瀏覽器資料後，舊訂單不會顯示在這裡，請聯絡管理者查詢。</p>`;
    } catch (err) {
      listEl.innerHTML = `<p class="error">載入失敗：${escapeHtml(err.message)}</p>`;
    }
  }

  async function cancelOrder(orderNo) {
    if (!confirm(`確定要取消訂單 ${orderNo} 嗎？`)) return;
    try {
      if (DEMO) {
        const orders = loadJson("ssbfarm_demo_orders", []);
        const target = orders.find((o) => o.orderNo === orderNo);
        if (target) target.status = "已取消";
        saveJson("ssbfarm_demo_orders", orders);
      } else {
        const entry = loadJson("ssbfarm_order_tokens", []).find((t) => t.orderNo === orderNo);
        if (!entry) throw new Error("找不到這筆訂單的存取碼");
        await apiPost("cancelOrder", { orderNo, token: entry.token });
      }
      toast("訂單已取消");
      loadMyOrders();
    } catch (err) {
      toast(`取消失敗：${err.message}`);
    }
  }

  // ----- 管理 -----
  function adminToken() { return sessionStorage.getItem("ssbfarm_admin_token") || ""; }

  function fillSettingsForm() {
    $("settingMonth").value = state.settings.orderingMonth || currentMonth();
    $("settingDeadline").value = state.settings.deadline || "";
    $("settingAnnouncement").value = state.settings.announcement || "";
    $("settingOpen").checked = !!state.settings.isOpen;
  }

  async function adminLogin(event) {
    event.preventDefault();
    const errorEl = $("adminLoginError");
    errorEl.hidden = true;
    try {
      if (!DEMO) {
        const data = await apiPost("adminLogin", { password: $("adminPassword").value });
        sessionStorage.setItem("ssbfarm_admin_token", data.token);
      }
      $("adminLoginForm").hidden = true;
      $("adminPanel").hidden = false;
      fillSettingsForm();
      await loadAdminOrders();
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
    }
  }

  async function loadAdminOrders() {
    const month = $("adminMonth").value || state.settings.orderingMonth;
    try {
      if (DEMO) {
        state.adminOrders = loadJson("ssbfarm_demo_orders", []).filter((o) => o.month === month);
      } else {
        const data = await apiPost("adminOrders", { token: adminToken(), month });
        state.adminOrders = data.orders || [];
      }
      renderAdmin();
    } catch (err) {
      if (/登入|過期|權限/.test(err.message)) {
        sessionStorage.removeItem("ssbfarm_admin_token");
        $("adminPanel").hidden = true;
        $("adminLoginForm").hidden = false;
      }
      toast(`載入訂單失敗：${err.message}`);
    }
  }

  function renderAdmin() {
    const includeSent = $("includeSentCheckbox").checked;
    const month = $("adminMonth").value || state.settings.orderingMonth;
    const aggregated = aggregateOrders(state.adminOrders, includeSent);
    const pendingCount = state.adminOrders.filter((o) => o.status === "待彙總").length;
    $("adminSummary").innerHTML = `
      <p class="hint">${escapeHtml(month)} 共 ${state.adminOrders.length} 筆訂單，其中待彙總 ${pendingCount} 筆。
      下表為${includeSent ? "待彙總＋已傳廠商" : "待彙總"}彙總（依廠商正式名稱＋單位）。</p>
      ${aggregated.length ? `<table class="summary-table"><thead><tr><th>廠商正式名稱</th><th class="qty">數量</th></tr></thead>
        <tbody>${aggregated.map((r) => `<tr><td>${escapeHtml(r.vendorName)}</td><td class="qty">${r.qty}${escapeHtml(r.unit)}</td></tr>`).join("")}</tbody></table>`
        : `<p class="empty">目前沒有可彙總的訂單。</p>`}`;
    $("adminOrdersList").innerHTML = state.adminOrders.length
      ? state.adminOrders.map((order) => `
        <div class="order-card" data-order-no="${escapeHtml(order.orderNo)}">
          <div class="order-head">
            <strong>${escapeHtml(order.farm)}｜${escapeHtml(order.orderer)}</strong>
            <span class="status-badge ${order.status === "已傳廠商" ? "sent" : order.status === "已取消" ? "cancelled" : ""}">${escapeHtml(order.status)}</span>
          </div>
          <div class="order-meta">訂單 ${escapeHtml(order.orderNo)}｜${escapeHtml(formatDateTime(order.submittedAt))}</div>
          <ul class="order-items">${order.items.map((i) => `<li>${escapeHtml(i.vendorName)} × ${i.qty}${escapeHtml(i.unit)}</li>`).join("")}</ul>
          ${order.note ? `<div class="order-meta">備註：${escapeHtml(order.note)}</div>` : ""}
          <label>訂單狀態
            <select class="status-select">
              ${["待彙總", "已傳廠商", "已取消"].map((s) => `<option value="${s}"${s === order.status ? " selected" : ""}>${s}</option>`).join("")}
            </select>
          </label>
        </div>`).join("")
      : `<p class="empty">這個月份還沒有訂單。</p>`;
  }

  async function copyText(text, successMessage) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const textarea = document.createElement("textarea");
      textarea.value = text;
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand("copy");
      textarea.remove();
    }
    toast(successMessage);
  }

  function adminMessage(message) {
    const el = $("adminMessage");
    el.textContent = message;
    el.hidden = false;
  }

  async function saveSettings() {
    const settings = {
      orderingMonth: $("settingMonth").value || currentMonth(),
      deadline: $("settingDeadline").value.trim(),
      announcement: $("settingAnnouncement").value.trim(),
      isOpen: $("settingOpen").checked,
    };
    try {
      if (DEMO) {
        saveJson("ssbfarm_demo_settings", settings);
      } else {
        await apiPost("updateSettings", { token: adminToken(), settings });
      }
      state.settings = { ...state.settings, ...settings };
      $("adminMonth").value = settings.orderingMonth;
      renderBanner();
      renderProducts();
      renderCart();
      $("settingsSaved").hidden = false;
      setTimeout(() => { $("settingsSaved").hidden = true; }, 2500);
    } catch (err) {
      toast(`儲存設定失敗：${err.message}`);
    }
  }

  async function setOrderStatus(orderNo, status) {
    const month = $("adminMonth").value || state.settings.orderingMonth;
    if (DEMO) {
      const orders = loadJson("ssbfarm_demo_orders", []);
      const target = orders.find((o) => o.orderNo === orderNo);
      if (target) target.status = status;
      saveJson("ssbfarm_demo_orders", orders);
    } else {
      await apiPost("setOrderStatus", { token: adminToken(), orderNo, status });
    }
    await loadAdminOrders();
    adminMessage(`訂單 ${orderNo} 已改為「${status}」（${month}）`);
  }

  async function markAllSent() {
    const month = $("adminMonth").value || state.settings.orderingMonth;
    const pending = state.adminOrders.filter((o) => o.status === "待彙總").length;
    if (pending === 0) { adminMessage("目前沒有待彙總的訂單。"); return; }
    if (!confirm(`確定把 ${month} 的 ${pending} 筆待彙總訂單全部標記為「已傳廠商」嗎？請先確認清單已經傳給廠商。`)) return;
    try {
      if (DEMO) {
        const orders = loadJson("ssbfarm_demo_orders", []);
        orders.forEach((o) => { if (o.month === month && o.status === "待彙總") o.status = "已傳廠商"; });
        saveJson("ssbfarm_demo_orders", orders);
      } else {
        await apiPost("markAllSent", { token: adminToken(), month });
      }
      await loadAdminOrders();
      adminMessage(`已將 ${pending} 筆訂單標記為已傳廠商。`);
    } catch (err) {
      toast(`標記失敗：${err.message}`);
    }
  }

  function downloadCsv() {
    const month = $("adminMonth").value || state.settings.orderingMonth;
    const header = ["訂單編號", "訂購月份", "送出時間", "場別", "訂購人", "商品編號", "貨品名稱(簡)", "貨品名稱(廠商正式名稱)", "數量", "選擇單位", "換算基本單位數量", "訂單狀態", "備註"];
    const cell = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const rows = [header.map(cell).join(",")];
    for (const order of state.adminOrders) {
      for (const item of order.items) {
        rows.push([order.orderNo, order.month, formatDateTime(order.submittedAt), order.farm, order.orderer,
          item.code, item.shortName, item.vendorName, item.qty, item.unit,
          item.convertedQty ?? "", order.status, order.note || ""].map(cell).join(","));
      }
    }
    const blob = new Blob(["\uFEFF" + rows.join("\r\n")], { type: "text/csv;charset=utf-8" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = `ssbfarm-orders-${month}.csv`;
    link.click();
    URL.revokeObjectURL(link.href);
  }

  // ----- 畫面切換與事件 -----
  function switchView(view) {
    for (const name of ["shop", "cart", "myorders", "admin"]) {
      $(`view-${name}`).hidden = name !== view;
    }
    document.querySelectorAll(".bottom-nav button").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.view === view);
    });
    if (view === "myorders") loadMyOrders();
    if (view === "cart") renderCart();
    window.scrollTo({ top: 0 });
  }

  function stepperHandler(container, onChange) {
    container.addEventListener("click", (event) => {
      const stepButton = event.target.closest("[data-step]");
      if (stepButton) {
        const input = stepButton.closest(".qty-row").querySelector(".qty-input");
        const next = Math.max(0, (Number(input.value) || 0) + Number(stepButton.dataset.step));
        input.value = next;
        if (onChange) onChange(stepButton, input);
      }
    });
  }

  function init() {
    document.querySelectorAll(".bottom-nav button").forEach((btn) => {
      btn.addEventListener("click", () => switchView(btn.dataset.view));
    });
    $("cartButton").addEventListener("click", () => switchView("cart"));
    $("searchInput").addEventListener("input", (e) => { state.search = e.target.value; renderProducts(); });
    $("categoryBar").addEventListener("click", (e) => {
      const chip = e.target.closest("[data-category]");
      if (!chip) return;
      state.category = chip.dataset.category;
      renderCategories();
      renderProducts();
    });

    stepperHandler($("productGrid"));
    $("productGrid").addEventListener("click", (e) => {
      const addButton = e.target.closest(".add-button");
      if (!addButton) return;
      const card = addButton.closest(".product-card");
      addToCart(card.dataset.code, Number(card.querySelector(".qty-input").value), card.querySelector(".unit-select").value);
    });

    stepperHandler($("cartItems"), (button) => {
      const index = Number(button.closest(".cart-item").dataset.index);
      state.cart[index].qty = Number(button.closest(".qty-row").querySelector(".qty-input").value);
      saveCart();
      renderCart();
    });
    $("cartItems").addEventListener("change", (e) => {
      const itemEl = e.target.closest(".cart-item");
      if (!itemEl) return;
      const index = Number(itemEl.dataset.index);
      if (e.target.classList.contains("qty-input")) state.cart[index].qty = Number(e.target.value);
      if (e.target.classList.contains("unit-select")) state.cart[index].unit = e.target.value;
      saveCart();
      renderCart();
    });
    $("cartItems").addEventListener("click", (e) => {
      if (!e.target.closest(".remove-button")) return;
      const index = Number(e.target.closest(".cart-item").dataset.index);
      state.cart.splice(index, 1);
      saveCart();
      renderCart();
    });

    $("checkoutForm").addEventListener("submit", submitOrder);
    $("farmSelect").addEventListener("change", (e) => {
      e.target.classList.toggle("field-invalid", !e.target.value);
      if (e.target.value) $("checkoutError").hidden = true;
    });
    $("ordererInput").addEventListener("input", (e) => {
      e.target.classList.toggle("field-invalid", !e.target.value.trim());
      if (e.target.value.trim()) $("checkoutError").hidden = true;
    });
    $("refreshMyOrders").addEventListener("click", loadMyOrders);
    $("myOrdersList").addEventListener("click", (e) => {
      if (!e.target.closest(".cancel-order-button")) return;
      cancelOrder(e.target.closest(".order-card").dataset.orderNo);
    });

    if (DEMO) {
      $("adminPassword").placeholder = "展示模式免密碼，直接按登入";
      $("adminPassword").disabled = true;
    }
    $("adminLoginForm").addEventListener("submit", adminLogin);
    $("saveSettingsButton").addEventListener("click", saveSettings);
    $("loadAdminOrdersButton").addEventListener("click", loadAdminOrders);
    $("adminMonth").addEventListener("change", loadAdminOrders);
    $("includeSentCheckbox").addEventListener("change", renderAdmin);
    $("copyVendorButton").addEventListener("click", () => {
      const month = $("adminMonth").value || state.settings.orderingMonth;
      const aggregated = aggregateOrders(state.adminOrders, $("includeSentCheckbox").checked);
      if (!aggregated.length) { adminMessage("目前沒有可複製的待彙總訂單。"); return; }
      copyText(vendorListText(month, aggregated), "廠商清單已複製，貼到 LINE 傳給廠商即可");
    });
    $("copyFarmButton").addEventListener("click", () => {
      const month = $("adminMonth").value || state.settings.orderingMonth;
      copyText(farmDetailsText(month, state.adminOrders, $("includeSentCheckbox").checked), "各場明細已複製");
    });
    $("downloadCsvButton").addEventListener("click", downloadCsv);
    $("markAllSentButton").addEventListener("click", markAllSent);
    $("adminOrdersList").addEventListener("change", async (e) => {
      if (!e.target.classList.contains("status-select")) return;
      try {
        await setOrderStatus(e.target.closest(".order-card").dataset.orderNo, e.target.value);
      } catch (err) {
        toast(`改狀態失敗：${err.message}`);
        loadAdminOrders();
      }
    });
    $("adminLogoutButton").addEventListener("click", () => {
      sessionStorage.removeItem("ssbfarm_admin_token");
      $("adminPanel").hidden = true;
      $("adminLoginForm").hidden = false;
      $("adminPassword").value = "";
    });

    if (!DEMO && adminToken()) {
      $("adminLoginForm").hidden = true;
      $("adminPanel").hidden = false;
    }
    loadCatalog().then(() => {
      if (!DEMO && adminToken()) loadAdminOrders();
    });
  }

  document.addEventListener("DOMContentLoaded", init);
}
