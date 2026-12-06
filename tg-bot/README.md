# Polymarket 小票收藏 Telegram Bot

這個 Bot 讓使用者在 Telegram 裡直接上傳 Polymarket 小票截圖，系統會依照 Telegram UID 分開收藏。

## 功能

- 傳照片或圖片文件給 Bot，自動存到該使用者 UID
- 本機保存原圖：`data/uploads/<UID>/`
- 本機保存索引：`data/users/<UID>.json`
- 支援 caption 作為標題/備註
- 自動抓 caption 裡的 `#tag` 和第一個網址
- 支援 `/tickets`、`/show <ID>`、`/delete <ID>`、`/stats`、`/uid`
- 不需要 npm 套件，Node.js 18+ 即可跑

## 啟動

1. 到 Telegram 找 `@BotFather`
2. 建立 Bot 並取得 token
3. 建立 `.env`

```bash
cd tg-bot
cp .env.example .env
```

4. 編輯 `.env`

```bash
BOT_TOKEN=你的_BotFather_token
DATA_DIR=./data
POLL_TIMEOUT_SECONDS=30
```

5. 啟動

```bash
npm start
```

## Telegram 使用方式

傳一張 Polymarket 小票截圖給 Bot。

可選 caption：

```text
3 pick combo
#football #combo
https://polymarket.com/...
```

指令：

```text
/tickets
/show <ID>
/delete <ID>
/stats
/uid
```

## 資料格式

每個 UID 會有自己的 JSON：

```json
{
  "uid": "123456789",
  "profile": {
    "id": 123456789,
    "username": "example"
  },
  "tickets": [
    {
      "id": "mabc123",
      "title": "3 pick combo",
      "caption": "3 pick combo\n#football",
      "tags": ["#football"],
      "marketUrl": "https://polymarket.com/...",
      "telegramFileId": "...",
      "localPath": "uploads/123456789/mabc123.jpg",
      "createdAt": "2026-06-20T00:00:00.000Z"
    }
  ]
}
```

## 下一步

- 接 OCR，把小票裡的 picks、stake、payout、odds 自動拆出來
- 接 Postgres/Supabase，改成雲端 UID 票夾
- 接 Telegram Mini App，讓 `/tickets` 開啟視覺化票夾頁面
- 接 Polymarket market URL，補全市場狀態與結算結果
