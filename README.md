# Polymarket Ticket Wallet

A Telegram Bot + Telegram Mini App for collecting Polymarket share-link "tickets" (bet slips).
Users paste a `https://polymarket.com/share/...` (or `/r/...` short link) to the bot, and the
server decodes the share payload, enriches it with public Polymarket market data, and shows every
ticket as a card in a wallet-style Mini App. Read-only: it never places orders or touches funds.

## Features

- Decode Polymarket share payloads (wallet, market slug, outcome, stake, potential payout, average price)
- Resolve `/r/...` short links, including multi-leg "combo" tickets
- Enrich with the public Polymarket Gamma API (title, image, price, status)
- Check the public Polymarket Data API for matching positions ("verified" / "position not found")
- Render ticket images (JPG via `sharp`) that can be sent back into Telegram
- Per-user storage keyed by Telegram user id (JSON files under `DATA_DIR`)

## Architecture

```text
server.mjs          HTTP server, Telegram webhook, Polymarket parser, image renderer
index.html          Telegram Mini App shell
app.js              Mini App frontend logic
styles.css          Ticket wallet UI
Dockerfile          Container image (node:20-alpine + CJK fonts)
docker-compose.yml  Single-container deployment
data/               Runtime JSON storage (created at runtime, git-ignored)
tg-bot/             Legacy prototype: screenshot-upload bot using long polling (not used by Docker)
```

## Setup

Requirements: Node.js 20+ (or Docker), a Telegram bot token from `@BotFather`, and a public
HTTPS URL that forwards to the server (for the webhook and the Mini App).

```bash
cp .env.example .env   # then fill in the values
npm ci
npm start
```

With Docker:

```bash
docker compose up -d --build
```

Put any HTTPS reverse proxy in front of `HOST_PORT` and point `PUBLIC_URL` at it.
On startup the server calls `setWebhook` (`$PUBLIC_URL/api/telegram/webhook`) and
`setChatMenuButton`. To register a Main Mini App, configure `$PUBLIC_URL/app` in `@BotFather`
(`/mybots` -> Bot Settings -> Configure Mini App).

Health check: `GET /api/health`.

## Environment variables

| Variable | Required | Description |
| --- | --- | --- |
| `BOT_TOKEN` | yes (for Telegram) | Bot token from `@BotFather` |
| `PUBLIC_URL` | yes (for Telegram) | Public HTTPS base URL of this server |
| `PORT` | no | Listen port, default `3000` |
| `HOST_PORT` | no | Host port published by docker-compose, default `3000` |
| `DATA_DIR` | no | Storage directory, default `./data` |
| `WEBHOOK_SECRET` | recommended | Secret token checked on each webhook call |
| `SET_WEBHOOK` | no | Register the webhook at startup, default `true` |
| `SET_MENU_BUTTON` | no | Set the chat menu button at startup, default `true` |
| `ALLOW_DEV_AUTH` | no | Local testing only: trust the `x-dev-user-id` header |
| `POLYMARKET_GAMMA_API` | no | Override Gamma API base URL |
| `POLYMARKET_DATA_API` | no | Override Data API base URL |

## Local testing without Telegram

```bash
PORT=3015 DATA_DIR=./tmp-data ALLOW_DEV_AUTH=true SET_WEBHOOK=false SET_MENU_BUTTON=false node server.mjs

curl -X POST http://localhost:3015/api/tickets/import \
  -H 'content-type: application/json' \
  -H 'x-dev-user-id: 123456' \
  --data '{"url":"https://polymarket.com/share/..."}'
```

Syntax check: `npm run check`.

## License

MIT, see [LICENSE](LICENSE).

---

## 繁體中文說明

Polymarket 小票票夾：Telegram Bot『聊天機器人』加 Mini App『Telegram 內嵌網頁』，用來收藏 Polymarket
分享連結小票。把 `polymarket.com/share/...` 或 `/r/...` 短連結貼給 bot，伺服器會解碼內容、向 Polymarket
公開 API 補上市場資訊與持倉驗證，然後在 Mini App 以票夾卡片顯示。本專案只讀公開資料，不會下單、不碰資金。

安裝：複製 `.env.example` 為 `.env`，填入 BotFather 取得的 token 與自己的公開網址 `PUBLIC_URL`，
再用 `npm start` 或 `docker compose up -d --build` 啟動。環境變數說明見上方表格。
