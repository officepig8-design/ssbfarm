# SSBfarm 畜牧器具訂購網站（GitHub 版）

這是訂購網站搬到 GitHub 的版本，目標網址是 **https://ssbfarm.com**，
網址短、不會顯示其他平台的名稱或 logo。

## 架構（一分鐘看懂）

```
同事手機 ──▶ ssbfarm.com（GitHub Pages，免費放網站畫面）
                    │
                    ▼
             Google Apps Script（免費小程式，負責接訂單、檢查管理者密碼）
                    │
                    ▼
             Google Sheet「畜牧器具訂購管理」（商品清單＋訂單明細，跟現在同一份）
```

- 商品、場別、訂單都在原本的 Google Sheet，不用重新建。
- 你在試算表改商品（上下架、改名、貼照片連結），網站重新整理就會看到。
- 同事送出的訂單會自動寫進「訂單明細」，狀態先是「待彙總」。

## 檔案說明

| 檔案 | 用途 |
|---|---|
| `index.html`、`styles.css`、`app.js` | 網站畫面與功能 |
| `config.js` | 設定檔，正式上線前要把 Apps Script 網址貼進 `API_URL` |
| `catalog-fallback.js` | 展示模式用的備援商品資料（265 項、12 場） |
| `logo.svg`、`favicon.svg` | SSBfarm 標誌 |
| `CNAME` | 自訂網域設定（內容是 `ssbfarm.com`，買網域後才上傳，見步驟三） |
| `.nojekyll` | 讓 GitHub Pages 直接照原樣發布檔案 |
| `apps-script/Code.gs` | 貼到 Google Apps Script 的後端程式 |
| `tests/verify.mjs` | 驗證腳本（給維護的人用） |

---

## 步驟一：先用 GitHub 免費網址測試（不用買網域）

你的 GitHub 帳號是 **officepig8-design**。先用免費網址把網站跑起來、測好，再買網域。

1. 登入 GitHub → 右上角「＋」→ **New repository**
2. Repository name 填 `ssbfarm`，選 **Public**，按 **Create repository**
   - 免費 GitHub Pages 要用公開專案；程式碼別人看得到沒關係，
     因為密碼不在程式碼裡（密碼放在 Google 那邊，見步驟二）。
3. 在新專案頁面按 **uploading an existing file**，把這個資料夾裡的檔案拖進去上傳：
   - 上傳：`index.html`、`styles.css`、`app.js`、`config.js`、`catalog-fallback.js`、
     `logo.svg`、`favicon.svg`、`.nojekyll`（還有 `README.md`、`apps-script/`、`tests/`、`tools/` 可上可不上）
   - **先不要上傳 `CNAME`**：它會讓網站跳去 ssbfarm.com，網域還沒買會打不開。
     等步驟三買好網域再補上傳。
4. 專案頁面 → **Settings** → 左側 **Pages**
   - Source 選 **Deploy from a branch**，Branch 選 `main`、資料夾選 `/ (root)`，按 **Save**
5. 等 1～2 分鐘，重新整理 Pages 設定頁，會出現你的免費網址：
   **https://officepig8-design.github.io/ssbfarm/**
6. 打開網址：這時 `config.js` 的 `API_URL` 還是空的，所以是**展示模式**——
   可以看 265 項商品、試購物車和選單位，但送出的訂單**不會**寫進 Google Sheet，
   畫面上方會有橘色提醒。先確認畫面和操作都 OK，再做步驟二。

## 步驟二：部署 Google Apps Script 後端（接上試算表）

> 建議先練習一次：把「畜牧器具訂購管理」試算表「檔案 → 建立副本」，
> 在副本上做完這一步、試訂成功後，再對正式試算表做一次。
> 用副本練習時，要把 `Code.gs` 第一行的 `SPREADSHEET_ID` 改成副本的 ID
> （試算表網址 `/d/` 和 `/edit` 中間那一串）。

1. 開啟 Google Sheet「畜牧器具訂購管理」→ 上方選單 **擴充功能 → Apps Script**
2. 把編輯器裡原本的程式全部刪掉，貼上 `apps-script/Code.gs` 的全部內容，按儲存（磁片圖示）
3. 左側齒輪 **專案設定** → 往下找 **指令碼屬性** → **新增指令碼屬性**，加兩筆：
   - 屬性 `ADMIN_PASSWORD`，值填你自己想的管理者密碼（進網站管理頁用的，不要告訴同事）
   - 屬性 `TOKEN_SECRET`，值填一串很長的隨機文字（例如把鍵盤亂打 40 個字元，之後不用記）
   - 按 **儲存指令碼屬性**
4. 回到編輯器（左側 `<>` 圖示），上方函式選單選 **setup**，按 **執行**
   - 第一次會要求授權：選你的 Google 帳號 →「進階」→「前往（專案名稱）」→ 允許
   - 執行成功後，試算表會多一個「設定」分頁，「訂單明細」會多一欄「訂單存取碼」，這是正常的
5. 右上角 **部署 → 新增部署作業** → 齒輪選 **網頁應用程式**
   - 說明隨意填（例如 `ssbfarm v1`）
   - **執行身分：我**
   - **誰可以存取：任何人**
   - 按 **部署**，複製產生的網址（結尾是 `/exec`）
