// 資優水電班 客戶簽名頁
// 由 QR Code 連結開啟：sign.html?wo=<工單編號>&t=<簽名Token>
// 顯示工單內容（不顯示金額、無保固欄位），客戶簽名＋勾選確認後送回後端。
// 無參數或 config.js API_URL 空白時為範例模式。
(function () {
  "use strict";

  // ---------- 純邏輯（可測試） ----------
  function parseParams(search) {
    var params = {};
    String(search || "").replace(/^\?/, "").split("&").forEach(function (pair) {
      if (!pair) return;
      var i = pair.indexOf("=");
      var k = i >= 0 ? pair.slice(0, i) : pair;
      var v = i >= 0 ? pair.slice(i + 1) : "";
      try { params[decodeURIComponent(k)] = decodeURIComponent(v.replace(/\+/g, " ")); }
      catch (e) { params[k] = v; }
    });
    return { wo: String(params.wo || "").trim(), token: String(params.t || "").trim() };
  }

  // 送出條件：已簽名（畫布有筆畫）＋已勾選確認＋尚未送出/未簽過
  function canSubmit(state) {
    return !!(state && state.hasSignature && state.confirmed &&
      !state.submitting && !state.alreadySigned);
  }

  var DEMO_ORDER = {
    id: "範例工單-001",
    date: "2026-12-31",
    site: "範例場別（客戶）",
    arriveTime: "09:00",
    leaveTime: "10:30",
    items: "更換配電箱無熔絲開關、檢查線路",
    worker: "範例師傅",
    signed: false,
    signedAt: "",
  };

  var logic = { parseParams: parseParams, canSubmit: canSubmit, DEMO_ORDER: DEMO_ORDER };
  if (typeof module !== "undefined") { module.exports = logic; }
  if (typeof document === "undefined") return;

  // ---------- 畫面 ----------
  var config = window.SSBFARM_CONFIG || {};
  var API_URL = String(config.API_URL || "").trim();
  var params = parseParams(window.location.search);
  var DEMO = !API_URL || !params.wo || !params.token;
  var state = { hasSignature: false, confirmed: false, submitting: false, alreadySigned: false };
  var $ = function (id) { return document.getElementById(id); };

  function show(id, on) { $(id).hidden = !on; }
  function fail(msg) {
    show("loadingNote", false);
    var el = $("errorNote");
    el.textContent = msg;
    el.hidden = false;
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

  function renderOrder(wo) {
    $("woId").textContent = wo.id || "—";
    $("woDate").textContent = wo.date || "—";
    $("woSite").textContent = wo.site || "—";
    $("woArrive").textContent = wo.arriveTime || "—";
    $("woLeave").textContent = wo.leaveTime || "—";
    $("woWorker").textContent = wo.worker || "—";
    $("woItems").textContent = wo.items || "—";
    show("loadingNote", false);
    show("workOrderCard", true);
    if (wo.signed) {
      state.alreadySigned = true;
      if (wo.signedAt) {
        $("signedText").textContent =
          "這張工單已於 " + wo.signedAt + " 完成簽名，不可重簽。如有問題請聯絡施工人員。";
      }
      show("signedCard", true);
      show("signCard", false);
    } else {
      show("signCard", true);
      initCanvas();
    }
    refreshSubmit();
  }

  // ---------- 簽名畫布 ----------
  var canvas, ctx, drawing = false, last = null;
  function initCanvas() {
    canvas = $("signCanvas");
    ctx = canvas.getContext("2d");
    ctx.lineWidth = 3;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.strokeStyle = "#1f2937";
    function pos(e) {
      var r = canvas.getBoundingClientRect();
      var src = e.touches && e.touches[0] ? e.touches[0] : e;
      return {
        x: (src.clientX - r.left) * (canvas.width / r.width),
        y: (src.clientY - r.top) * (canvas.height / r.height),
      };
    }
    function start(e) {
      e.preventDefault();
      drawing = true;
      last = pos(e);
      ctx.beginPath();
      ctx.moveTo(last.x, last.y);
      ctx.lineTo(last.x + 0.1, last.y + 0.1);
      ctx.stroke();
      state.hasSignature = true;
      refreshSubmit();
    }
    function move(e) {
      if (!drawing) return;
      e.preventDefault();
      var p = pos(e);
      ctx.beginPath();
      ctx.moveTo(last.x, last.y);
      ctx.lineTo(p.x, p.y);
      ctx.stroke();
      last = p;
    }
    function end() { drawing = false; last = null; }
    canvas.addEventListener("mousedown", start);
    canvas.addEventListener("mousemove", move);
    window.addEventListener("mouseup", end);
    canvas.addEventListener("touchstart", start, { passive: false });
    canvas.addEventListener("touchmove", move, { passive: false });
    canvas.addEventListener("touchend", end);
    $("clearBtn").addEventListener("click", function () {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      state.hasSignature = false;
      refreshSubmit();
    });
  }

  function refreshSubmit() {
    $("submitBtn").disabled = !canSubmit(state);
  }

  $("confirmCheck").addEventListener("change", function () {
    state.confirmed = this.checked;
    refreshSubmit();
  });

  $("submitBtn").addEventListener("click", async function () {
    if (!canSubmit(state)) return;
    state.submitting = true;
    refreshSubmit();
    var note = $("submitNote");
    note.hidden = true;
    try {
      var signedAt;
      if (DEMO) {
        signedAt = new Date().toLocaleString("zh-TW", { timeZone: "Asia/Taipei", hour12: false });
      } else {
        var data = await apiPost("signWorkOrder", {
          wo: params.wo,
          token: params.token,
          signature: canvas.toDataURL("image/png"),
        });
        signedAt = data.signedAt || "";
      }
      show("signCard", false);
      $("successText").textContent =
        "工單 " + $("woId").textContent + " 已於 " + signedAt + " 簽名完成，感謝您的確認。" +
        (DEMO ? "（範例模式，未實際保存）" : "");
      show("successCard", true);
    } catch (err) {
      state.submitting = false;
      refreshSubmit();
      note.textContent = String(err && err.message || err);
      note.hidden = false;
    }
  });

  // ---------- 載入工單 ----------
  (async function load() {
    if (DEMO) {
      show("demoNote", true);
      renderOrder(DEMO_ORDER);
      return;
    }
    try {
      var data = await apiPost("getWorkOrder", { wo: params.wo, token: params.token });
      renderOrder(data.workOrder || {});
    } catch (err) {
      fail(String(err && err.message || err) + "。請確認 QR Code 是否正確，或聯絡施工人員。");
    }
  })();
})();
