# 找到彼此

進入同一個「房間」的人，用手機瀏覽器就能看到彼此的方位和距離。不必安裝 App，也不必登入。

## 運作方式

- `public/`：網頁。方位、距離和誤差都在手機上計算（`geo.js`）。
- `src/worker.js`：Cloudflare Worker 加 Durable Object。每個房間是一個 Durable Object，只負責轉送位置。
- 房間代碼是隨機 8 碼。**有連結的人就能進房間**，所以連結和 QR code 只給要找的人。
- `public/vendor/qrcode.js`：[qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) 2.0.4（MIT），QR code 在手機上產生，不會把連結送到別的服務。

### 位置有多可信

| 情況 | 顯示 |
| --- | --- |
| 雙方位置都在 15 秒內 | 箭頭和「約 N 公尺」 |
| 任一方超過 15 秒沒更新 | 變灰，改成扇形和距離範圍。誤差以步行每分鐘 80 公尺擴大 |
| 誤差範圍大過距離 | 不給方向，只說在幾公尺內 |
| 有人的定位誤差超過 50 公尺 | 標出是誰、誤差多少；方向和距離也改成範圍 |

誤差是裝置自己回報的。筆電多半靠 Wi-Fi 估計位置，可能差到幾百公尺，回報的誤差也可能偏小。

對方若在開車或搭車，實際移動會超過這個範圍。

### 「我在這裡」

離得很近時 GPS 分不出方向，可以請對方的手機發光發聲（或讓自己的手機這樣做）：螢幕每秒閃 1 次、發出聲音、震動，30 秒後自動停止。別人叫起來的，房間裡的人都能遠端停止；自己按的只有自己能停。背面 LED 要透過相機開啟，所以會詢問相機權限；不支援或沒有允許時，螢幕和聲音照常。對方的網頁必須開著。

### 隱私

位置不寫入資料庫。斷線的人，最後位置會留在記憶體最多 30 分鐘，讓其他人知道他最後在哪。按「離開」會立刻移除。

## 在本機執行

需要 Node.js 22 以上。

```
npm install
npm run dev      # http://localhost:8787，只有這台電腦能用
npm run trial    # 另外產生一個臨時的公開 HTTPS 網址，手機也能連
npm test         # 要先在另一個視窗執行 npm run dev
```

手機瀏覽器只在 HTTPS 網頁提供定位，所以用 `http://電腦的IP` 開啟時不會有位置。

## 上線到 Cloudflare（免費方案）

**用指令：** `npx wrangler login`，再 `npm run deploy`。完成後會顯示 `https://find-room.<你的帳號>.workers.dev`。

**連 GitHub 自動上線：** 在 Cloudflare 的 Workers & Pages 匯入這個 repository，部署指令填 `npx wrangler deploy`。之後每次推送都會更新。

## 已知限制

- 鎖螢幕或切到別的 App 後，手機會停止更新位置，這是瀏覽器的限制。
- 指南針指的是磁北，附近有金屬或磁鐵時會偏。電腦通常沒有指南針，圖的上方固定是北方。
- Brave（Android）預設封鎖動作感應器，圖不會跟著手機轉。要到「設定 → 網站設定 → 動作感應器」開啟。
- 一個房間最多 30 人。

## 授權

[GPL-3.0](LICENSE)。`public/vendor/qrcode.js` 另採 MIT 授權。
