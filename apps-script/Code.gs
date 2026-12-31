/**
 * SSBfarm 畜牧器具訂購 — Google Apps Script 後端
 *
 * 部署方式（詳見 repo 的 README.md）：
 * 1. 開啟 Google Sheet「畜牧器具訂購管理」→ 擴充功能 → Apps Script
 * 2. 把這支檔案的內容全部貼上（取代原本的 Code.gs）
 * 3. 左側「專案設定」→「指令碼屬性」新增：
 *      ADMIN_PASSWORD = 你自己設定的管理者密碼（不要寫在程式碼裡）
 *      TOKEN_SECRET   = 一串很長的隨機文字（管理者登入 token 簽章用）
 * 4. 回到編輯器，執行一次 setup() 並完成授權
 * 5. 部署 → 新增部署作業 → 網頁應用程式
 *      執行身分：我（擁有者）／誰可以存取：任何人
 * 6. 複製產生的 /exec 網址，貼到網站 config.js 的 API_URL
 */

// 正式試算表 ID。先用測試副本練習時，改成測試副本的 ID，測完再改回來。
var SPREADSHEET_ID = '1bega0VarFUqSCcSc6TV2zW8FM8g7EUOrY_6_nQp_AVo';

var SHEET_PRODUCTS = '商品清單';
var SHEET_ORDERS = '訂單明細';
var SHEET_FARMS = '場別';
var SHEET_SETTINGS = '設定';

var STATUS_PENDING = '待彙總';
var STATUS_SENT = '已傳廠商';
var STATUS_CANCELLED = '已取消';
var TOKEN_HEADER = '訂單存取碼'; // 訂單明細第 N 欄，由 setup() 自動加上

// ---------- 入口 ----------

function doGet(e) {
  try {
    var action = (e && e.parameter && e.parameter.action) || '';
    if (action === 'catalog') return jsonOutput_(getCatalog_());
    if (action === 'feedMeds') return jsonOutput_(feedMeds_());
    if (action === 'feedOptions') return jsonOutput_(feedOptions_());
    if (action === 'ping') return jsonOutput_({ ok: true, message: 'SSBfarm API 正常' });
    return jsonOutput_({ ok: false, error: '未知的 action：' + action });
  } catch (err) {
    return jsonOutput_({ ok: false, error: String(err && err.message || err) });
  }
}

function doPost(e) {
  try {
    var body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    if (Array.isArray(body.events)) return jsonOutput_(lineWebhook_(body));
    var action = body.action || '';
    switch (action) {
      case 'submitOrder': return jsonOutput_(submitOrder_(body));
      case 'myOrders': return jsonOutput_(myOrders_(body));
      case 'cancelOrder': return jsonOutput_(cancelOrder_(body));
      case 'adminLogin': return jsonOutput_(adminLogin_(body));
      case 'adminOrders': requireAdmin_(body.token); return jsonOutput_(adminOrders_(body));
      case 'setOrderStatus': requireAdmin_(body.token); return jsonOutput_(setOrderStatus_(body));
      case 'markAllSent': requireAdmin_(body.token); return jsonOutput_(markAllSent_(body));
      case 'updateSettings': requireAdmin_(body.token); return jsonOutput_(updateSettings_(body));
      case 'saveFeedOrder': return jsonOutput_(saveFeedOrder_(body));
      case 'feedMeds': return jsonOutput_(feedMeds_());
      case 'feedOptions': return jsonOutput_(feedOptions_());
      case 'feedRecords': requireAdmin_(body.token); return jsonOutput_(feedRecords_(body));
      case 'feedSummary': requireAdmin_(body.token); return jsonOutput_(feedSummary_(body));
      case 'updateFeedRecord': requireAdmin_(body.token); return jsonOutput_(updateFeedRecord_(body));
      case 'getWorkOrder': return jsonOutput_(getWorkOrder_(body));
      case 'signWorkOrder': return jsonOutput_(signWorkOrder_(body));
      case 'lineStatus': requireAdmin_(body.token); return jsonOutput_(lineStatus_());
      default: return jsonOutput_({ ok: false, error: '未知的 action：' + action });
    }
  } catch (err) {
    return jsonOutput_({ ok: false, error: String(err && err.message || err) });
  }
}

function jsonOutput_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * 第一次部署時執行一次（可重複執行，不會刪資料）：
 * - 建立「設定」分頁並填入預設訂購設定
 * - 在「訂單明細」加上「訂單存取碼」欄（N 欄）
 */
function setup() {
  var ss = SpreadsheetApp.openById(SPREADSHEET_ID);
  [SHEET_PRODUCTS, SHEET_ORDERS, SHEET_FARMS].forEach(function (name) {
    if (!ss.getSheetByName(name)) throw new Error('找不到分頁「' + name + '」，請確認 SPREADSHEET_ID 是否正確');
  });

  var settingsSheet = ss.getSheetByName(SHEET_SETTINGS);
  if (!settingsSheet) {
    settingsSheet = ss.insertSheet(SHEET_SETTINGS);
    settingsSheet.getRange(1, 1, 1, 2).setValues([['設定項目', '設定值']]);
  }
  var defaults = {
    orderingMonth: Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy-MM'),
    deadline: '',
    isOpen: 'TRUE',
    announcement: ''
  };
  var existing = readSettings_();
  Object.keys(defaults).forEach(function (key) {
    if (existing[key] === undefined) {
      settingsSheet.appendRow([key, defaults[key]]);
    }
  });

  ensureTokenColumn_();

  var props = PropertiesService.getScriptProperties();
  if (!props.getProperty('TOKEN_SECRET')) {
    props.setProperty('TOKEN_SECRET', Utilities.getUuid() + Utilities.getUuid());
  }
  return 'setup 完成：設定分頁與訂單存取碼欄位已就緒。';
}

// ---------- 商品 / 場別 / 設定 ----------

function getCatalog_() {
  return {
    ok: true,
    products: readProducts_().filter(function (p) { return p.active; }),
    farms: readFarms_().filter(function (f) { return f.active; }),
    settings: publicSettings_()
  };
}

function readProducts_() {
  return readTable_(SHEET_PRODUCTS).map(function (row) {
    var status = String(row['上架狀態'] || '').trim();
    return {
      code: String(row['商品編號'] || '').trim(),
      shortName: String(row['貨品名稱(簡)'] || '').trim(),
      vendorName: String(row['貨品名稱(廠商正式名稱)'] || '').trim(),
      unit: String(row['單位(基)'] || '').trim(),
      minimum: String(row['最低購買量'] || '').trim(),
      category: String(row['分類'] || '').trim() || '其他',
      note: String(row['備註'] || '').trim(),
      photoUrl: String(row['照片連結'] || '').trim(),
      active: ['下架', '停用', '否', 'FALSE', 'false'].indexOf(status) === -1
    };
  }).filter(function (p) { return p.code && p.shortName; });
}

function readFarms_() {
  return readTable_(SHEET_FARMS).map(function (row, i) {
    var status = String(row['狀態'] || row['上架狀態'] || row['啟用狀態'] || '').trim();
    return {
      code: String(row['場別編號'] || row['編號'] || ('F' + ('0' + (i + 1)).slice(-2))).trim(),
      name: String(row['場別名稱'] || row['場別'] || row['名稱'] || '').trim(),
      active: ['停用', '下架', '否', 'FALSE', 'false'].indexOf(status) === -1
    };
  }).filter(function (f) { return f.name; });
}

function readSettings_() {
  var sheet = SpreadsheetApp.openById(SPREADSHEET_ID).getSheetByName(SHEET_SETTINGS);
  var result = {};
  if (!sheet || sheet.getLastRow() < 2) return result;
  var values = sheet.getRange(2, 1, sheet.getLastRow() - 1, 2).getValues();
  values.forEach(function (row) {
    var key = String(row[0] || '').trim();
    if (key) result[key] = row[1];
  });
  return result;
}

function publicSettings_() {
  var raw = readSettings_();
  return {
    orderingMonth: normalizeMonth_(raw.orderingMonth) || Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy-MM'),
    deadline: String(raw.deadline || ''),
    isOpen: String(raw.isOpen).toUpperCase() !== 'FALSE',
    announcement: String(raw.announcement || '')
  };
}

