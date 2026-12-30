// ============================================================
// SSBfarm 網站設定
// ------------------------------------------------------------
// API_URL：Google Apps Script 部署後取得的網址（結尾是 /exec）。
//   部署步驟見 README.md「步驟二：部署 Google Apps Script 後端」。
//   例：API_URL: "https://script.google.com/macros/s/AKfyc.../exec"
//
// ★ 現在是空的 = 展示模式：只能看商品、試購物車，
//   送出的訂單「不會」寫進 Google Sheet。
//   正式上線前一定要把 Apps Script 網址貼進來。
// ============================================================
window.SSBFARM_CONFIG = {
  API_URL: "https://script.google.com/macros/s/AKfycbyocOCE4mv_4Z2nSfkHHtJ5sC3qKy0tRc2YWcMmeIz_J1_rHeKitTDz6X_wjeBHx6-5/exec",
  SITE_NAME: "SSBfarm 畜牧器具訂購",
};
