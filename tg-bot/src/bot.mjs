import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const APP_ROOT = path.resolve(__dirname, "..");

await loadEnvFile(path.join(APP_ROOT, ".env"));

const BOT_TOKEN = process.env.BOT_TOKEN;
const DATA_DIR = path.resolve(APP_ROOT, process.env.DATA_DIR || "./data");
const USERS_DIR = path.join(DATA_DIR, "users");
const UPLOADS_DIR = path.join(DATA_DIR, "uploads");
const POLL_TIMEOUT_SECONDS = Number(process.env.POLL_TIMEOUT_SECONDS || 30);

if (!BOT_TOKEN) {
  console.error("Missing BOT_TOKEN. Copy .env.example to .env and set your Telegram Bot token.");
  process.exit(1);
}

const API_BASE = `https://api.telegram.org/bot${BOT_TOKEN}`;
const FILE_BASE = `https://api.telegram.org/file/bot${BOT_TOKEN}`;

let updateOffset = 0;
let running = true;

await ensureDataDirs();
await api("deleteWebhook", { drop_pending_updates: false });
console.log("Polymarket ticket wallet bot is running.");

process.once("SIGINT", stop);
process.once("SIGTERM", stop);

while (running) {
  try {
    const updates = await api("getUpdates", {
      offset: updateOffset,
      timeout: POLL_TIMEOUT_SECONDS,
      allowed_updates: ["message", "callback_query"],
    });

    for (const update of updates) {
      updateOffset = update.update_id + 1;
      await handleUpdate(update).catch((error) => {
        console.error("Update failed:", error);
      });
    }
  } catch (error) {
    console.error("Polling failed:", error.message);
    await sleep(1800);
  }
}

function stop() {
  running = false;
  console.log("Stopping bot.");
}

async function handleUpdate(update) {
  if (update.callback_query) {
    await handleCallbackQuery(update.callback_query);
    return;
  }

  if (update.message) {
    await handleMessage(update.message);
  }
}

async function handleMessage(message) {
  if (!message.from || !message.chat) return;

  const text = message.text?.trim();
  if (text?.startsWith("/")) {
    await handleCommand(message, text);
    return;
  }

  const image = extractImageFromMessage(message);
  if (image) {
    await saveUploadedSlip(message, image);
    return;
  }

  await sendMessage(message.chat.id, helpText(message.from.id));
}

async function handleCommand(message, text) {
  const chatId = message.chat.id;
  const uid = String(message.from.id);
  const [rawCommand, ...args] = text.split(/\s+/);
  const command = rawCommand.split("@")[0].toLowerCase();

  if (command === "/start" || command === "/help") {
    await upsertUserProfile(message.from);
    await sendMessage(chatId, helpText(uid));
    return;
  }

  if (command === "/uid") {
    await upsertUserProfile(message.from);
    await sendMessage(chatId, `你的 Telegram UID：${uid}`);
    return;
  }

  if (command === "/tickets" || command === "/list") {
    await sendTicketList(chatId, uid);
    return;
  }

  if (command === "/stats") {
    await sendStats(chatId, uid);
    return;
  }

  if (command === "/show" || command.startsWith("/show_")) {
    const id = command.startsWith("/show_") ? command.replace("/show_", "") : args[0];
    await showTicket(chatId, uid, id);
    return;
  }

  if (command === "/delete" || command.startsWith("/delete_")) {
    const id = command.startsWith("/delete_") ? command.replace("/delete_", "") : args[0];
    await deleteTicket(chatId, uid, id);
    return;
  }

  await sendMessage(chatId, helpText(uid));
}

async function handleCallbackQuery(query) {
  const uid = String(query.from.id);
  const chatId = query.message?.chat?.id;
  const [action, id] = String(query.data || "").split(":");

  await api("answerCallbackQuery", { callback_query_id: query.id });
  if (!chatId) return;

  if (action === "list") {
    await sendTicketList(chatId, uid);
    return;
  }

  if (action === "show") {
    await showTicket(chatId, uid, id);
    return;
  }

  if (action === "delete") {
    await deleteTicket(chatId, uid, id);
  }
}

async function saveUploadedSlip(message, image) {
  const chatId = message.chat.id;
  const uid = String(message.from.id);
  const user = await upsertUserProfile(message.from);
  const ticketId = createTicketId();
  const downloaded = await downloadTelegramFile(image.fileId, uid, ticketId, image.extension);
  const caption = message.caption?.trim() || "";

  const ticket = {
    id: ticketId,
    uid,
    title: extractTitle(caption),
    caption,
    tags: extractTags(caption),
    marketUrl: extractFirstUrl(caption),
    kind: image.kind,
    telegramFileId: image.fileId,
    telegramFileUniqueId: image.fileUniqueId,
    telegramFilePath: downloaded.telegramFilePath,
    localPath: path.relative(DATA_DIR, downloaded.localPath),
    mimeType: image.mimeType,
    originalFileName: image.originalFileName,
    sizeBytes: downloaded.sizeBytes,
    createdAt: new Date().toISOString(),
  };

  user.tickets.unshift(ticket);
  await writeUser(user);

  await sendMessage(
    chatId,
    [
      "已收藏 Polymarket 小票",
      `UID：${uid}`,
      `ID：#${ticket.id}`,
      `標題：${ticket.title}`,
      `目前收藏：${user.tickets.length} 張`,
    ].join("\n"),
    {
      inline_keyboard: [
        [
          { text: "查看", callback_data: `show:${ticket.id}` },
          { text: "刪除", callback_data: `delete:${ticket.id}` },
        ],
        [{ text: "全部小票", callback_data: "list" }],
      ],
    },
  );
}