function updateSettings_(body) {
  var input = body.settings || {};
  var month = String(input.orderingMonth || '').trim();
  if (!/^\d{4}-\d{2}$/.test(month)) throw new Error('訂購月份格式錯誤（應為 YYYY-MM）');
  var values = {
    orderingMonth: month,
    deadline: cleanText_(input.deadline, 100),
    isOpen: input.isOpen ? 'TRUE' : 'FALSE',
    announcement: cleanText_(input.announcement, 200)
  };
  var sheet = SpreadsheetApp.openById(SPREADSHEET_ID).getSheetByName(SHEET_SETTINGS);
  if (!sheet) { setup(); sheet = SpreadsheetApp.openById(SPREADSHEET_ID).getSheetByName(SHEET_SETTINGS); }
  var lastRow = Math.max(sheet.getLastRow(), 1);
  var keys = sheet.getRange(1, 1, lastRow, 1).getValues().map(function (r) { return String(r[0]).trim(); });
  Object.keys(values).forEach(function (key) {
    var idx = keys.indexOf(key);
    if (idx === -1) sheet.appendRow([key, values[key]]);
    else sheet.getRange(idx + 1, 2).setValue(values[key]);
  });
  return { ok: true, settings: publicSettings_() };
}

// ---------- 訂單 ----------

function submitOrder_(body) {
  return withLock_(function () {
    var settings = publicSettings_();
    if (!settings.isOpen) throw new Error('目前暫停接單');

    var farm = cleanText_(body.farm, 50);
    var orderer = cleanText_(body.orderer, 30);
    var note = cleanText_(body.note, 200);
    if (!farm) throw new Error('請選擇場別');
    if (!orderer) throw new Error('請填訂購人姓名');
    if (readFarms_().filter(function (f) { return f.active; })
        .every(function (f) { return f.name !== farm; })) {
      throw new Error('場別不在清單中：' + farm);
    }

    var items = body.items;
    if (!Array.isArray(items) || items.length === 0) throw new Error('購物車是空的');
    if (items.length > 100) throw new Error('單筆訂單品項太多，請分批送出');

    var productMap = {};
    readProducts_().forEach(function (p) { productMap[p.code] = p; });

    var validated = items.map(function (item) {
      var product = productMap[String(item.code || '').trim()];
      if (!product || !product.active) throw new Error('商品不存在或已下架：' + item.code);
      var qty = Number(item.qty);
      var unit = String(item.unit || '').trim();
      if (!isFinite(qty) || qty <= 0 || qty > 99999) throw new Error('「' + product.shortName + '」數量不正確');
      var allowed = parseUnitOptions_(product).map(function (o) { return o.unit; });
      if (allowed.indexOf(unit) === -1) throw new Error('「' + product.shortName + '」不能用「' + unit + '」訂購');
      var error = validateItem_(product, qty, unit);
      if (error) throw new Error(error);
      return { product: product, qty: qty, unit: unit, converted: convertedQty_(product, qty, unit) };
    });

    ensureTokenColumn_();
    var sheet = SpreadsheetApp.openById(SPREADSHEET_ID).getSheetByName(SHEET_ORDERS);
    var orderNo = generateOrderNo_(sheet);
    var token = Utilities.getUuid() + '-' + Utilities.getUuid();
    var now = new Date();
    var month = settings.orderingMonth;

    var rows = validated.map(function (v) {
      return [
        orderNo, month, now, farm, orderer,
        v.product.code, v.product.shortName, v.product.vendorName,
        v.qty, v.unit, v.converted === null ? '' : v.converted,
        STATUS_PENDING, note, token
      ];
    });
    sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, rows[0].length).setValues(rows);

    return {
      ok: true,
      token: token,
      order: {
        orderNo: orderNo, month: month, submittedAt: now.toISOString(),
        farm: farm, orderer: orderer, note: note, status: STATUS_PENDING,
        items: validated.map(function (v) {
          return {
            code: v.product.code, shortName: v.product.shortName, vendorName: v.product.vendorName,
            qty: v.qty, unit: v.unit, convertedQty: v.converted
          };
        })
      }
    };
  });
}

function myOrders_(body) {
  var tokens = Array.isArray(body.tokens) ? body.tokens.slice(0, 100).map(String) : [];
  if (tokens.length === 0) return { ok: true, orders: [] };
  var orders = groupOrders_(readOrderRows_().filter(function (row) {
    return tokens.indexOf(row.token) !== -1;
  }));
  return { ok: true, orders: orders };
}

function cancelOrder_(body) {
  return withLock_(function () {
    var orderNo = String(body.orderNo || '').trim();
    var token = String(body.token || '').trim();
    var sheet = SpreadsheetApp.openById(SPREADSHEET_ID).getSheetByName(SHEET_ORDERS);
    var values = sheet.getDataRange().getValues();
    var matched = [];
    for (var i = 1; i < values.length; i++) {
      if (String(values[i][0]) === orderNo && String(values[i][13] || '') === token) matched.push(i + 1);
    }
    if (matched.length === 0) throw new Error('找不到這筆訂單，或存取碼不正確');
    var status = String(values[matched[0] - 1][11] || '');
    if (status !== STATUS_PENDING) throw new Error('這筆訂單目前是「' + status + '」，不能取消，請聯絡管理者');
    matched.forEach(function (rowNum) { sheet.getRange(rowNum, 12).setValue(STATUS_CANCELLED); });
    return { ok: true };
  });
}

function adminOrders_(body) {
  var month = String(body.month || '').trim();
  var rows = readOrderRows_().filter(function (row) { return !month || row.month === month; });
  return { ok: true, orders: groupOrders_(rows) };
}

function setOrderStatus_(body) {
  return withLock_(function () {
    var orderNo = String(body.orderNo || '').trim();
    var status = String(body.status || '').trim();
    if ([STATUS_PENDING, STATUS_SENT, STATUS_CANCELLED].indexOf(status) === -1) {
      throw new Error('訂單狀態不正確：' + status);
    }
    var sheet = SpreadsheetApp.openById(SPREADSHEET_ID).getSheetByName(SHEET_ORDERS);
    var values = sheet.getDataRange().getValues();
    var count = 0;
    for (var i = 1; i < values.length; i++) {
      if (String(values[i][0]) === orderNo) {
        sheet.getRange(i + 1, 12).setValue(status);
        count++;
      }
    }
    if (count === 0) throw new Error('找不到訂單：' + orderNo);
    return { ok: true, updatedRows: count };
  });
}

function markAllSent_(body) {
  return withLock_(function () {
    var month = String(body.month || '').trim();
    if (!/^\d{4}-\d{2}$/.test(month)) throw new Error('月份格式錯誤（應為 YYYY-MM）');
    var sheet = SpreadsheetApp.openById(SPREADSHEET_ID).getSheetByName(SHEET_ORDERS);
    var values = sheet.getDataRange().getValues();
    var orderNos = {};
    for (var i = 1; i < values.length; i++) {
      if (normalizeMonth_(values[i][1]) === month && String(values[i][11]) === STATUS_PENDING) {
        sheet.getRange(i + 1, 12).setValue(STATUS_SENT);
        orderNos[String(values[i][0])] = true;
      }
    }
    return { ok: true, updatedOrders: Object.keys(orderNos).length };
  });
}

function normalizeMonth_(value) {
  if (value instanceof Date) return Utilities.formatDate(value, 'Asia/Taipei', 'yyyy-MM');
  var text = String(value || '').trim();
  var m = text.match(/(\d{4})[-\/](\d{1,2})/) || text.match(/(\d{4})年(\d{1,2})月/);
  if (m) return m[1] + '-' + ('0' + m[2]).slice(-2);
  var d = new Date(text);
  return text && !isNaN(d.getTime()) ? Utilities.formatDate(d, 'Asia/Taipei', 'yyyy-MM') : text;
}