6. 回到 GitHub 專案，點開 `config.js` → 鉛筆圖示編輯 →
   把 `API_URL: ""` 改成 `API_URL: "你剛複製的 /exec 網址"` → **Commit changes**
7. 等 1 分鐘，重新打開 https://officepig8-design.github.io/ssbfarm/
   橘色「展示模式」提醒消失，就代表接上試算表了。

> 之後如果改了 `Code.gs`，要重新部署才會生效：
> **部署 → 管理部署作業 → 鉛筆圖示 → 版本選「新版本」→ 部署**（網址不變，不用改 config.js）。

## 步驟三：買 ssbfarm.com 並綁定（測試成功後再做）

1. 到網域註冊商（例如 Porkbun、Cloudflare、Gandi）購買 **ssbfarm.com**
   （2026-12-30 查詢約每年 11.81 美元，以結帳頁為準；建議開啟自動續約）
2. 在註冊商的 DNS 設定新增以下紀錄：

   | 類型 | 名稱 | 值 |
   |---|---|---|
   | A | `@` | `185.199.108.153` |
   | A | `@` | `185.199.109.153` |
   | A | `@` | `185.199.110.153` |
   | A | `@` | `185.199.111.153` |
   | CNAME | `www` | `officepig8-design.github.io` |

   （這是 GitHub Pages 官方公布的 IP；設定前可再到 GitHub 文件確認一次有沒有變。）
3. 回到 GitHub 專案，把 `CNAME` 檔案上傳（內容就是 `ssbfarm.com` 一行）
4. 專案 **Settings → Pages → Custom domain** 填 `ssbfarm.com`，按 **Save**
5. 等 DNS 生效（幾分鐘到幾小時），勾選 **Enforce HTTPS**
6. 打開 https://ssbfarm.com 確認正常，`www.ssbfarm.com` 也會自動跳過來

完成後，同事只要記 **ssbfarm.com** 就好。

## 正式上線前測試清單

用免費網址或 ssbfarm.com 都可以，逐項打勾：

- [ ] 商品有 265 項、分類和搜尋正常
- [ ] 商品可以選單位，能直接訂「1箱」
- [ ] 低於最低購買量會被擋下（例如子母授精管訂 3 支）
- [ ] 選場別、填姓名、送出訂單 → Google Sheet「訂單明細」出現新的一列，狀態「待彙總」
- [ ] 「我的訂單」看得到剛送出的訂單，可以取消
- [ ] 管理頁用密碼登入 → 看得到訂單 →「複製廠商清單」貼到 LINE 格式正確
- [ ] 傳給廠商後按「全部標記已傳廠商」→ 狀態變成「已傳廠商」
- [ ] 再複製一次廠商清單，不會把已傳過的訂單重複複製（預設只複製待彙總）
- [ ] 管理頁改訂購月份／截止說明／暫停接單 → 商品頁有跟著變
- [ ] 手機打開排版正常

測試訂單記得在試算表「訂單明細」把那幾列刪掉，或在管理頁把狀態改成「已取消」。

## 日常使用

- **每月訂購**：管理頁設定訂購月份和截止說明、勾選「開放訂購」→ 把 ssbfarm.com 傳到 LINE 群組
- **彙總傳廠商**：截止後進管理頁 →「複製廠商清單」→ 貼給廠商 → 按「全部標記已傳廠商」
- **改商品**：直接改 Google Sheet「商品清單」；下架就把「上架狀態」改成「下架」
- **加照片**：把公開照片連結（或 Google Drive 分享連結）貼到「商品清單」的「照片連結」欄
- **改場別**：改 Google Sheet「場別」分頁

## 如果出問題（退回舊版）

- 舊的 Muse 版網站先不要刪；GitHub 版有問題時，把舊連結傳給同事就能繼續訂購，
  商品和訂單都在同一份 Google Sheet，不會遺失。
- 網域出問題時，在 GitHub **Settings → Pages** 把 Custom domain 清空，
  免費網址 https://officepig8-design.github.io/ssbfarm/ 還能用。
- 訂單送不出去時，先確認 Apps Script 部署的「誰可以存取」是「任何人」，
  以及 `config.js` 裡的網址結尾是 `/exec`（不是 `/dev`）。

## 安全與限制（知道就好）

- 網站不用登入就能下單（跟現在一樣，靠選場別＋填姓名），知道網址的人都能訂；
  管理頁有密碼保護，密碼只存在 Google 指令碼屬性裡，不在 GitHub 上。
- Google Apps Script 是免費服務，送出訂單會比一般網站慢一點（約 1～3 秒），
  每月訂購這種用量完全夠用。
- 「我的訂單」是記在同事自己的手機瀏覽器裡；換手機或清除瀏覽器資料後看不到舊訂單，
  需要時你從試算表或管理頁幫忙查。
- 試算表本身不要公開分享；網站是透過 Apps Script 以你的身分讀寫，
  同事不需要、也拿不到試算表權限。

## 給維護的人

```bash
node tests/verify.mjs          # 語法、資料筆數、單位邏輯、本機 HTTP 檢查
python3 tools/build_catalog_fallback.py   # 重新產生展示用商品資料
```