function extractImageFromMessage(message) {
  if (Array.isArray(message.photo) && message.photo.length) {
    const photo = [...message.photo].sort((a, b) => {
      const aScore = a.file_size || a.width * a.height;
      const bScore = b.file_size || b.width * b.height;
      return bScore - aScore;
    })[0];

    return {
      kind: "photo",
      fileId: photo.file_id,
      fileUniqueId: photo.file_unique_id,
      extension: ".jpg",
      mimeType: "image/jpeg",
      originalFileName: "",
    };
  }

  const document = message.document;
  if (document?.mime_type?.startsWith("image/")) {
    return {
      kind: "document",
      fileId: document.file_id,
      fileUniqueId: document.file_unique_id,
      extension: extensionFromName(document.file_name) || extensionFromMime(document.mime_type),
      mimeType: document.mime_type,
      originalFileName: document.file_name || "",
    };
  }

  return null;
}

async function downloadTelegramFile(fileId, uid, ticketId, fallbackExtension) {
  const file = await api("getFile", { file_id: fileId });
  const extension = extensionFromName(file.file_path) || fallbackExtension || ".jpg";
  const uploadDir = path.join(UPLOADS_DIR, uid);
  const localPath = path.join(uploadDir, `${ticketId}${extension}`);

  await mkdir(uploadDir, { recursive: true });

  const response = await fetch(`${FILE_BASE}/${file.file_path}`);
  if (!response.ok) {
    throw new Error(`Telegram file download failed: ${response.status}`);
  }

  const bytes = Buffer.from(await response.arrayBuffer());
  await writeFile(localPath, bytes);

  return {
    telegramFilePath: file.file_path,
    localPath,
    sizeBytes: bytes.length,
  };
}

async function sendTicketList(chatId, uid) {
  const user = await readUser(uid);
  if (!user.tickets.length) {
    await sendMessage(chatId, "這個 UID 目前沒有收藏小票。");
    return;
  }

  const tickets = [...user.tickets]
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .slice(0, 20);

  const lines = [
    `UID ${uid} 的 Polymarket 小票`,
    `共 ${user.tickets.length} 張，顯示最近 ${tickets.length} 張`,
    "",
    ...tickets.map((ticket, index) => {
      return [
        `${index + 1}. #${ticket.id}  ${formatDate(ticket.createdAt)}`,
        `   ${ticket.title}`,
        ticket.tags.length ? `   ${ticket.tags.join(" ")}` : "",
      ]
        .filter(Boolean)
        .join("\n");
    }),
  ];

  await sendMessage(chatId, lines.join("\n"), {
    inline_keyboard: tickets.slice(0, 8).map((ticket) => [
      { text: `#${ticket.id}`, callback_data: `show:${ticket.id}` },
      { text: "刪除", callback_data: `delete:${ticket.id}` },
    ]),
  });
}

async function showTicket(chatId, uid, id) {
  if (!id) {
    await sendMessage(chatId, "請輸入小票 ID，例如：/show abc123");
    return;
  }

  const user = await readUser(uid);
  const ticket = user.tickets.find((item) => item.id === id);
  if (!ticket) {
    await sendMessage(chatId, "找不到這張小票。");
    return;
  }

  const payload = {
    chat_id: chatId,
    caption: ticketCaption(ticket),
    reply_markup: {
      inline_keyboard: [
        [{ text: "刪除", callback_data: `delete:${ticket.id}` }],
        [{ text: "全部小票", callback_data: "list" }],
      ],
    },
  };

  if (ticket.kind === "document") {
    await api("sendDocument", {
      ...payload,
      document: ticket.telegramFileId,
    });
    return;
  }

  await api("sendPhoto", {
    ...payload,
    photo: ticket.telegramFileId,
  });
}

async function deleteTicket(chatId, uid, id) {
  if (!id) {
    await sendMessage(chatId, "請輸入小票 ID，例如：/delete abc123");
    return;
  }

  const user = await readUser(uid);
  const ticket = user.tickets.find((item) => item.id === id);
  if (!ticket) {
    await sendMessage(chatId, "找不到這張小票。");
    return;
  }

  user.tickets = user.tickets.filter((item) => item.id !== id);
  await writeUser(user);
  await removeLocalUpload(ticket);
  await sendMessage(chatId, `已刪除 #${id}`);
}