function readOrderRows_() {
  var sheet = SpreadsheetApp.openById(SPREADSHEET_ID).getSheetByName(SHEET_ORDERS);
  var values = sheet.getDataRange().getValues();
  var rows = [];
  for (var i = 1; i < values.length; i++) {
    var v = values[i];
    if (!String(v[0] || '').trim()) continue;
    rows.push({
      orderNo: String(v[0]).trim(),
      month: normalizeMonth_(v[1]),
      submittedAt: v[2] instanceof Date ? v[2].toISOString() : String(v[2] || ''),
      farm: String(v[3] || '').trim(),
      orderer: String(v[4] || '').trim(),
      code: String(v[5] || '').trim(),
      shortName: String(v[6] || '').trim(),
      vendorName: String(v[7] || '').trim(),
      qty: Number(v[8]) || 0,
      unit: String(v[9] || '').trim(),
      convertedQty: v[10] === '' || v[10] === null ? null : Number(v[10]),
      status: String(v[11] || '').trim() || STATUS_PENDING,
      note: String(v[12] || '').trim(),
      token: String(v[13] || '').trim()
    });
  }
  return rows;
}

function groupOrders_(rows) {
  var map = {};
  var order = [];
  rows.forEach(function (row) {
    if (!map[row.orderNo]) {
      map[row.orderNo] = {
        orderNo: row.orderNo, month: row.month, submittedAt: row.submittedAt,
        farm: row.farm, orderer: row.orderer, note: row.note, status: row.status, items: []
      };
      order.push(map[row.orderNo]);
    }
    if (!map[row.orderNo].note && row.note) map[row.orderNo].note = row.note;
    map[row.orderNo].items.push({
      code: row.code, shortName: row.shortName, vendorName: row.vendorName,
      qty: row.qty, unit: row.unit, convertedQty: row.convertedQty
    });
  });
  return order.reverse(); // 新的在前
}

function generateOrderNo_(sheet) {
  var prefix = Utilities.formatDate(new Date(), 'Asia/Taipei', 'MMdd') + '-';
  var chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  var existing = {};
  var values = sheet.getDataRange().getValues();
  for (var i = 1; i < values.length; i++) existing[String(values[i][0])] = true;
  for (var attempt = 0; attempt < 50; attempt++) {
    var suffix = '';
    for (var j = 0; j < 4; j++) suffix += chars.charAt(Math.floor(Math.random() * chars.length));
    if (!existing[prefix + suffix]) return prefix + suffix;
  }
  return prefix + Utilities.getUuid().slice(0, 6).toUpperCase();
}

function ensureTokenColumn_() {
  var sheet = SpreadsheetApp.openById(SPREADSHEET_ID).getSheetByName(SHEET_ORDERS);
  var header = sheet.getRange(1, 14).getValue();
  if (String(header || '').trim() !== TOKEN_HEADER) {
    sheet.getRange(1, 14).setValue(TOKEN_HEADER);
  }
}

// ---------- 管理者登入 ----------

function scriptProperty_(key) {
  var value = PropertiesService.getScriptProperties().getProperty(key);
  if (!value) {
    throw new Error('後端尚未設定完成：請在 Apps Script「專案設定 → 指令碼屬性」新增 ' + key + '（步驟見 README）');
  }
  return value;
}

function adminLogin_(body) {
  var expected = scriptProperty_('ADMIN_PASSWORD');
  scriptProperty_('TOKEN_SECRET'); // 先確認兩把鑰匙都設好
  var password = String(body.password || '');
  if (!password || password !== expected) {
    Utilities.sleep(1000); // 放慢猜密碼的速度
    throw new Error('管理者密碼不正確');
  }
  return { ok: true, token: issueAdminToken_() };
}

function issueAdminToken_() {
  var secret = scriptProperty_('TOKEN_SECRET');
  var payload = Utilities.base64EncodeWebSafe(JSON.stringify({
    role: 'admin',
    exp: Date.now() + 12 * 60 * 60 * 1000 // 12 小時
  }));
  var signature = Utilities.base64EncodeWebSafe(
    Utilities.computeHmacSha256Signature(payload, secret));
  return payload + '.' + signature;
}

function requireAdmin_(token) {
  var secret = scriptProperty_('TOKEN_SECRET');
  var parts = String(token || '').split('.');
  if (parts.length !== 2) throw new Error('請先登入管理頁');
  var expected = Utilities.base64EncodeWebSafe(
    Utilities.computeHmacSha256Signature(parts[0], secret));
  if (parts[1] !== expected) throw new Error('登入已失效，請重新登入管理頁');
  var payload;
  try {
    payload = JSON.parse(Utilities.newBlob(Utilities.base64DecodeWebSafe(parts[0])).getDataAsString());
  } catch (err) {
    throw new Error('登入已失效，請重新登入管理頁');
  }
  if (!payload.exp || payload.exp < Date.now()) throw new Error('登入已過期，請重新登入管理頁');
}

// ---------- 單位與最低購買量（與前台 app.js 同步邏輯） ----------

function baseUnitOf_(product) {
  return String(product.unit || '').trim() || '個';
}

function normalizeUnit_(unit) {
  var u = String(unit || '').trim();
  if (u === '顆') return '個';
  if (u.toUpperCase() === 'KG') return '公斤';
  return u;
}

function parseUnitOptions_(product) {
  var base = baseUnitOf_(product);
  var vendor = String(product.vendorName || '');
  var found = {}; // unit -> factor|null
  var order = [];

  function add(unit, numeratorQty, numeratorUnit) {
    unit = String(unit || '').trim();
    if (!unit || unit === base) return;
    var factor = null;
    if (numeratorQty !== null && numeratorQty !== undefined &&
        normalizeUnit_(numeratorUnit) === normalizeUnit_(base)) {
      factor = Number(numeratorQty);
    }
    if (!(unit in found)) { found[unit] = factor; order.push(unit); }
    else if (found[unit] === null && factor !== null) found[unit] = factor;
  }

  var m;
  var reSlash = /(\d+(?:\.\d+)?)\s*(支|個|顆|瓶|片|盒|小盒|包|大包|小包|捆|串|組|雙|公斤|KG|kg)\s*\/\s*(箱|大包|小包|包|串|組|盒|簍|捆)/g;
  while ((m = reSlash.exec(vendor)) !== null) add(m[3], m[1], m[2]);

  var reOne = /(\d+(?:\.\d+)?)\s*(支|個|顆|瓶|片)\s*1\s*(串|包|組|小盒|盒)/g;
  while ((m = reOne.exec(vendor)) !== null) add(m[3] === '小盒' ? '盒' : m[3], m[1], m[2]);

  var rePerBox = /每盒\s*(\d+(?:\.\d+)?)\s*(支|片|個|顆)/g;
  while ((m = rePerBox.exec(vendor)) !== null) add('盒', m[1], m[2]);

  var reBareBox = /(\d+(?:\.\d+)?)\s*\/\s*箱/g;
  while ((m = reBareBox.exec(vendor)) !== null) {
    if (!('箱' in found)) { found['箱'] = Number(m[1]); order.push('箱'); }
  }

  var minimum = String(product.minimum || '');
  var minUnit = minimum.match(/(?:訂購)?\s*\d+\s*(箱|大包|小包|包|串|組|捆)/);
  if (minUnit && minUnit[1] !== base && !(minUnit[1] in found)) {
    var paren = minimum.match(/\((\d+(?:\.\d+)?)\s*(支|個|顆|瓶|片)\)/);
    add(minUnit[1], paren ? paren[1] : null, paren ? paren[2] : null);
  }

  var options = [{ unit: base, factor: 1, isBase: true }];
  order.forEach(function (unit) {
    options.push({ unit: unit, factor: found[unit], isBase: false });
  });
  return options;
}

