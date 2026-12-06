# FR-20261206 公開版去敏感化

## 1. 改了什麼
- 移除內部進度文件 `WIP_STATUS.md`（含正式站網址、部署狀態與個人分享短連結）。
- `server.mjs`：`PUBLIC_URL` 預設值由業主正式網域改為 `http://localhost:<PORT>`。
- `docker-compose.yml`：主機對外連接埠改由 `HOST_PORT` 環境變數提供（預設 3000）。
- `.env.example`、`tg-bot/.env.example`：只留變數名與說明，網址改為 example 佔位字，token 留空。
- `README.md` 改寫為英文為主、附繁體中文段落；移除正式網域、反向代理內部 IP 與連接埠等部署細節。
- `tg-bot/README.md`：移除本機家目錄路徑。
- `.gitignore` 補上 *.db、*.sqlite、快取與建置產物；新增 `LICENSE`（MIT）。

## 2. 為什麼要改
準備以全新歷史公開成 `rabbitvillage/polymarket-ticket-wallet-clean`，不可帶出內部網域、主機位址、本機路徑與營運狀態。

## 3. 修改前行為
未設定 `PUBLIC_URL` 時，webhook 與 Mini App 連結會指向業主正式網域；docker-compose 固定對外連接埠。

## 4. 修改後行為
未設定 `PUBLIC_URL` 時指向本機 `http://localhost:<PORT>`（只適合本機測試）；正式部署必須自行設定 `PUBLIC_URL`。對外連接埠可用 `HOST_PORT` 調整。其餘功能不變。

## 5. 影響檔案
`server.mjs`、`docker-compose.yml`、`.env.example`、`tg-bot/.env.example`、`README.md`、`tg-bot/README.md`、`.gitignore`、`LICENSE`、`Docs/FR/FR-20261206-public-sanitize.md`；移除 `WIP_STATUS.md`。

## 6. 是否影響交易、下單、風控或資料判斷
不影響。本專案只讀取 Polymarket 公開資料，沒有下單或資金操作；小票解析與驗證邏輯未改動。