async function sendStats(chatId, uid) {
  const user = await readUser(uid);
  const bytes = user.tickets.reduce((sum, ticket) => sum + Number(ticket.sizeBytes || 0), 0);
  await sendMessage(
    chatId,
    [
      `UID：${uid}`,
      `小票數：${user.tickets.length}`,
      `圖片容量：${formatBytes(bytes)}`,
      `資料夾：${path.join(UPLOADS_DIR, uid)}`,
    ].join("\n"),
  );
}

function helpText(uid) {
  return [
    "Polymarket 小票收藏 Bot",
    "",
    `你的 UID：${uid}`,
    "",
    "傳送小票截圖給我，我會自動收藏到你的 UID 票夾。",
    "",
    "指令：",
    "/tickets  查看小票",
    "/show <ID>  查看單張",
    "/delete <ID>  刪除單張",
    "/stats  查看統計",
    "/uid  顯示 UID",
  ].join("\n");
}

function ticketCaption(ticket) {
  return [
    `#${ticket.id}`,
    ticket.title,
    `UID：${ticket.uid}`,
    `時間：${formatDate(ticket.createdAt)}`,
    ticket.tags.length ? `標籤：${ticket.tags.join(" ")}` : "",
    ticket.marketUrl ? `市場：${ticket.marketUrl}` : "",
    ticket.caption ? `備註：${ticket.caption}` : "",
  ]
    .filter(Boolean)
    .join("\n")
    .slice(0, 1000);
}

async function upsertUserProfile(from) {
  const uid = String(from.id);
  const user = await readUser(uid);

  user.profile = {
    id: from.id,
    username: from.username || "",
    firstName: from.first_name || "",
    lastName: from.last_name || "",
    languageCode: from.language_code || "",
    updatedAt: new Date().toISOString(),
  };

  await writeUser(user);
  return user;
}

async function readUser(uid) {
  const file = userFile(uid);

  try {
    const raw = await readFile(file, "utf8");
    const parsed = JSON.parse(raw);
    return {
      uid,
      profile: parsed.profile || {},
      tickets: Array.isArray(parsed.tickets) ? parsed.tickets : [],
      createdAt: parsed.createdAt || new Date().toISOString(),
      updatedAt: parsed.updatedAt || new Date().toISOString(),
    };
  } catch (error) {
    if (error.code !== "ENOENT") {
      console.error(`Could not read user ${uid}:`, error.message);
    }

    return {
      uid,
      profile: {},
      tickets: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  }
}

async function writeUser(user) {
  await mkdir(USERS_DIR, { recursive: true });
  const payload = {
    ...user,
    updatedAt: new Date().toISOString(),
  };
  const file = userFile(user.uid);
  const tempFile = `${file}.tmp`;
  await writeFile(tempFile, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  await rename(tempFile, file);
}

function userFile(uid) {
  return path.join(USERS_DIR, `${safeFilename(uid)}.json`);
}

async function removeLocalUpload(ticket) {
  if (!ticket.localPath) return;
  const localPath = path.join(DATA_DIR, ticket.localPath);
  await unlink(localPath).catch(() => {});
}

async function ensureDataDirs() {
  await mkdir(USERS_DIR, { recursive: true });
  await mkdir(UPLOADS_DIR, { recursive: true });
}

async function api(method, payload = {}) {
  const response = await fetch(`${API_BASE}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });

  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.ok) {
    const description = data?.description || `${response.status} ${response.statusText}`;
    throw new Error(`${method}: ${description}`);
  }

  return data.result;
}

async function sendMessage(chatId, text, replyMarkup) {
  return api("sendMessage", {
    chat_id: chatId,
    text,
    disable_web_page_preview: true,
    reply_markup: replyMarkup,
  });
}

async function loadEnvFile(file) {
  try {
    const raw = await readFile(file, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const index = trimmed.indexOf("=");
      if (index === -1) continue;
      const key = trimmed.slice(0, index).trim();
      const value = trimmed.slice(index + 1).trim().replace(/^["']|["']$/g, "");
      if (!process.env[key]) process.env[key] = value;
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

function extractTitle(caption) {
  const cleaned = caption
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line && !line.startsWith("#") && !/^https?:\/\//i.test(line));

  return cleaned?.slice(0, 80) || "Polymarket slip";
}

function extractTags(text) {
  return [...String(text).matchAll(/#[\p{L}\p{N}_-]+/gu)].map((match) => match[0]).slice(0, 8);
}

function extractFirstUrl(text) {
  return String(text).match(/https?:\/\/\S+/i)?.[0] || "";
}

function extensionFromName(name = "") {
  const extension = path.extname(name).toLowerCase();
  return extension && extension.length <= 8 ? extension : "";
}

function extensionFromMime(mime = "") {
  if (mime === "image/png") return ".png";
  if (mime === "image/webp") return ".webp";
  if (mime === "image/gif") return ".gif";
  return ".jpg";
}

function createTicketId() {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function safeFilename(value) {
  return String(value).replace(/[^a-z0-9_-]+/gi, "-").replace(/^-|-$/g, "") || "uid";
}

function formatDate(value) {
  return new Intl.DateTimeFormat("zh-TW", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(value));
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