function parseMinimum_(product) {
  var text = String(product.minimum || '').trim();
  var base = baseUnitOf_(product);
  var result = { text: text, minBaseQty: null, mustUnit: null };
  if (!text) return result;

  var paren = text.match(/\((\d+(?:\.\d+)?)\s*(支|個|顆|瓶|片)\)/);
  if (paren && normalizeUnit_(paren[2]) === normalizeUnit_(base)) {
    result.minBaseQty = Number(paren[1]);
    return result;
  }

  var plain = text.match(/^(\d+(?:\.\d+)?)\s*(\S+)$/);
  if (plain && normalizeUnit_(plain[2]) === normalizeUnit_(base)) {
    result.minBaseQty = Number(plain[1]);
    return result;
  }

  var pack = text.match(/(?:訂購)?\s*(\d+(?:\.\d+)?)\s*(箱|大包|小包|包|串|組|捆)/);
  if (pack) {
    var qty = Number(pack[1]);
    var unit = pack[2];
    var option = null;
    parseUnitOptions_(product).forEach(function (o) { if (o.unit === unit) option = o; });
    if (option && option.factor !== null) result.minBaseQty = qty * option.factor;
    else if (unit === '箱') result.mustUnit = '箱';
  }
  return result;
}

function validateItem_(product, qty, unit) {
  var name = product.shortName || product.code;
  if (!(Number(qty) > 0)) return '「' + name + '」數量要大於 0';
  var decimalOk = unit === '公斤' || unit === '尺';
  if (!decimalOk && Math.floor(Number(qty)) !== Number(qty)) return '「' + name + '」數量請填整數';
  var min = parseMinimum_(product);
  if (min.mustUnit && unit !== min.mustUnit) {
    return '「' + name + '」最低購買量是「' + min.text + '」，請改選「' + min.mustUnit + '」訂購';
  }
  if (unit === baseUnitOf_(product) && min.minBaseQty !== null && Number(qty) < min.minBaseQty) {
    return '「' + name + '」最低購買量是「' + min.text + '」，用「' + unit + '」訂至少要 ' + min.minBaseQty + unit;
  }
  return null;
}

function convertedQty_(product, qty, unit) {
  var result = null;
  parseUnitOptions_(product).forEach(function (o) {
    if (o.unit === unit && o.factor !== null) result = Number(qty) * o.factor;
  });
  return result;
}

// ---------- 小工具 ----------

function readTable_(sheetName) {
  var sheet = SpreadsheetApp.openById(SPREADSHEET_ID).getSheetByName(sheetName);
  if (!sheet) throw new Error('找不到分頁「' + sheetName + '」');
  var values = sheet.getDataRange().getValues();
  if (values.length < 2) return [];
  var headers = values[0].map(function (h) { return String(h || '').trim(); });
  return values.slice(1).map(function (row) {
    var obj = {};
    headers.forEach(function (h, i) { if (h) obj[h] = row[i]; });
    return obj;
  });
}

function cleanText_(value, maxLength) {
  return String(value === undefined || value === null ? '' : value).trim().slice(0, maxLength);
}

function withLock_(fn) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

// ---------- 飼料訂料與進貨記錄 ----------
// 資料存在另一份 Google Sheet「飼料記錄管理」，ID 放在指令碼屬性
// FEED_SPREADSHEET_ID（不要寫死在程式裡）。第一次使用先執行 setupFeed()。

var SHEET_FEED_RECORDS = '飼料進貨記錄';
var SHEET_FEED_STOCK = '每月盤點';
var SHEET_FEED_SUMMARY = '月別彙總';
var SHEET_FEED_MEDS = '加藥對照表';
var SHEET_FEED_OPTIONS = '訂料選項';
var FEED_HEADERS = ['訂購日期', '到貨日期', '場別', '舍別', '階段', '飼料廠', '批次', '日齡',
  '品名/料別', '規格', '訂購數量(T)', '進貨kg', '金額(元)', '單價(元/kg)',
  '加藥內容(公司加/自備加摘要)', '注意事項/下桶位置', '發票/送貨單號', '現場人員',
  '記錄人', '照片連結', '備註', '月份'];
var FEED_STOCK_HEADERS = ['月份', '場別', '舍別', '階段', '首月期初kg', '首月期初金額',
  '期初庫存kg', '期初庫存金額', '本月進貨kg', '本月進貨金額', '期末盤點kg', '本月耗用kg',
  '加權平均單價(元/kg)', '本月耗用金額', '期末庫存金額', '盤點人', '盤點日期', '備註'];
var FEED_SUMMARY_HEADERS = ['月份', '場別', '舍別', '階段', '進貨kg', '進貨金額', '備註'];
// 加藥對照表欄位與網站 feed-meds.js 完全對應，施慧情可直接在試算表改藥名/劑量/日齡/分類。
var FEED_MED_HEADERS = ['適用', '日齡起', '日齡訖', '料別', '加藥週', '飼料廠',
  '廠商藥名', '劑量', '加藥分類'];
// 訂料選項：料別/規格/舍別下拉選單，施慧情可直接在試算表增修、排序、停用。
var FEED_OPTION_HEADERS = ['類別', '選項', '排序', '啟用'];
var FEED_OPTION_SEED = [
  ['料別', '母前料', 1, '是'], ['料別', '母後料', 2, '是'],
  ['料別', '哺乳料（順）', 3, '是'], ['料別', '哺乳料', 4, '是'],
  ['料別', '保育料', 5, '是'], ['料別', '肉豬料', 6, '是'],
  ['規格', '粉/散', 1, '是'], ['規格', '3.5粒/散', 2, '是'],
  ['規格', '粒/散', 3, '是'], ['規格', '粉', 4, '是'],
  ['規格', '粒', 5, '是'], ['規格', '散', 6, '是'],
  ['舍別', '保育舍', 1, '是'], ['舍別', '肉豬舍', 2, '是'],
  ['舍別', '母豬舍', 3, '是'], ['舍別', '分娩舍', 4, '是'],
  ['舍別', '配種舍', 5, '是'], ['舍別', '其他舍別', 6, '是']
];

function feedSpreadsheet_() {
  var id = PropertiesService.getScriptProperties().getProperty('FEED_SPREADSHEET_ID');
  if (!id) {
    throw new Error('飼料記錄尚未設定：請先建立 Google Sheet「飼料記錄管理」，' +
      '把試算表 ID 加到指令碼屬性 FEED_SPREADSHEET_ID，再執行 setupFeed()');
  }
  return SpreadsheetApp.openById(id);
}

/**
 * 飼料模組第一次使用執行一次（可重複執行，不會刪資料）：
 * 建立「飼料進貨記錄」「每月盤點」「月別彙總」「加藥對照表」「訂料選項」分頁與表頭。
 * 訂料選項空白時自動填入現行料別/規格/舍別（已有資料不覆蓋）。
 * 加藥對照表只建表頭（不覆蓋既有資料）；360 列現行加藥資料由管理者貼入。
 */
function setupFeed() {
  var ss = feedSpreadsheet_();
  [[SHEET_FEED_RECORDS, FEED_HEADERS],
   [SHEET_FEED_STOCK, FEED_STOCK_HEADERS],
   [SHEET_FEED_SUMMARY, FEED_SUMMARY_HEADERS],
   [SHEET_FEED_MEDS, FEED_MED_HEADERS],
   [SHEET_FEED_OPTIONS, FEED_OPTION_HEADERS]].forEach(function (pair) {
    var sheet = ss.getSheetByName(pair[0]) || ss.insertSheet(pair[0]);
    if (sheet.getLastRow() === 0) {
      sheet.getRange(1, 1, 1, pair[1].length).setValues([pair[1]]);
      sheet.setFrozenRows(1);
    }
  });
  var optSheet = ss.getSheetByName(SHEET_FEED_OPTIONS);
  if (optSheet.getLastRow() < 2) {
    optSheet.getRange(2, 1, FEED_OPTION_SEED.length, FEED_OPTION_HEADERS.length)
      .setValues(FEED_OPTION_SEED);
  }
  return 'setupFeed 完成：飼料進貨記錄、每月盤點、月別彙總、加藥對照表、訂料選項分頁已就緒。';
}

function feedSheet_() {
  var sheet = feedSpreadsheet_().getSheetByName(SHEET_FEED_RECORDS);
  if (!sheet) { setupFeed(); sheet = feedSpreadsheet_().getSheetByName(SHEET_FEED_RECORDS); }
  return sheet;
}

// 批次選填（產房料可能沒有批次）：空白保持空白，不寫 0000
function normalizeBatch_(batch) {
  var b = String(batch == null ? '' : batch).trim();
  if (!b || b === '0000') return '';
  return /^\d{1,4}$/.test(b) ? b.padStart(4, '0') : b.slice(0, 4);
}

