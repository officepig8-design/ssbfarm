// SSBfarm 飼料訂料與記錄模組（免巨集線上版）
// 訂料輸入 -> 自動生成訂貨單（旭順/久毅模板A、新農科/國興模板B，含自動加藥）
// -> 存入飼料進貨記錄（Apps Script -> Google Sheet「飼料記錄管理」）
// API_URL 空白時為展示模式：訂貨單與加藥照常，記錄只存在這台裝置。
(function () {
  "use strict";

  var VENDORS = ["旭順", "久毅", "新農科", "國興"];
  var FEED_TYPES = ["母前料", "母後料", "哺乳料（順）", "哺乳料", "保育料", "肉豬料"];
  var SPECS = ["粉/散", "3.5粒/散", "粒/散", "粉", "粒", "散"];
  var BARNS = ["保育舍", "肉豬舍", "母豬舍", "分娩舍", "配種舍", "其他舍別"];
  var DEFAULT_OPTIONS = { feedTypes: FEED_TYPES, specs: SPECS, barns: BARNS };

  // 試算表「訂料選項」回傳 -> 下拉選項；任一類別空白就用內建預設（不讓選單變空）
  function normalizeOptions(data) {
    var src = (data && data.options) || data || {};
    function clean(list, fallback) {
      var seen = {}, out = [];
      (Array.isArray(list) ? list : []).forEach(function (v) {
        var t = String(v == null ? "" : v).trim();
        if (t && !seen[t]) { seen[t] = true; out.push(t); }
      });
      return out.length ? out : fallback.slice();
    }
    return {
      feedTypes: clean(src.feedTypes, FEED_TYPES),
      specs: clean(src.specs, SPECS),
      barns: clean(src.barns, BARNS),
    };
  }
  var FALLBACK_FARMS = ["青山場", "寶田畜牧場", "裕良行牧場", "萬福畜牧場", "辜文政畜牧場",
    "鄉福畜牧場", "簡秉豐畜牧場", "郭榮達畜牧場", "黃楷臣畜牧場", "黃芮畤牧場",
    "順良行牧場", "邱家洪畜牧場", "陳秋霞畜牧場", "易畜牧場"];

  // ---------- 純邏輯（node 測試共用） ----------
  function parseISODate(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ""));
    if (!m) return null;
    return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  }

  // 批次選填（產房料可能沒有批次）：空白保持空白，不顯示 0000
  function normalizeBatch(batch) {
    var b = String(batch == null ? "" : batch).trim();
    if (!b || b === "0000") return "";
    return /^\d{1,4}$/.test(b) ? b.padStart(4, "0") : b;
  }

  // 訂購數量手打：接受 2、2.5 等小數，無效回 0
  function parseQty(v) {
    var n = parseFloat(String(v == null ? "" : v).trim());
    return isNaN(n) || n < 0 ? 0 : n;
  }

  // 日齡 = 到貨日期 - 批次日期 + 28；批次為 MMDD 四碼，跨年自動往前推一年；無批次回 null（空白）
  function calcAge(batch, deliveryISO) {
    var b = normalizeBatch(batch);
    if (!b) return null;
    var delivery = parseISODate(deliveryISO);
    if (!/^\d{4}$/.test(b) || !delivery) return null;
    var month = +b.slice(0, 2), day = +b.slice(2, 4);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    var batchDate = new Date(Date.UTC(delivery.getUTCFullYear(), month - 1, day));
    if (batchDate > delivery) {
      batchDate = new Date(Date.UTC(delivery.getUTCFullYear() - 1, month - 1, day));
    }
    return Math.round((delivery - batchDate) / 86400000) + 28;
  }

  function weekdayText(iso) {
    var d = parseISODate(iso);
    if (!d) return "";
    var names = ["日", "一", "二", "三", "四", "五", "六"];
    return (d.getUTCMonth() + 1) + "/" + d.getUTCDate() + "（週" + names[d.getUTCDay()] + "）";
  }

  function templateType(vendor) {
    return (vendor === "旭順" || vendor === "久毅") ? "A" : "B";
  }

  // 加藥查詢：母前/母後料依料別+加藥週；其餘依日齡區間。藥名與分類依飼料廠。
  function lookupMeds(meds, opts) {
    var vendor = opts.vendor, feedName = String(opts.feedName || "");
    var mother = feedName.indexOf("母前") !== -1 ? "母前"
      : feedName.indexOf("母後") !== -1 ? "母後" : "";
    var rows = (meds || []).filter(function (r) {
      if (r.vendor !== vendor) return false;
      if (mother) return r.apply === "母豬" && r.feed === mother && r.week === opts.week;
      return r.apply === "保育" && opts.age != null &&
        r.ageFrom <= opts.age && opts.age <= r.ageTo;
    });
    return {
      company: rows.filter(function (r) { return r.kind === "公司加"; }),
      self: rows.filter(function (r) { return r.kind === "自備加"; }),
    };
  }

  // 試算表「加藥對照表」列 -> 加藥資料。接受三種形狀：
  // 後端回傳的物件（apply/ageFrom/...）、中文表頭物件、九欄陣列（含表頭列）。
  function normalizeMedRows(rows) {
    function num(v) {
      if (v == null || String(v).trim() === "") return null;
      var n = Number(v);
      return isNaN(n) ? null : n;
    }
    function text(v) { return String(v == null ? "" : v).trim(); }
    var out = [];
    (rows || []).forEach(function (r) {
      var m;
      if (Array.isArray(r)) {
        if (text(r[0]) === "適用") return; // 表頭列
        m = { apply: text(r[0]), ageFrom: num(r[1]), ageTo: num(r[2]),
          feed: text(r[3]), week: text(r[4]), vendor: text(r[5]),
          name: text(r[6]), dose: num(r[7]), kind: text(r[8]) };
      } else if (r && typeof r === "object") {
        m = {
          apply: text(r.apply != null ? r.apply : r["適用"]),
          ageFrom: num(r.ageFrom != null ? r.ageFrom : r["日齡起"]),
          ageTo: num(r.ageTo != null ? r.ageTo : r["日齡訖"]),
          feed: text(r.feed != null ? r.feed : r["料別"]),
          week: text(r.week != null ? r.week : r["加藥週"]),
          vendor: text(r.vendor != null ? r.vendor : r["飼料廠"]),
          name: text(r.name != null ? r.name : r["廠商藥名"]),
          dose: num(r.dose != null ? r.dose : r["劑量"]),
          kind: text(r.kind != null ? r.kind : r["加藥分類"]),
        };
      } else return;
      if (!m.name || !m.vendor) return; // 空白列跳過
      if (m.dose === null) m.dose = "";
      out.push(m);
    });
    return out;
  }

  function medSummary(med) {
    function fmt(list) {
      return list.map(function (r) { return r.name + " " + r.dose; }).join("、");
    }
    var parts = [];
    if (med.company.length) parts.push("公司加：" + fmt(med.company));
    if (med.self.length) parts.push("自備加：" + fmt(med.self));
    return parts.join("；");
  }

  // 舍別/階段判定：母後桶與 A/B 桶需人工確認（needsPrompt）
  function inferBarn(line) {
    var note = String(line.note || ""), feed = String(line.name || "") + String(line.feedType || "");
    if (note.indexOf("母前桶") !== -1 || feed.indexOf("母前") !== -1) {
      return { barn: "母豬舍", stage: "母豬", needsPrompt: false };
    }
    if (note.indexOf("母後桶") !== -1 || feed.indexOf("母後") !== -1) {
      return { barn: "", stage: "母豬", needsPrompt: true, reason: "母後桶請選分娩舍或母豬舍" };
    }
    if (/[ABＡＢ]\s*桶/.test(note)) {
      return { barn: "", stage: "", needsPrompt: true, reason: "A/B桶請選舍別" };
    }
    if (feed.indexOf("哺乳") !== -1 || feed.indexOf("保育") !== -1) {
      return { barn: "保育舍", stage: "保育", needsPrompt: false };
    }
    if (feed.indexOf("肉豬") !== -1) {
      return { barn: "肉豬舍", stage: "肉豬", needsPrompt: false };
    }
    return { barn: "", stage: "", needsPrompt: true, reason: "請選舍別" };
  }

  function stageOfBarn(barn) {
    return { "保育舍": "保育", "肉豬舍": "肉豬", "母豬舍": "母豬",
      "分娩舍": "母豬", "配種舍": "母豬" }[barn] || "";
  }

  function duplicateKey(r) {
    return [r.orderDate, r.farm, r.vendor, r.batch, r.feedName, r.qtyT].join("|");
  }

  function findDuplicates(records, existing) {
    var seen = {};
    (existing || []).forEach(function (r) { seen[duplicateKey(r)] = true; });
    return records.filter(function (r) { return seen[duplicateKey(r)]; });
  }

  var logic = {
    calcAge: calcAge, normalizeBatch: normalizeBatch, parseQty: parseQty, weekdayText: weekdayText, templateType: templateType,
    lookupMeds: lookupMeds, normalizeMedRows: normalizeMedRows,
    medSummary: medSummary, inferBarn: inferBarn,
    stageOfBarn: stageOfBarn, duplicateKey: duplicateKey, normalizeOptions: normalizeOptions,
    DEFAULT_OPTIONS: DEFAULT_OPTIONS,
    findDuplicates: findDuplicates, VENDORS: VENDORS, FALLBACK_FARMS: FALLBACK_FARMS,
  };
  if (typeof module !== "undefined") { module.exports = logic; }
  if (typeof document === "undefined") return;

  // ---------- 畫面 ----------
  var config = window.SSBFARM_CONFIG || {};
  var API_URL = String(config.API_URL || "").trim();
  var DEMO = !API_URL;
  var MEDS = window.SSBFARM_FEED_MEDS || []; // 內建備援，試算表有資料時會被取代
  var medsSource = "內建";
  var OPTIONS = normalizeOptions(null); // 內建備援，試算表有資料時取代
  var optionsSource = "內建";
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  };

  function toast(msg) {
    var t = $("toast"); t.textContent = msg; t.hidden = false;
    setTimeout(function () { t.hidden = true; }, 3000);
  }

  async function apiPost(action, payload) {
    var res = await fetch(API_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(Object.assign({ action: action }, payload)),
    });
    var data = await res.json();
    if (!data.ok) throw new Error(data.error || "發生錯誤，請稍後再試");
    return data;
  }

  function todayISO() {
    var now = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Taipei" }));
    return now.getFullYear() + "-" + String(now.getMonth() + 1).padStart(2, "0") +
      "-" + String(now.getDate()).padStart(2, "0");
  }

  function fillFarms(names) {
    var opts = names.map(function (n) {
      return '<option value="' + esc(n) + '">' + esc(n) + "</option>";
    }).join("");
    $("farmSelect").innerHTML = opts;
    $("adminFarm").innerHTML = '<option value="">全部場別</option>' + opts;
  }

  function showMedsSource() {
    var el = $("medSourceNote");
    if (el) el.textContent = "加藥資料來源：" + medsSource +
      (medsSource === "試算表"
        ? "（在「飼料記錄管理」加藥對照表改完，重新整理本頁就會更新）"
        : "（試算表加藥對照表尚無資料，先用網站內建版）");
  }

  // 加藥優先讀試算表「加藥對照表」（施慧情可自己改），讀不到才用內建 feed-meds.js
  async function loadMeds() {
    if (DEMO) { showMedsSource(); return; }
    try {
      var data = await apiPost("feedMeds", {});
      var rows = normalizeMedRows(data.meds || []);
      if (rows.length) { MEDS = rows; medsSource = "試算表"; }
    } catch (e) { /* 後端未更新或讀取失敗：維持內建加藥表 */ }
    showMedsSource();
    refresh();
  }

  function optionTags(list, selected, placeholder) {
    var items = list.slice();
    if (selected && items.indexOf(selected) === -1) items.push(selected);
    return (placeholder ? '<option value="">' + placeholder + "</option>" : "") +
      items.map(function (v) {
        return '<option value="' + esc(v) + '"' +
          (v === selected ? " selected" : "") + ">" + esc(v) + "</option>";
      }).join("");
  }

  function showOptionsSource() {
    var el = $("optionsSourceNote");
    if (el) el.textContent = "選項來源：" + optionsSource +
      (optionsSource === "試算表"
        ? "（料別／規格在「飼料記錄管理」訂料選項分頁改完，重新整理本頁就會更新）"
        : "（試算表訂料選項尚無資料，先用網站內建版）");
  }

  // 選項優先讀試算表「訂料選項」（施慧情可自己改），讀不到用內建預設
  async function loadOptions() {
    if (DEMO) { showOptionsSource(); return; }
    try {
      var data = await apiPost("feedOptions", {});
      var o = data.options || {};
      if ((o.feedTypes || []).length || (o.specs || []).length || (o.barns || []).length) {
        OPTIONS = normalizeOptions(data);
        optionsSource = "試算表";
        // 重建既有明細列與管理舍別選單，保留已選值
        Array.prototype.forEach.call(document.querySelectorAll(".feed-line"), function (div) {
          var feedType = div.querySelector(".line-feed-type").value;
          var spec = div.querySelector(".line-spec").value;
          div.querySelector(".line-feed-type").innerHTML = optionTags(OPTIONS.feedTypes, feedType, "請選擇");
          div.querySelector(".line-spec").innerHTML = optionTags(OPTIONS.specs, spec, "規格");
        });
        var adminBarn = $("adminBarn").value;
        $("adminBarn").innerHTML = '<option value="">全部舍別</option>' +
          OPTIONS.barns.map(function (b) {
            return '<option value="' + esc(b) + '"' +
              (b === adminBarn ? " selected" : "") + ">" + esc(b) + "</option>";
          }).join("");
      }
    } catch (e) { /* 後端未更新或讀取失敗：維持內建選項 */ }
    showOptionsSource();
    refresh();
  }

  async function loadFarms() {
    fillFarms(FALLBACK_FARMS);
    if (DEMO) return;
    try {
      var res = await fetch(API_URL + "?action=catalog");
      var data = await res.json();
      var names = (data.farms || []).map(function (f) { return f.name; });
      // 飼料場別含青山/寶田等不在器具清單的場，合併去重
      var merged = FALLBACK_FARMS.slice();
      names.forEach(function (n) { if (merged.indexOf(n) === -1) merged.push(n); });
      fillFarms(merged);
    } catch (e) { /* 用備援場別清單 */ }
  }

  function addLine(values) {
    values = values || {};
    var div = document.createElement("div");
    div.className = "feed-line";
    div.innerHTML =
      '<label>品名<input class="line-name" type="text" placeholder="例如：母前料" value="' + esc(values.name || "") + '"></label>' +
      '<label>批次<input class="line-batch" type="text" inputmode="numeric" maxlength="4" placeholder="沒有就空白" value="' + esc(values.batch || "") + '"></label>' +
      '<label>日齡<input class="line-age" type="text" readonly placeholder="自動算"></label>' +
      '<label>料別<select class="line-feed-type">' +
        optionTags(OPTIONS.feedTypes, values.feedType || "", "請選擇") + "</select>" +
        '<select class="line-spec" aria-label="規格">' +
        optionTags(OPTIONS.specs, values.spec || "", "規格") + "</select></label>" +
      '<label>數量（T，手打）<input class="line-qty" type="text" inputmode="decimal" placeholder="例如 2.5" value="' + esc(values.qtyT || "") + '"></label>' +
      '<label>加藥週<select class="line-med-week">' +
        optionTags(["第一週", "第二週", "第三週", "第四週"], values.medWeek || "", "—") + "</select></label>" +
      '<label>注意事項／下桶位置<input class="line-note" type="text" placeholder="例如：下母前桶、A、B桶各下1T" value="' + esc(values.note || "") + '"></label>' +
      '<button type="button" class="secondary-button remove-line">刪除</button>';
    div.querySelector(".remove-line").addEventListener("click", function () {
      div.remove(); refresh();
    });
    div.addEventListener("input", refresh);
    div.addEventListener("change", refresh);
    $("feedLines").appendChild(div);
    return div;
  }

  function readForm() {
    var deliveryDate = $("deliveryDate").value;
    var lines = Array.prototype.map.call(
      document.querySelectorAll(".feed-line"), function (div) {
        var batch = normalizeBatch(div.querySelector(".line-batch").value);
        return {
          name: div.querySelector(".line-name").value.trim(),
          batch: batch,
          age: calcAge(batch, deliveryDate),
          feedType: div.querySelector(".line-feed-type").value,
          spec: div.querySelector(".line-spec").value,
          qtyT: parseQty(div.querySelector(".line-qty").value),
          medWeek: div.querySelector(".line-med-week").value,
          medNote: div.querySelector(".line-med-week").value,
          note: div.querySelector(".line-note").value.trim(),
          _div: div,
        };
      }).filter(function (l) { return l.name || l.feedType || l.qtyT > 0; });
    return {
      farm: $("farmSelect").value,
      vendor: $("vendorSelect").value,
      orderDate: $("orderDate").value,
      deliveryDate: deliveryDate,
      staff1: "", phone1: "",
      staff2: "", phone2: "",
      medMode: $("medMode").value,
      lines: lines,
    };
  }

  function currentMeds(form, line) {
    if (templateType(form.vendor) !== "B") return { company: [], self: [] };
    if (form.medMode === "manual") {
      function parse(text) {
        return text.split("\n").map(function (s) { return s.trim(); })
          .filter(Boolean).map(function (s) {
            var m = /^(.*?)\s+([\d.]+)$/.exec(s);
            return m ? { name: m[1], dose: parseFloat(m[2]) } : { name: s, dose: "" };
          });
      }
      return { company: parse($("manualCompany").value), self: parse($("manualSelf").value) };
    }
    var l = line || form.lines[0] || {};
    return lookupMeds(MEDS, {
      vendor: form.vendor, age: l.age,
      feedName: (l.feedType || "") + (l.name || ""), week: l.medWeek,
    });
  }

  function renderPreview(form) {
    var html = "";
    if (templateType(form.vendor) === "A") {
      var title = form.vendor === "旭順" ? "旭順生科技有限公司-訂貨單" : "久毅-訂貨單";
      html = '<div class="order-form"><h3>' + esc(title) + "</h3><table>" +
        '<tr class="form-head"><td>飼料廠</td><td>' + esc(form.vendor) +
        '</td><td>客戶名稱</td><td colspan="6">' + esc(form.farm) + "</td></tr>" +
        "<tr><th>訂購日期</th><th>批次</th><th class=\"red\">日齡</th><th>品名</th>" +
        '<th class="red">貨品規格</th><th>訂購數量</th><th>到貨日期</th><th>加藥內容</th><th>注意事項</th></tr>' +
        form.lines.map(function (l) {
          return "<tr><td>" + esc(weekdayText(form.orderDate)) + "</td><td>" + esc(l.batch) +
            "</td><td>" + esc(l.age == null ? "" : l.age) + "</td><td>" + esc(l.name || l.feedType) +
            "</td><td>" + esc(l.spec) + "</td><td>" + esc(l.qtyT) + "T</td><td>" +
            esc(weekdayText(form.deliveryDate)) + "</td><td>" + esc(l.medNote) +
            "</td><td>" + esc(l.note) + "</td></tr>";
        }).join("") + "</table></div>";
    } else {
      var lineRows = form.lines.map(function (l) {
        return "<tr><td>" + esc(l.batch) + "</td><td>" + esc(l.age == null ? "" : l.age) +
          "</td><td>" + esc(l.feedType || l.name) + "</td><td>" + esc(l.spec) +
          "</td><td>" + esc(l.qtyT) + "T</td><td>" + esc(l.medWeek) +
          "</td><td>" + esc(l.note) + "</td></tr>";
      }).join("");
      var medSections = (form.medMode === "manual" ? [null] : form.lines).map(function (l) {
        var med = currentMeds(form, l || undefined);
        var maxRows = Math.max(med.company.length, med.self.length, 1);
        var rows = "";
        for (var i = 0; i < maxRows; i++) {
          var c = med.company[i] || {}, s2 = med.self[i] || {};
          rows += "<tr><td>" + esc(c.name || "") + "</td><td>" + esc(c.dose == null ? "" : c.dose) +
            "</td><td>" + esc(s2.name || "") + "</td><td>" + esc(s2.dose == null ? "" : s2.dose) + "</td></tr>";
        }
        var label = l ? "加藥（" + esc(l.feedType || l.name) +
          (l.batch ? "／批次" + esc(l.batch) : "") + "）" : "加藥";
        return '<tr class="med-head"><td colspan="4">' + label + "</td></tr>" +
          '<tr class="med-head"><td colspan="2">公司加</td><td colspan="2">自備加</td></tr>' + rows;
      }).join("");
      html = '<div class="order-form"><h3>' + esc(form.vendor) + "訂貨單</h3><table>" +
        "<tr><td>場別</td><td>" + esc(form.farm) + "</td><td>飼料廠</td><td>" + esc(form.vendor) + "</td></tr>" +
        "<tr><td>訂料日期</td><td>" + esc(weekdayText(form.orderDate)) + "</td><td>到料日期</td><td>" + esc(weekdayText(form.deliveryDate)) + "</td></tr>" +
        "</table><table>" +
        "<tr><th>批次</th><th>日齡</th><th>料別</th><th>規格</th><th>數量</th><th>加藥週</th><th>備註</th></tr>" +
        lineRows + "</table><table>" + medSections + "</table></div>";
    }
    $("orderPreview").innerHTML = html;
  }

  function refresh() {
    var form = readForm();
    form.lines.forEach(function (l) {
      l._div.querySelector(".line-age").value = l.age == null ? "" : l.age;
    });
    $("manualMeds").hidden = !(templateType(form.vendor) === "B" && form.medMode === "manual");
    renderPreview(form);
  }

  function buildRecords(form) {
    return form.lines.map(function (l) {
      var inferred = inferBarn(l);
      var barn = inferred.barn || "";
      var summary = templateType(form.vendor) === "B"
        ? medSummary(currentMeds(form, l)) : "";
      return {
        orderDate: form.orderDate, deliveryDate: form.deliveryDate,
        farm: form.farm, barn: barn,
        stage: inferred.stage || stageOfBarn(barn),
        vendor: form.vendor, batch: l.batch, age: l.age,
        feedName: l.name || l.feedType, spec: l.spec, qtyT: l.qtyT,
        kg: Math.round(l.qtyT * 1000),
        amount: "", invoiceNo: "",
        medSummary: summary || l.medWeek, note: l.note,
        staff: [form.staff1, form.staff2].filter(Boolean).join("、"),
      };
    });
  }

  function validate(form) {
    if (!form.farm) return "請選擇場別";
    if (!form.orderDate || !form.deliveryDate) return "請填訂購日期與到貨日期";
    if (!form.lines.length) return "請至少填一種料";
    for (var i = 0; i < form.lines.length; i++) {
      var l = form.lines[i];
      if (l.batch && !/^\d{4}$/.test(l.batch)) {
        return "批次請填四碼，例如 1225（產房料沒有批次可空白）";
      }
      if (!(l.name || l.feedType) || !(l.qtyT > 0)) {
        return "飼料明細每一列都要填品名／料別和數量";
      }
    }
    return "";
  }

  async function save(force) {
    var form = readForm();
    var err = validate(form);
    $("formError").hidden = !err;
    $("formError").textContent = err;
    if (err) return;
    var records = buildRecords(form);
    try {
      if (DEMO) {
        var existing = JSON.parse(localStorage.getItem("ssbfarm_feed_records") || "[]");
        var dup = findDuplicates(records, existing);
        if (dup.length && !force) {
          if (confirm("這筆好像存過了（同日期/場別/飼料廠/批次/品名/數量），確定要再存一次嗎？")) {
            return save(true);
          }
          return;
        }
        localStorage.setItem("ssbfarm_feed_records",
          JSON.stringify(existing.concat(records)));
        $("saveResult").textContent = "展示模式：已存 " + records.length +
          " 列到這台裝置（正式版會寫入 Google Sheet 飼料進貨記錄）。";
        toast("已存入（展示模式）");
        return;
      }
      var data = await apiPost("saveFeedOrder", { records: records, force: !!force });
      if (data.duplicate && !force) {
        if (confirm("這筆好像存過了（同日期/場別/飼料廠/批次/品名/數量），確定要再存一次嗎？")) {
          return save(true);
        }
        return;
      }
      $("saveResult").textContent = "已存入飼料進貨記錄 " + data.saved +
        " 列。金額和發票號碼到貨後在管理區補填。";
      toast("已存入飼料進貨記錄");
    } catch (e) {
      $("formError").hidden = false;
      $("formError").textContent = "存入失敗：" + e.message;
    }
  }

  // ---------- 管理 ----------
  function adminToken() { return sessionStorage.getItem("ssbfarm_admin_token") || ""; }

  async function loadRecords() {
    var month = $("adminMonth").value;
    var farm = $("adminFarm").value, barn = $("adminBarn").value;
    var records;
    if (DEMO) {
      records = JSON.parse(localStorage.getItem("ssbfarm_feed_records") || "[]")
        .map(function (r, i) { return Object.assign({ row: i + 2 }, r); });
    } else {
      var data = await apiPost("feedRecords", { token: adminToken(), month: month });
      records = data.records || [];
    }
    records = records.filter(function (r) {
      return (!month || String(r.deliveryDate).slice(0, 7) === month) &&
        (!farm || r.farm === farm) && (!barn || r.barn === barn);
    });
    // 月別彙總（場別 x 舍別）
    var groups = {};
    records.forEach(function (r) {
      var key = r.farm + "｜" + r.barn + "（" + (r.stage || "") + "）";
      groups[key] = groups[key] || { kg: 0, amount: 0, count: 0 };
      groups[key].kg += Number(r.kg) || 0;
      groups[key].amount += Number(r.amount) || 0;
      groups[key].count += 1;
    });
    $("feedSummary").innerHTML = "<h3>月別彙總（進貨）</h3>" +
      (Object.keys(groups).length
        ? '<table class="records-table"><tr><th>場別｜舍別</th><th>筆數</th><th>進貨kg</th><th>金額</th></tr>' +
          Object.keys(groups).map(function (k) {
            var g = groups[k];
            return "<tr><td>" + esc(k) + "</td><td>" + g.count + "</td><td>" +
              g.kg.toLocaleString() + "</td><td>" + g.amount.toLocaleString() + "</td></tr>";
          }).join("") + "</table>"
        : '<p class="hint">這個月份還沒有記錄。</p>');
    $("feedRecordsList").innerHTML = records.length
      ? '<table class="records-table"><tr><th>到貨</th><th>場別/舍別</th><th>飼料廠</th>' +
        "<th>批次/日齡</th><th>品名</th><th>數量</th><th>金額（補填）</th><th>發票/送貨單號</th><th></th></tr>" +
        records.map(function (r) {
          return "<tr data-row=\"" + r.row + "\"><td>" + esc(r.deliveryDate) + "</td><td>" +
            esc(r.farm) + "／" + esc(r.barn) + "</td><td>" + esc(r.vendor) + "</td><td>" +
            esc(normalizeBatch(r.batch)) + (normalizeBatch(r.batch) || r.age != null ? "／" : "") + esc(r.age == null ? "" : r.age) + "</td><td>" + esc(r.feedName) +
            "</td><td>" + esc(r.qtyT) + "T</td>" +
            '<td><input class="rec-amount" type="number" min="0" value="' + esc(r.amount || "") + '"></td>' +
            '<td><input class="rec-invoice" type="text" value="' + esc(r.invoiceNo || "") + '"></td>' +
            '<td><button type="button" class="secondary-button rec-save">儲存</button></td></tr>';
        }).join("") + "</table>"
      : "";
    Array.prototype.forEach.call(document.querySelectorAll(".rec-save"), function (btn) {
      btn.addEventListener("click", async function () {
        var tr = btn.closest("tr");
        var payload = {
          token: adminToken(), row: +tr.dataset.row,
          amount: tr.querySelector(".rec-amount").value,
          invoiceNo: tr.querySelector(".rec-invoice").value.trim(),
        };
        try {
          if (DEMO) {
            var all = JSON.parse(localStorage.getItem("ssbfarm_feed_records") || "[]");
            if (all[payload.row - 2]) {
              all[payload.row - 2].amount = payload.amount;
              all[payload.row - 2].invoiceNo = payload.invoiceNo;
              localStorage.setItem("ssbfarm_feed_records", JSON.stringify(all));
            }
          } else {
            await apiPost("updateFeedRecord", payload);
          }
          toast("已儲存");
          loadRecords();
        } catch (e) { toast("儲存失敗：" + e.message); }
      });
    });
  }

  // ---------- 初始化 ----------
  if (DEMO) {
    $("feedBanner").hidden = false;
    $("feedBanner").innerHTML = '<div class="demo"><strong>展示模式：</strong>' +
      "訂貨單與自動加藥可正常使用，存入的記錄只存在這台裝置，不會寫進 Google Sheet。</div>";
  }
  $("orderDate").value = todayISO();
  $("deliveryDate").value = todayISO();
  $("adminMonth").value = todayISO().slice(0, 7);
  addLine();
  loadFarms().then(refresh);
  loadMeds();
  loadOptions();
  ["farmSelect", "vendorSelect", "orderDate", "deliveryDate",
   "medMode", "manualCompany", "manualSelf"].forEach(function (id) {
    $(id).addEventListener("input", refresh);
    $(id).addEventListener("change", refresh);
  });
  $("addLineButton").addEventListener("click", function () { addLine(); refresh(); });
  $("previewButton").addEventListener("click", refresh);
  $("printButton").addEventListener("click", function () { refresh(); window.print(); });
  $("saveButton").addEventListener("click", function () { save(false); });
  $("adminLoginForm").addEventListener("submit", async function (e) {
    e.preventDefault();
    try {
      if (!DEMO) {
        var data = await apiPost("adminLogin", { password: $("adminPassword").value });
        sessionStorage.setItem("ssbfarm_admin_token", data.token);
      }
      $("adminLoginForm").hidden = true;
      $("adminPanel").hidden = false;
      loadRecords();
    } catch (err) {
      $("adminLoginError").hidden = false;
      $("adminLoginError").textContent = err.message;
    }
  });
  $("loadRecordsButton").addEventListener("click", loadRecords);
})();