function feedDuplicateKey_(orderDate, farm, vendor, batch, feedName, qtyT) {
  return [orderDate, farm, vendor, normalizeBatch_(batch), feedName, qtyT].join('|');
}

function saveFeedOrder_(body) {
  return withLock_(function () {
    var records = Array.isArray(body.records) ? body.records : [];
    if (!records.length) throw new Error('沒有可存入的飼料明細');
    if (records.length > 50) throw new Error('單筆訂料品項太多，請分批存入');
    var sheet = feedSheet_();
    var values = sheet.getDataRange().getValues();
    var existing = {};
    for (var i = 1; i < values.length; i++) {
      var v = values[i];
      existing[feedDuplicateKey_(
        v[0] instanceof Date ? Utilities.formatDate(v[0], 'Asia/Taipei', 'yyyy-MM-dd') : String(v[0]),
        String(v[2]), String(v[5]), normalizeBatch_(v[6]),
        String(v[8]), Number(v[10]))] = true;
    }
    var rows = records.map(function (r) {
      var qtyT = Number(r.qtyT);
      if (!cleanText_(r.farm, 50) || !cleanText_(r.feedName, 80) || !(qtyT > 0)) {
        throw new Error('飼料明細不完整：場別、品名、數量都要填');
      }
      if (!cleanText_(r.barn, 20)) throw new Error('「' + r.feedName + '」請先選舍別');
      var kg = Math.round(qtyT * 1000);
      var amount = r.amount === '' || r.amount == null ? '' : Number(r.amount);
      return [
        cleanText_(r.orderDate, 10), cleanText_(r.deliveryDate, 10),
        cleanText_(r.farm, 50), cleanText_(r.barn, 20), cleanText_(r.stage, 10),
        cleanText_(r.vendor, 20), normalizeBatch_(r.batch),
        normalizeBatch_(r.batch) && r.age != null ? Number(r.age) : '',
        cleanText_(r.feedName, 80), cleanText_(r.spec, 20), qtyT, kg,
        amount, amount === '' || !kg ? '' : amount / kg,
        cleanText_(r.medSummary, 500), cleanText_(r.note, 200),
        cleanText_(r.invoiceNo, 50), cleanText_(r.staff, 50),
        cleanText_(r.recorder, 30), cleanText_(r.photoUrl, 300),
        cleanText_(r.remark, 200),
        String(r.deliveryDate || '').slice(0, 7)
      ];
    });
    var dup = rows.some(function (row) {
      return existing[feedDuplicateKey_(row[0], row[2], row[5],
        normalizeBatch_(row[6]), row[8], row[10])];
    });
    if (dup && !body.force) return { ok: true, duplicate: true, saved: 0 };
    sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, FEED_HEADERS.length)
      .setValues(rows);
    return { ok: true, duplicate: false, saved: rows.length };
  });
}

function readFeedRecords_() {
  var sheet = feedSheet_();
  var values = sheet.getDataRange().getValues();
  var records = [];
  for (var i = 1; i < values.length; i++) {
    var v = values[i];
    if (!String(v[2] || '').trim()) continue;
    function dateText(x) {
      return x instanceof Date
        ? Utilities.formatDate(x, 'Asia/Taipei', 'yyyy-MM-dd') : String(x || '');
    }
    records.push({
      row: i + 1,
      orderDate: dateText(v[0]), deliveryDate: dateText(v[1]),
      farm: String(v[2]), barn: String(v[3]), stage: String(v[4]),
      vendor: String(v[5]), batch: normalizeBatch_(v[6]),
      age: v[7] === '' ? null : Number(v[7]),
      feedName: String(v[8]), spec: String(v[9]),
      qtyT: Number(v[10]) || 0, kg: Number(v[11]) || 0,
      amount: v[12] === '' ? '' : Number(v[12]),
      unitPrice: v[13] === '' ? '' : Number(v[13]),
      medSummary: String(v[14] || ''), note: String(v[15] || ''),
      invoiceNo: String(v[16] || ''), staff: String(v[17] || ''),
      month: normalizeMonth_(v[21] || v[1])
    });
  }
  return records.reverse(); // 新的在前
}

function feedRecords_(body) {
  var month = String(body.month || '').trim();
  var farm = cleanText_(body.farm, 50), barn = cleanText_(body.barn, 20);
  var records = readFeedRecords_().filter(function (r) {
    return (!month || r.month === month) && (!farm || r.farm === farm) &&
      (!barn || r.barn === barn);
  });
  return { ok: true, records: records };
}

function feedSummary_(body) {
  var month = String(body.month || '').trim();
  var groups = {};
  readFeedRecords_().forEach(function (r) {
    if (month && r.month !== month) return;
    var key = [r.month, r.farm, r.barn, r.stage].join('|');
    if (!groups[key]) {
      groups[key] = { month: r.month, farm: r.farm, barn: r.barn,
        stage: r.stage, count: 0, kg: 0, amount: 0 };
    }
    groups[key].count += 1;
    groups[key].kg += r.kg;
    groups[key].amount += Number(r.amount) || 0;
  });
  return { ok: true, summary: Object.keys(groups).map(function (k) { return groups[k]; }) };
}

function updateFeedRecord_(body) {
  return withLock_(function () {
    var row = Number(body.row);
    if (!(row >= 2)) throw new Error('找不到這筆記錄');
    var sheet = feedSheet_();
    if (row > sheet.getLastRow()) throw new Error('找不到這筆記錄');
    var amount = body.amount === '' || body.amount == null ? '' : Number(body.amount);
    if (amount !== '' && !(amount >= 0)) throw new Error('金額不正確');
    var kg = Number(sheet.getRange(row, 12).getValue()) || 0;
    sheet.getRange(row, 13).setValue(amount);
    sheet.getRange(row, 14).setValue(amount === '' || !kg ? '' : amount / kg);
    sheet.getRange(row, 17).setValue(cleanText_(body.invoiceNo, 50));
    return { ok: true };
  });
}


/**
 * 讀取「加藥對照表」給網站自動加藥用（公開讀取，不需登入）。
 * 分頁不存在或沒有資料列時回傳空陣列，網站會自動改用內建 feed-meds.js。
 * 欄位以表頭名稱對應，欄位順序被調整也能讀；表頭請勿改名。
 */
function feedMeds_() {
  try {
    var sheet = feedSpreadsheet_().getSheetByName(SHEET_FEED_MEDS);
    if (!sheet || sheet.getLastRow() < 2) return { ok: true, meds: [] };
    var values = sheet.getDataRange().getValues();
    var header = values[0].map(function (h) { return String(h || '').trim(); });
    var idx = {};
    FEED_MED_HEADERS.forEach(function (name) { idx[name] = header.indexOf(name); });
    if (idx['適用'] === -1 || idx['飼料廠'] === -1 || idx['廠商藥名'] === -1) {
      return { ok: true, meds: [] };
    }
    function text(v, name) {
      var i = idx[name];
      return i === -1 ? '' : String(v[i] == null ? '' : v[i]).trim();
    }
    function num(v, name) {
      var t = text(v, name);
      if (t === '') return null;
      var n = Number(t);
      return isNaN(n) ? null : n;
    }
    var meds = [];
    for (var i = 1; i < values.length; i++) {
      var v = values[i];
      var name = text(v, '廠商藥名'), vendor = text(v, '飼料廠');
      if (!name || !vendor) continue; // 空白列跳過
      var dose = num(v, '劑量');
      meds.push({
        apply: text(v, '適用'),
        ageFrom: num(v, '日齡起'),
        ageTo: num(v, '日齡訖'),
        feed: text(v, '料別'),
        week: text(v, '加藥週'),
        vendor: vendor,
        name: name,
        dose: dose === null ? '' : dose,
        kind: text(v, '加藥分類')
      });
    }
    return { ok: true, meds: meds };
  } catch (err) {
    // 試算表未設定等情況不擋訂料：回空陣列讓網站用內建加藥表
    return { ok: true, meds: [] };
  }
}

/** 讀取「訂料選項」給網站下拉選單（公開讀取）。啟用填 是/TRUE/1；排序小到大。 */
function feedOptions_() {
  var empty = { ok: true, options: { feedTypes: [], specs: [], barns: [] } };
  try {
    var sheet = feedSpreadsheet_().getSheetByName(SHEET_FEED_OPTIONS);
    if (!sheet || sheet.getLastRow() < 2) return empty;
    var values = sheet.getDataRange().getValues();
    var header = values[0].map(function (h) { return String(h || '').trim(); });
    var idx = {};
    FEED_OPTION_HEADERS.forEach(function (n) { idx[n] = header.indexOf(n); });
    if (idx['類別'] === -1 || idx['選項'] === -1) return empty;
    var map = { '料別': 'feedTypes', '規格': 'specs', '舍別': 'barns' };
    var grouped = { feedTypes: [], specs: [], barns: [] };
    for (var i = 1; i < values.length; i++) {
      var v = values[i];
      var cat = map[String(v[idx['類別']] || '').trim()];
      var name = String(v[idx['選項']] || '').trim();
      if (!cat || !name) continue;
      var enabled = idx['啟用'] === -1 ? '是'
        : String(v[idx['啟用']] == null ? '' : v[idx['啟用']]).trim();
      if (!/^(是|true|1|啟用|yes|y)$/i.test(enabled)) continue;
      var sort = idx['排序'] === -1 ? i : Number(v[idx['排序']]);
      grouped[cat].push({ name: name, sort: isNaN(sort) ? i : sort, row: i });
    }
    var options = {};
    Object.keys(grouped).forEach(function (k) {
      var seen = {};
      options[k] = grouped[k]
        .sort(function (a, b) { return a.sort - b.sort || a.row - b.row; })
        .map(function (o) { return o.name; })
        .filter(function (n) { return seen[n] ? false : (seen[n] = true); });
    });
    return { ok: true, options: options };
  } catch (err) { return empty; }
}

// ---------- 資優水電班 客戶簽名 QR ----------
// 工單資料在 Google Sheet「最強水電」的「維修工單」分頁（AppSheet 資優水電班），
// ID 放在指令碼屬性 WORKORDER_SPREADSHEET_ID。第一次使用先執行 setupWorkOrder()。
// 客戶掃 QR 開 sign.html?wo=<工單編號>&t=<簽名Token>，免登入；
// Token 每列一組、不可猜測，簽名後不可重簽。簽名頁不顯示金額、無保固欄位。

var SHEET_WORK_ORDERS = '維修工單';
var WO_SIGN_FOLDER = '資優水電班簽名';
var WO_HEADERS_REQUIRED = ['工單編號', '日期', '場別', '到達時間', '離開時間',
  '維修項目', '施工人員', '客戶簽名'];
var WO_HEADERS_ADDED = ['簽名Token', '簽名時間', '狀態',
  'LINE抵達通知', 'LINE離場通知', '簽名連結'];

function workOrderSpreadsheet_() {
  var id = PropertiesService.getScriptProperties().getProperty('WORKORDER_SPREADSHEET_ID');
  if (!id) {
    throw new Error('工單簽名尚未設定：請把「最強水電」試算表 ID 加到' +
      '指令碼屬性 WORKORDER_SPREADSHEET_ID，再執行 setupWorkOrder()');
  }
  return SpreadsheetApp.openById(id);
}

function workOrderSheet_() {
  var sheet = workOrderSpreadsheet_().getSheetByName(SHEET_WORK_ORDERS);
  if (!sheet) throw new Error('找不到「' + SHEET_WORK_ORDERS + '」分頁');
  return sheet;
}

function newSignToken_() {
  return Utilities.getUuid().replace(/-/g, '') +
    Utilities.getUuid().replace(/-/g, '').slice(0, 8);
}

/**
 * 工單簽名第一次使用執行一次（可重複執行，不會刪資料）：
 * - 在「維修工單」分頁補上 簽名Token／簽名時間／狀態／簽名連結 等欄（缺哪個補哪個）
 * - 既有工單列若無 Token，自動補一組；狀態空白者依是否已簽名填 已簽／待簽
 * - 已簽名但簽名連結空白者，依客戶簽名欄的檔名到 Drive 找檔案補上連結
 * 之後 AppSheet 要 Regenerate Structure，新欄位才會出現在 App 裡；
 * 新工單的簽名Token 初始值請在 AppSheet 設 UNIQUEID()（見 README）。
 */
function setupWorkOrder() {
  var sheet = workOrderSheet_();
  var lastCol = Math.max(sheet.getLastColumn(), 1);
  var headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0]
    .map(function (h) { return String(h).trim(); });
  WO_HEADERS_ADDED.forEach(function (name) {
    if (headers.indexOf(name) === -1) {
      headers.push(name);
      sheet.getRange(1, headers.length).setValue(name);
    }
  });
  var col = {};
  headers.forEach(function (h, i) { col[h] = i; });
  var lastRow = sheet.getLastRow();
  var filled = 0;
  if (lastRow > 1) {
    var values = sheet.getRange(2, 1, lastRow - 1, headers.length).getValues();
    values.forEach(function (row, i) {
      if (!String(row[col['工單編號']] || '').trim()) return;
      if (!String(row[col['簽名Token']] || '').trim()) {
        sheet.getRange(i + 2, col['簽名Token'] + 1).setValue(newSignToken_());
        filled++;
      }
      if (!String(row[col['狀態']] || '').trim()) {
        var signed = !!String(row[col['客戶簽名']] || '').trim();
        sheet.getRange(i + 2, col['狀態'] + 1).setValue(signed ? '已簽' : '待簽');
      }
      // 已簽名但簽名連結空白：依客戶簽名欄檔名到 Drive 補連結（試算表可直接點開看簽名）
      var signPath = String(row[col['客戶簽名']] || '').trim();
      if (signPath && !String(row[col['簽名連結']] || '').trim() &&
          typeof DriveApp.getFilesByName === 'function') {
        var fileName = signPath.split('/').pop();
        var files = DriveApp.getFilesByName(fileName);
        if (files.hasNext()) {
          sheet.getRange(i + 2, col['簽名連結'] + 1).setValue(files.next().getUrl());
        }
      }
    });
  }
  return 'setupWorkOrder 完成：簽名Token／簽名時間／狀態／LINE通知／簽名連結欄已就緒，' +
    '補了 ' + filled + ' 組 Token。請到 AppSheet Regenerate Structure。';
}

function woCellText_(value, format) {
  if (value instanceof Date) {
    return Utilities.formatDate(value, 'Asia/Taipei', format || 'yyyy-MM-dd');
  }
  return String(value == null ? '' : value).trim();
}

// 依工單編號找列並驗證 Token；找不到或 Token 不符一律回同一錯誤，不洩漏工單是否存在。
function findWorkOrder_(wo, token) {
  var sheet = workOrderSheet_();
  var values = sheet.getDataRange().getValues();
  if (!values.length) throw new Error('工單連結無效，請聯絡施工人員');
  var headers = values[0].map(function (h) { return String(h).trim(); });
  var col = {};
  headers.forEach(function (h, i) { col[h] = i; });
  WO_HEADERS_REQUIRED.concat(['簽名Token']).forEach(function (name) {
    if (col[name] === undefined) {
      throw new Error('工單資料尚未設定完成，請先執行 setupWorkOrder()');
    }
  });
  var id = cleanText_(wo, 100);
  var given = cleanText_(token, 100);
  for (var i = 1; i < values.length; i++) {
    if (String(values[i][col['工單編號']]).trim() !== id) continue;
    var expected = String(values[i][col['簽名Token']] || '').trim();
    if (!expected || !given || expected !== given) break;
    return { sheet: sheet, rowIndex: i + 1, col: col, row: values[i] };
  }
  throw new Error('工單連結無效，請聯絡施工人員');
}

function workOrderDisplay_(found) {
  var col = found.col, row = found.row;
  var signedAt = col['簽名時間'] === undefined ? '' :
    woCellText_(row[col['簽名時間']], 'yyyy-MM-dd HH:mm');
  var signed = !!String(row[col['客戶簽名']] || '').trim() ||
    (col['狀態'] !== undefined && String(row[col['狀態']]).trim() === '已簽');
  // 只回簽名頁要顯示的欄位（場別即客戶名稱；不含金額、無保固）
  return {
    id: String(row[col['工單編號']]).trim(),
    date: woCellText_(row[col['日期']], 'yyyy-MM-dd'),
    site: woCellText_(row[col['場別']]),
    arriveTime: woCellText_(row[col['到達時間']], 'HH:mm'),
    leaveTime: woCellText_(row[col['離開時間']], 'HH:mm'),
    items: woCellText_(row[col['維修項目']]),
    worker: woCellText_(row[col['施工人員']]),
    signed: signed,
    signedAt: signedAt
  };
}

function getWorkOrder_(body) {
  var found = findWorkOrder_(body.wo, body.token);
  return { ok: true, workOrder: workOrderDisplay_(found) };
}

function signFolder_() {
  var folders = DriveApp.getFoldersByName(WO_SIGN_FOLDER);
  return folders.hasNext() ? folders.next() : DriveApp.createFolder(WO_SIGN_FOLDER);
}

function signWorkOrder_(body) {
  var notifyText = '';
  var result = withLock_(function () {
    var found = findWorkOrder_(body.wo, body.token);
    var display = workOrderDisplay_(found);
    if (display.signed) {
      throw new Error('這張工單已簽名，不可重簽' +
        (display.signedAt ? '（簽名時間 ' + display.signedAt + '）' : ''));
    }
    var dataUrl = String(body.signature || '');
    var match = dataUrl.match(/^data:image\/png;base64,([A-Za-z0-9+/=]+)$/);
    if (!match || match[1].length < 100) throw new Error('請先在框內簽名再送出');
    if (match[1].length > 2000000) throw new Error('簽名圖檔太大，請清除後重新簽名');

    var now = new Date();
    var stamp = Utilities.formatDate(now, 'Asia/Taipei', 'yyyyMMdd-HHmmss');
    var fileName = '簽名_' + display.id + '_' + stamp + '.png';
    var blob = Utilities.newBlob(
      Utilities.base64Decode(match[1]), 'image/png', fileName);
    var file = signFolder_().createFile(blob);

    // 客戶簽名欄寫「資料夾/檔名」相對路徑，AppSheet Signature 欄位才能對應顯示；
    // 簽名連結欄另外寫 Drive URL，試算表上可直接點開/預覽簽名圖。
    var col = found.col, sheet = found.sheet, r = found.rowIndex;
    sheet.getRange(r, col['客戶簽名'] + 1)
      .setValue(WO_SIGN_FOLDER + '/' + file.getName());
    if (col['簽名連結'] === undefined) {
      // 尚未跑新版 setupWorkOrder 時自動補欄，避免簽名連結遺失
      col['簽名連結'] = sheet.getLastColumn();
      sheet.getRange(1, col['簽名連結'] + 1).setValue('簽名連結');
    }
    sheet.getRange(r, col['簽名連結'] + 1).setValue(file.getUrl());
    if (col['簽名時間'] !== undefined) {
      sheet.getRange(r, col['簽名時間'] + 1).setValue(now);
    }
    if (col['狀態'] !== undefined) {
      sheet.getRange(r, col['狀態'] + 1).setValue('已簽');
    }
    var signedAtText =
      Utilities.formatDate(now, 'Asia/Taipei', 'yyyy-MM-dd HH:mm');
    notifyText = lineSignedMessage_(display, signedAtText);
    return { ok: true, signedAt: signedAtText };
  });
  // LINE 通知在鎖外送出；通知失敗只記錄，不影響簽名結果
  if (notifyText) notifyLineSafe_(notifyText);
  return result;
}

// ---------- 資優水電班 LINE 通知 ----------
// 三種通知：客戶簽名完成、抵達/離場打卡、每天 18:00 未簽工單提醒。
// Token 與群組 ID 只放指令碼屬性，不寫進程式碼：
//   LINE_CHANNEL_ACCESS_TOKEN = LINE Messaging API channel access token
//   LINE_GROUP_ID             = 要通知的 LINE 群組 ID（C 開頭）
// 第一次使用：設好上面兩個屬性後，執行一次 setupLineNotify() 並授權，
// 再執行 testLineNotify() 確認群組收到測試訊息（步驟見 README）。
// 打卡是 AppSheet 直接寫試算表，沒有 API 入口可攔，所以用 onChange 觸發
// 加每 5 分鐘掃描一次：到達/離開時間有值且 LINE抵達通知/LINE離場通知
// 欄還空白就推播，推播成功後把通知時間寫回該欄，每列每事件只通知一次。

var LINE_PUSH_URL = 'https://api.line.me/v2/bot/message/push';

function logLine_(msg) {
  if (typeof Logger !== 'undefined') Logger.log(msg);
}

// 推播一則文字到 LINE 群組。未設定 token/群組時回 false（不丟錯）；
// API 回非 200 時丟錯，讓呼叫端決定要不要記錄/重試。
function linePush_(text) {
  var groupId = PropertiesService.getScriptProperties().getProperty('LINE_GROUP_ID');
  return linePushTo_(groupId, text);
}

function linePushTo_(groupId, text) {
  var props = PropertiesService.getScriptProperties();
  var token = props.getProperty('LINE_CHANNEL_ACCESS_TOKEN');
  if (!token || !groupId) {
    logLine_('LINE 通知未設定（缺 LINE_CHANNEL_ACCESS_TOKEN 或 LINE_GROUP_ID），略過推播');
    return false;
  }
  var res = UrlFetchApp.fetch(LINE_PUSH_URL, {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + token },
    payload: JSON.stringify({
      to: groupId,
      messages: [{ type: 'text', text: text }]
    }),
    muteHttpExceptions: true
  });
  var code = res.getResponseCode();
  if (code !== 200) {
    throw new Error('LINE 推播失敗（HTTP ' + code + '）：' +
      String(res.getContentText() || '').slice(0, 300));
  }
  return true;
}

// 通知失敗只記錄、永不丟錯（簽名等主流程不能被通知拖垮）
function notifyLineSafe_(text) {
  try {
    return linePush_(text);
  } catch (err) {
    logLine_('LINE 通知失敗：' + String(err && err.message || err));
    return false;
  }
}

// LINE webhook：機器人被加進群組/群組有人傳訊息時，LINE 會 POST events 到
// /exec。擷取 source.groupId 存進指令碼屬性 LINE_GROUP_ID（與現值不同才寫），
// 換群組不用手動查 ID。首次/變更時推播確認訊息（token 已設定才送）。
// 注意：Apps Script 拿不到 LINE 簽章 header、無法驗證來源，所以只存 groupId、
// 不做其他動作；確認訊息也只送到該群組本身。
function lineWebhook_(body) {
  var props = PropertiesService.getScriptProperties();
  var seen = {};
  (body.events || []).forEach(function (ev) {
    var groupId = ev && ev.source && ev.source.groupId;
    if (!groupId || seen[groupId]) return;
    seen[groupId] = true;
    if (props.getProperty('LINE_GROUP_ID') !== groupId) {
      props.setProperty('LINE_GROUP_ID', groupId);
      try {
        linePushTo_(groupId, '✅ 資優水電班通知已連接\n之後簽名完成、抵達/離場打卡、未簽提醒都會通知到這個群組。');
      } catch (err) {
        logLine_('LINE 連接確認推播失敗：' + String(err && err.message || err));
      }
    }
  });
  return { ok: true };
}

// 管理者查 LINE 設定狀態（不回傳 token 本身）
function lineStatus_() {
  var props = PropertiesService.getScriptProperties();
  var groupId = props.getProperty('LINE_GROUP_ID') || '';
  return {
    ok: true,
    hasToken: !!props.getProperty('LINE_CHANNEL_ACCESS_TOKEN'),
    hasGroupId: !!groupId,
    groupIdMasked: groupId
      ? groupId.slice(0, 5) + '…' + groupId.slice(-4) : ''
  };
}

function lineSignedMessage_(display, signedAtText) {
  var lines = ['✅ 客戶簽名完成'];
  if (display.site) lines.push('場別：' + display.site);
  if (display.date) lines.push('日期：' + display.date);
  if (display.worker) lines.push('施工人員：' + display.worker);
  if (display.items) lines.push('維修項目：' + display.items);
  lines.push('簽名時間：' + signedAtText);
  return lines.join('\n');
}

function lineCheckInMessage_(kind, info) {
  var lines = [kind === 'arrive' ? '🕐 抵達打卡' : '🏁 離場打卡'];
  if (info.site) lines.push('場別：' + info.site);
  if (info.worker) lines.push('施工人員：' + info.worker);
  var when = [info.date, info.time].filter(Boolean).join(' ');
  if (when) lines.push((kind === 'arrive' ? '抵達時間：' : '離開時間：') + when);
  if (kind === 'leave' && info.hours !== '' && info.hours != null) {
    lines.push('工作時數：' + info.hours + ' 小時');
  }
  return lines.join('\n');
}

function lineUnsignedMessage_(list, todayText) {
  if (!list.length) return '';
  var lines = ['📋 未簽工單提醒（' + todayText + '）',
    '共有 ' + list.length + ' 張工單還沒簽名：'];
  list.slice(0, 20).forEach(function (wo) {
    lines.push('・' + [wo.date, wo.site, wo.worker].filter(Boolean).join('／'));
  });
  if (list.length > 20) lines.push('…其餘 ' + (list.length - 20) + ' 張請開 App 查看');
  return lines.join('\n');
}

// 讀維修工單全部列，回 {sheet, col, values}；缺必要欄位時丟錯
function workOrderTable_() {
  var sheet = workOrderSheet_();
  var values = sheet.getDataRange().getValues();
  var headers = (values[0] || []).map(function (h) { return String(h).trim(); });
  var col = {};
  headers.forEach(function (h, i) { col[h] = i; });
  return { sheet: sheet, col: col, values: values };
}

function woRowInfo_(col, row) {
  return {
    id: woCellText_(row[col['工單編號']]),
    date: woCellText_(row[col['日期']], 'yyyy-MM-dd'),
    site: woCellText_(row[col['場別']]),
    worker: woCellText_(row[col['施工人員']]),
    arriveTime: woCellText_(row[col['到達時間']], 'HH:mm'),
    leaveTime: woCellText_(row[col['離開時間']], 'HH:mm'),
    hours: col['工作時數'] === undefined ? '' : woCellText_(row[col['工作時數']])
  };
}

/**
 * 打卡通知掃描：onChange 觸發與每 5 分鐘定時觸發都呼叫這支。
 * 到達/離開時間已填、對應 LINE 通知欄還空白的列，推播後把通知時間
 * 寫回該欄去重。推播失敗不寫欄位，下次掃描會重試。
 */
function workOrderSheetChanged(e) {
  return withLock_(function () {
    var table = workOrderTable_();
    var col = table.col, sheet = table.sheet;
    if (col['LINE抵達通知'] === undefined || col['LINE離場通知'] === undefined) {
      logLine_('LINE 通知欄尚未建立，請先執行 setupLineNotify()');
      return 'LINE 通知欄尚未建立';
    }
    var sent = 0;
    for (var i = 1; i < table.values.length; i++) {
      var row = table.values[i];
      var info = woRowInfo_(col, row);
      if (!info.id) continue;
      var jobs = [
        { kind: 'arrive', time: info.arriveTime, markCol: col['LINE抵達通知'] },
        { kind: 'leave', time: info.leaveTime, markCol: col['LINE離場通知'] }
      ];
      jobs.forEach(function (job) {
        if (!job.time) return;
        if (String(row[job.markCol] || '').trim()) return; // 已通知過
        var text = lineCheckInMessage_(job.kind, {
          site: info.site, worker: info.worker, date: info.date,
          time: job.time, hours: info.hours
        });
        if (notifyLineSafe_(text)) {
          sheet.getRange(i + 1, job.markCol + 1).setValue(new Date());
          row[job.markCol] = new Date();
          sent++;
        }
      });
    }
    return '打卡通知掃描完成，送出 ' + sent + ' 則';
  });
}

/**
 * 每天 18:00 未簽工單提醒：狀態=待簽 且日期不晚於今天的工單彙總推播；
 * 沒有未簽工單就不發訊息。
 */
function dailyUnsignedReminder() {
  var table = workOrderTable_();
  var col = table.col;
  var todayText = Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy-MM-dd');
  var list = [];
  for (var i = 1; i < table.values.length; i++) {
    var row = table.values[i];
    var info = woRowInfo_(col, row);
    if (!info.id) continue;
    var status = col['狀態'] === undefined ? '' :
      String(row[col['狀態']] || '').trim();
    var signed = !!String(row[col['客戶簽名']] || '').trim();
    if (signed || status === '已簽') continue;
    if (status !== '待簽' && status !== '') continue;
    if (info.date && info.date > todayText) continue; // 未來日期的工單先不催
    list.push(info);
  }
  list.sort(function (a, b) { return a.date < b.date ? -1 : (a.date > b.date ? 1 : 0); });
  if (!list.length) return '今天沒有未簽工單，不發提醒';
  var ok = notifyLineSafe_(lineUnsignedMessage_(list, todayText));
  return ok ? '未簽提醒已送出（' + list.length + ' 張）'
    : '未簽提醒送出失敗（' + list.length + ' 張），請檢查 LINE 設定';
}

// 送一則測試訊息到群組，確認 token 與群組 ID 正確
function testLineNotify() {
  var props = PropertiesService.getScriptProperties();
  if (!props.getProperty('LINE_CHANNEL_ACCESS_TOKEN') ||
      !props.getProperty('LINE_GROUP_ID')) {
    throw new Error('尚未設定 LINE_CHANNEL_ACCESS_TOKEN / LINE_GROUP_ID ' +
      '指令碼屬性，請先依 README 設定');
  }
  linePush_('🔔 資優水電班 LINE 通知測試\n看到這則訊息代表通知設定成功。');
  return '測試訊息已送出，請到 LINE 群組確認';
}

/**
 * LINE 通知第一次使用執行一次（可重複執行，不會重複建觸發器）：
 * - 補 LINE抵達通知／LINE離場通知 欄（setupWorkOrder 一併處理）
 * - 既有已打卡的工單先標記已通知，避免一啟用就補發一堆舊通知
 * - 建立觸發器：試算表 onChange、每 5 分鐘掃描打卡、每天 18:00 未簽提醒
 */
function setupLineNotify() {
  setupWorkOrder();
  var table = workOrderTable_();
  var col = table.col, sheet = table.sheet;
  var now = new Date();
  var baselined = 0;
  for (var i = 1; i < table.values.length; i++) {
    var row = table.values[i];
    if (!woCellText_(row[col['工單編號']])) continue;
    [['到達時間', 'LINE抵達通知'], ['離開時間', 'LINE離場通知']]
      .forEach(function (pair) {
        if (woCellText_(row[col[pair[0]]], 'HH:mm') &&
            !String(row[col[pair[1]]] || '').trim()) {
          sheet.getRange(i + 1, col[pair[1]] + 1).setValue(now);
          baselined++;
        }
      });
  }
  // 先刪掉同名舊觸發器再重建，重複執行不會疊加
  var handlers = ['workOrderSheetChanged', 'dailyUnsignedReminder'];
  ScriptApp.getProjectTriggers().forEach(function (trigger) {
    if (handlers.indexOf(trigger.getHandlerFunction()) !== -1) {
      ScriptApp.deleteTrigger(trigger);
    }
  });
  ScriptApp.newTrigger('workOrderSheetChanged')
    .forSpreadsheet(workOrderSpreadsheet_()).onChange().create();
  ScriptApp.newTrigger('workOrderSheetChanged')
    .timeBased().everyMinutes(5).create();
  ScriptApp.newTrigger('dailyUnsignedReminder')
    .timeBased().atHour(18).nearMinute(0).everyDays(1)
    .inTimezone('Asia/Taipei').create();
  return 'setupLineNotify 完成：通知欄就緒（既有打卡標記 ' + baselined +
    ' 筆不補發），觸發器已建立（onChange＋每5分鐘掃描＋每天18:00未簽提醒）。' +
    '接著執行 testLineNotify() 確認群組收到訊息。';
}
