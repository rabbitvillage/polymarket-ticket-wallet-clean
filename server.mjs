import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const __filename = fileURLToPath(import.meta.url);
const APP_ROOT = path.dirname(__filename);

await loadEnvFile(path.join(APP_ROOT, ".env"));

const config = {
  botToken: process.env.BOT_TOKEN || "",
  publicUrl: trimSlash(process.env.PUBLIC_URL || `http://localhost:${process.env.PORT || 3000}`),
  port: Number(process.env.PORT || 3000),
  dataDir: path.resolve(APP_ROOT, process.env.DATA_DIR || "./data"),
  webhookSecret: process.env.WEBHOOK_SECRET || "",
  setWebhook: process.env.SET_WEBHOOK !== "false",
  setMenuButton: process.env.SET_MENU_BUTTON !== "false",
  gammaBase: process.env.POLYMARKET_GAMMA_API || "https://gamma-api.polymarket.com",
  dataBase: process.env.POLYMARKET_DATA_API || "https://data-api.polymarket.com",
};

const USERS_DIR = path.join(config.dataDir, "users");
const STATIC_FILES = new Map([
  ["/app", { file: "index.html", type: "text/html; charset=utf-8" }],
  ["/app/", { file: "index.html", type: "text/html; charset=utf-8" }],
  ["/index.html", { file: "index.html", type: "text/html; charset=utf-8" }],
  ["/app.js", { file: "app.js", type: "text/javascript; charset=utf-8" }],
  ["/styles.css", { file: "styles.css", type: "text/css; charset=utf-8" }],
  ["/assets/app.js", { file: "app.js", type: "text/javascript; charset=utf-8" }],
  ["/assets/styles.css", { file: "styles.css", type: "text/css; charset=utf-8" }],
]);

await mkdir(USERS_DIR, { recursive: true });

const server = createServer((request, response) => {
  handleRequest(request, response).catch((error) => {
    if (error instanceof HttpError) {
      sendJson(response, error.statusCode, { ok: false, error: error.message });
      return;
    }
    if (error instanceof AppError) {
      sendJson(response, 400, { ok: false, error: error.code, message: error.message });
      return;
    }
    console.error("Request failed:", error);
    sendJson(response, 500, { ok: false, error: "internal_error" });
  });
});

server.listen(config.port, async () => {
  console.log(`Polymarket Ticket Wallet listening on :${config.port}`);
  if (!config.botToken) {
    console.warn("BOT_TOKEN is missing. Web server is up, but Telegram integration is disabled.");
    return;
  }

  try {
    if (config.setWebhook) await configureWebhook();
    if (config.setMenuButton) await configureMenuButton();
  } catch (error) {
    console.error("Telegram setup failed:", error.message);
  }
});

async function handleRequest(request, response) {
  const url = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);

  if (request.method === "GET" && url.pathname === "/") {
    redirect(response, "/app");
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/health") {
    sendJson(response, 200, {
      ok: true,
      app: "polymarket-ticket-wallet",
      publicUrl: config.publicUrl,
      telegram: Boolean(config.botToken),
    });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/tickets") {
    const session = authenticateMiniApp(request);
    const user = await readUser(session.uid);
    sendJson(response, 200, { ok: true, user: publicUser(session, user), tickets: user.tickets });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/tickets/import") {
    const session = authenticateMiniApp(request);
    const body = await readJsonBody(request);
    const imported = await importTicketForUser(session.uid, body.url, session.user);
    sendJson(response, imported.created ? 201 : 200, { ok: true, ...imported });
    return;
  }

  const sendMatch = url.pathname.match(/^\/api\/tickets\/([^/]+)\/send$/);
  if (request.method === "POST" && sendMatch) {
    const session = authenticateMiniApp(request);
    const body = await readJsonBody(request);
    const result = await sendTicketToChat(session.uid, sendMatch[1], body);
    sendJson(response, 200, { ok: true, ...result });
    return;
  }

  const prepareShareMatch = url.pathname.match(/^\/api\/tickets\/([^/]+)\/prepare-share$/);
  if (request.method === "POST" && prepareShareMatch) {
    const session = authenticateMiniApp(request);
    const body = await readJsonBody(request);
    const result = await prepareTicketShare(session.uid, prepareShareMatch[1], body);
    sendJson(response, 200, { ok: true, ...result });
    return;
  }

  const imageMatch = url.pathname.match(/^\/api\/ticket-image\/([^/]+)\/([^/]+)\/([^/.]+)\.(png|jpe?g)$/);
  if (request.method === "GET" && imageMatch) {
    await sendTicketImage(response, imageMatch[1], imageMatch[2], imageMatch[3], imageMatch[4]);
    return;
  }

  const deleteMatch = url.pathname.match(/^\/api\/tickets\/([^/]+)$/);
  if (request.method === "DELETE" && deleteMatch) {
    const session = authenticateMiniApp(request);
    const user = await readUser(session.uid);
    const ticket = user.tickets.find((item) => item.id === deleteMatch[1]);
    if (!ticket) {
      sendJson(response, 404, { ok: false, error: "ticket_not_found" });
      return;
    }
    user.tickets = user.tickets.filter((item) => item.id !== ticket.id);
    await writeUser(user);
    sendJson(response, 200, { ok: true, deleted: ticket.id });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/telegram/webhook") {
    await handleTelegramWebhook(request, response);
    return;
  }

  if (request.method === "GET" && STATIC_FILES.has(url.pathname)) {
    await sendStatic(response, STATIC_FILES.get(url.pathname));
    return;
  }

  sendJson(response, 404, { ok: false, error: "not_found" });
}

async function handleTelegramWebhook(request, response) {
  if (!config.botToken) {
    sendJson(response, 503, { ok: false, error: "telegram_disabled" });
    return;
  }

  if (config.webhookSecret) {
    const got = request.headers["x-telegram-bot-api-secret-token"] || "";
    if (!constantEqual(String(got), config.webhookSecret)) {
      sendJson(response, 401, { ok: false, error: "bad_webhook_secret" });
      return;
    }
  }

  const update = await readJsonBody(request);
  handleTelegramUpdate(update).catch((error) => {
    console.error("Telegram update failed:", error);
  });
  sendJson(response, 200, { ok: true });
}

async function handleTelegramUpdate(update) {
  if (update.message) {
    await handleTelegramMessage(update.message);
  }
  if (update.inline_query) {
    await handleTelegramInlineQuery(update.inline_query);
  }
}

async function handleTelegramMessage(message) {
  if (!message.from || !message.chat) return;
  const chatId = message.chat.id;
  const uid = String(message.from.id);
  const text = String(message.text || message.caption || "").trim();

  await upsertUserProfile(message.from);

  if (text.startsWith("/start") || text.startsWith("/help")) {
    await sendTelegramMessage(chatId, introText(), appKeyboard());
    return;
  }

  if (text.startsWith("/chatid")) {
    await sendTelegramMessage(chatId, chatIdText(message.chat));
    return;
  }

  if (text.startsWith("/tickets") || text.startsWith("/wallet")) {
    const user = await readUser(uid);
    await sendTelegramMessage(
      chatId,
      user.tickets.length
        ? `目前收藏 ${user.tickets.length} 張 Polymarket 小票。`
        : "目前還沒有小票。把 Polymarket share link 貼給我就會收藏。",
      appKeyboard(),
    );
    return;
  }

  const ticketUrl = extractPolymarketTicketUrl(text);
  if (!ticketUrl) {
    await sendTelegramMessage(chatId, linkOnlyText(), appKeyboard());
    return;
  }

  try {
    const result = await importTicketForUser(uid, ticketUrl, message.from);
    const ticket = result.ticket;
    await sendTelegramMessage(chatId, importedText(ticket, result.created), {
      inline_keyboard: [
        [{ text: "打開票夾", web_app: { url: `${config.publicUrl}/app` } }],
        [{ text: "查看 Polymarket", url: ticket.sourceUrl }],
      ],
    });
  } catch (error) {
    await sendTelegramMessage(chatId, `這個 Polymarket share link 無法匯入：${friendlyError(error)}`, appKeyboard());
  }
}

async function handleTelegramInlineQuery(query) {
  const uid = String(query.from?.id || "");
  const ticketId = String(query.query || "").trim();
  const user = uid ? await readUser(uid) : null;
  const ticket = user?.tickets.find((item) => item.id === ticketId);

  if (!ticket) {
    await answerInlineQuery(query.id, [
      {
        type: "article",
        id: "ticket-not-found",
        title: "找不到這張小票",
        description: "請回到票夾重新點選發送。",
        input_message_content: {
          message_text: "找不到這張 Polymarket 小票，請回到票夾重新點選發送。",
        },
      },
    ]);
    return;
  }

  await answerInlineQuery(query.id, [
    ticketInlinePhotoResult(uid, ticket, false),
  ]);
}

async function sendTicketToChat(uid, ticketId, body) {
  if (!config.botToken) throw new HttpError(503, "telegram_disabled");

  const targetChatId = normalizeTargetChat(body.chatId);
  const includeLink = Boolean(body.includeLink);
  const user = await readUser(uid);
  const ticket = user.tickets.find((item) => item.id === ticketId);
  if (!ticket) throw new HttpError(404, "ticket_not_found");

  try {
    const image = await renderTicketImage(ticket, "png");
    await sendTelegramPhoto(targetChatId, image, sharedTicketCaption(ticket, includeLink), includeLink
      ? {
          inline_keyboard: [[{ text: "查看 Polymarket", url: ticket.sourceUrl }]],
        }
      : undefined);
  } catch (error) {
    throw new AppError("telegram_send_failed", cleanTelegramError(error.message));
  }

  return { sent: true, includeLink };
}

async function prepareTicketShare(uid, ticketId, body) {
  if (!config.botToken) throw new HttpError(503, "telegram_disabled");
  if (!/^\d+$/.test(String(uid))) {
    throw new AppError("telegram_share_unavailable", "請從 Telegram 裡打開票夾後再分享");
  }

  const includeLink = Boolean(body.includeLink);
  const user = await readUser(uid);
  const ticket = user.tickets.find((item) => item.id === ticketId);
  if (!ticket) throw new HttpError(404, "ticket_not_found");

  try {
    const prepared = await telegramApi("savePreparedInlineMessage", {
      user_id: Number(uid),
      result: ticketInlinePhotoResult(uid, ticket, includeLink),
      allow_user_chats: true,
      allow_group_chats: true,
      allow_channel_chats: true,
    });
    return { messageId: prepared.id, expirationDate: prepared.expiration_date };
  } catch (error) {
    throw new AppError("telegram_share_unavailable", cleanTelegramError(error.message));
  }
}

async function importTicketForUser(uid, rawUrl, telegramUser = {}) {
  const inputUrl = extractPolymarketTicketUrl(String(rawUrl || ""));
  if (!inputUrl) throw new AppError("not_share_url", "請貼上 Polymarket 小票連結");

  const resolved = await resolvePolymarketTicketUrl(inputUrl);
  const ticket = resolved.kind === "combo"
    ? await buildComboTicket(resolved.sourceUrl, resolved.combo)
    : await buildTicket(resolved.sourceUrl, resolved.share, await fetchMarketBySlug(resolved.share.marketSlug));
  const user = await readUser(uid);

  user.profile = {
    ...user.profile,
    id: telegramUser.id || user.profile?.id || uid,
    username: telegramUser.username || user.profile?.username || "",
    firstName: telegramUser.first_name || user.profile?.firstName || "",
    lastName: telegramUser.last_name || user.profile?.lastName || "",
    languageCode: telegramUser.language_code || user.profile?.languageCode || "",
    updatedAt: new Date().toISOString(),
  };

  const existingIndex = user.tickets.findIndex((item) => item.dedupeKey === ticket.dedupeKey);
  const created = existingIndex === -1;
  if (created) {
    user.tickets.unshift(ticket);
  } else {
    user.tickets[existingIndex] = {
      ...user.tickets[existingIndex],
      ...ticket,
      id: user.tickets[existingIndex].id,
      createdAt: user.tickets[existingIndex].createdAt,
      updatedAt: new Date().toISOString(),
    };
  }

  await writeUser(user);
  return { created, ticket: created ? ticket : user.tickets[existingIndex] };
}

async function resolvePolymarketTicketUrl(inputUrl) {
  let url;
  try {
    url = new URL(inputUrl);
  } catch {
    throw new AppError("bad_url", "網址格式不正確");
  }

  const host = url.hostname.replace(/^www\./, "").toLowerCase();
  if (host === "polymarket.com" && url.pathname.startsWith("/share/")) {
    return { kind: "share", sourceUrl: inputUrl, share: parsePolymarketShareUrl(inputUrl) };
  }

  if (host === "polymarket.com" && /^\/r\/[A-Za-z0-9_-]+\/?$/.test(url.pathname)) {
    const shortUrl = await resolvePolymarketRedirect(inputUrl);
    return resolvePolymarketTicketUrl(shortUrl);
  }

  if (host === "poly.market" && /^\/[A-Za-z0-9_-]+\/?$/.test(url.pathname)) {
    const combo = await fetchComboPayloadFromShortLink(inputUrl);
    return { kind: "combo", sourceUrl: inputUrl, combo };
  }

  throw new AppError("bad_route", "只支援 Polymarket share 或 r 短鏈");
}

async function resolvePolymarketRedirect(inputUrl) {
  const response = await fetch(inputUrl, { method: "HEAD", redirect: "manual" });
  const location = response.headers.get("location");
  if (!location) throw new AppError("short_link_failed", "短連結沒有提供目標網址");
  return new URL(location, inputUrl).toString();
}

async function fetchComboPayloadFromShortLink(inputUrl) {
  const response = await fetch(inputUrl, {
    headers: {
      accept: "text/html,application/xhtml+xml",
      "user-agent": "PickStubBot/1.0",
    },
  });
  if (!response.ok) throw new AppError("short_link_failed", `短連結查詢失敗 (${response.status})`);
  const html = await response.text();
  const ogUrl = extractOgImageUrl(html);
  if (!ogUrl) throw new AppError("combo_payload_missing", "短連結沒有小票資料");

  const comboValue = new URL(ogUrl).searchParams.get("combo");
  if (!comboValue) throw new AppError("combo_payload_missing", "短連結沒有 combo payload");
  return parsePolymarketComboPayload(comboValue);
}

function extractOgImageUrl(html) {
  const candidates = [
    /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i,
    /<link[^>]+rel=["']preload["'][^>]+as=["']image["'][^>]+href=["']([^"']+)["']/i,
  ];
  for (const pattern of candidates) {
    const match = html.match(pattern);
    if (match?.[1]) return decodeHtmlEntities(match[1]);
  }
  return "";
}

function parsePolymarketComboPayload(encoded) {
  let payload;
  try {
    payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    throw new AppError("bad_combo_payload", "combo payload 無法解析");
  }

  const proxyWallet = String(payload.proxyWallet || "");
  const legs = Array.isArray(payload.legs) ? payload.legs : [];
  if (!/^0x[a-fA-F0-9]{40}$/.test(proxyWallet)) {
    throw new AppError("bad_wallet", "combo 裡沒有有效 wallet");
  }
  if (!legs.length || legs.length > 12) {
    throw new AppError("bad_combo_legs", "combo leg 數量不正確");
  }

  return {
    proxyWallet,
    pickCount: Number(payload.pickCount) || legs.length,
    betAmount: numericString(payload.betAmount),
    toWin: numericString(payload.toWin),
    legs: legs.map((leg) => {
      const marketId = String(leg.m || "");
      const side = String(leg.sd || "").toLowerCase();
      if (!/^\d+$/.test(marketId)) throw new AppError("bad_combo_legs", "combo market id 無效");
      if (!["y", "n"].includes(side)) throw new AppError("bad_combo_legs", "combo outcome 無效");
      return {
        marketId,
        side,
        source: String(leg.s || ""),
      };
    }),
  };
}

function parsePolymarketShareUrl(shareUrl) {
  let url;
  try {
    url = new URL(shareUrl);
  } catch {
    throw new AppError("bad_url", "網址格式不正確");
  }

  const host = url.hostname.replace(/^www\./, "");
  if (host !== "polymarket.com") throw new AppError("bad_host", "只支援 polymarket.com 連結");

  const [, route, encoded] = url.pathname.split("/");
  if (route !== "share" || !encoded) {
    throw new AppError("bad_route", "只支援 /share/... 小票連結");
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    throw new AppError("bad_payload", "share payload 無法解析");
  }

  const proxyWallet = String(payload.proxyWallet || "");
  const marketSlug = String(payload.marketSlug || "");
  const outcomeIndex = Number(payload.outcomeIndex);
  if (!/^0x[a-fA-F0-9]{40}$/.test(proxyWallet)) {
    throw new AppError("bad_wallet", "小票裡沒有有效 wallet");
  }
  if (!/^[a-z0-9-]+$/.test(marketSlug)) {
    throw new AppError("bad_slug", "小票裡沒有有效 market slug");
  }
  if (!Number.isInteger(outcomeIndex) || outcomeIndex < 0) {
    throw new AppError("bad_outcome", "小票裡沒有有效 outcome");
  }

  return {
    proxyWallet,
    marketSlug,
    outcome: String(payload.outcome || ""),
    outcomeIndex,
    betAmount: numericString(payload.betAmount),
    toWin: numericString(payload.toWin),
    avgPrice: numericString(payload.avgPrice),
  };
}

async function buildTicket(sourceUrl, share, market) {
  const outcomes = parseJsonArray(market.outcomes);
  const outcomePrices = parseJsonArray(market.outcomePrices);
  const selectedOutcome = outcomes[share.outcomeIndex] || share.outcome || `Outcome ${share.outcomeIndex}`;
  const conditionId = String(market.conditionId || "");
  const position = conditionId
    ? await findMatchingPosition(share.proxyWallet, conditionId, market.slug, share.outcomeIndex)
    : null;
  const positionDetails = position?.lookupError ? null : position;
  const verification = createVerification(position);
  const now = new Date().toISOString();
  const currentPrice = numberOrNull(positionDetails?.curPrice ?? outcomePrices[share.outcomeIndex]);
  const avgPrice = numberOrNull(positionDetails?.avgPrice ?? share.avgPrice);
  const stake = numberOrNull(positionDetails?.initialValue ?? share.betAmount);
  const payout = numberOrNull(share.toWin);

  return {
    id: createTicketId(),
    dedupeKey: [
      share.proxyWallet.toLowerCase(),
      conditionId.toLowerCase(),
      share.outcomeIndex,
      share.betAmount,
      share.toWin,
      share.avgPrice,
    ].join(":"),
    sourceUrl,
    wallet: share.proxyWallet,
    marketSlug: share.marketSlug,
    conditionId,
    title: market.question || share.marketSlug,
    outcome: selectedOutcome,
    rawOutcome: share.outcome,
    outcomeIndex: share.outcomeIndex,
    stake,
    toWin: payout,
    avgPrice,
    currentPrice,
    odds: avgPrice ? 1 / avgPrice : null,
    status: market.closed ? "closed" : market.active ? "open" : "saved",
    market: {
      id: String(market.id || ""),
      question: market.question || "",
      slug: market.slug || share.marketSlug,
      eventSlug: market.eventSlug || "",
      image: market.image || market.icon || market.twitterCardImage || "",
      icon: market.icon || market.image || "",
      endDate: market.endDate || "",
      active: Boolean(market.active),
      closed: Boolean(market.closed),
      outcomes,
      outcomePrices,
      volume: numericString(market.volume),
      liquidity: numericString(market.liquidity),
    },
    position: positionDetails
      ? {
          size: numberOrNull(positionDetails.size),
          avgPrice: numberOrNull(positionDetails.avgPrice),
          initialValue: numberOrNull(positionDetails.initialValue),
          currentValue: numberOrNull(positionDetails.currentValue),
          cashPnl: numberOrNull(positionDetails.cashPnl),
          percentPnl: numberOrNull(positionDetails.percentPnl),
          realizedPnl: numberOrNull(positionDetails.realizedPnl),
          curPrice: numberOrNull(positionDetails.curPrice),
          redeemable: Boolean(positionDetails.redeemable),
          mergeable: Boolean(positionDetails.mergeable),
        }
      : null,
    verification,
    createdAt: now,
    updatedAt: now,
  };
}

async function buildComboTicket(sourceUrl, combo) {
  const markets = await Promise.all(combo.legs.map((leg) => fetchMarketById(leg.marketId)));
  const legs = combo.legs.map((leg, index) => {
    const market = markets[index];
    const outcomes = parseJsonArray(market.outcomes);
    const outcomePrices = parseJsonArray(market.outcomePrices);
    const outcomeIndex = leg.side === "y" ? 0 : 1;
    return {
      marketId: leg.marketId,
      marketSlug: String(market.slug || ""),
      conditionId: String(market.conditionId || ""),
      question: market.question || `Market ${leg.marketId}`,
      outcome: outcomes[outcomeIndex] || (leg.side === "y" ? "Yes" : "No"),
      outcomeIndex,
      price: numberOrNull(outcomePrices[outcomeIndex]),
      active: Boolean(market.active),
      closed: Boolean(market.closed),
    };
  });

  const now = new Date().toISOString();
  const avgPrice = legs.reduce((acc, leg) => acc * (Number(leg.price) || 1), 1);
  const closed = markets.some((market) => market.closed);
  const active = markets.every((market) => market.active);
  const coverMarket = markets.find((market) => market.image || market.icon || market.twitterCardImage) || {};
  return {
    id: createTicketId(),
    type: "combo",
    dedupeKey: [
      "combo",
      combo.proxyWallet.toLowerCase(),
      combo.betAmount,
      combo.toWin,
      combo.legs.map((leg) => `${leg.marketId}:${leg.side}`).join("|"),
    ].join(":"),
    sourceUrl,
    wallet: combo.proxyWallet,
    marketSlug: `combo-${combo.legs.map((leg) => leg.marketId).join("-")}`,
    conditionId: "",
    title: `${combo.pickCount || legs.length} pick combo`,
    outcome: `${legs.length} picks`,
    rawOutcome: "",
    outcomeIndex: 0,
    stake: numberOrNull(combo.betAmount),
    toWin: numberOrNull(combo.toWin),
    avgPrice: Number.isFinite(avgPrice) ? avgPrice : null,
    currentPrice: null,
    odds: combo.betAmount ? Number(combo.toWin) / Number(combo.betAmount) : null,
    status: closed ? "closed" : active ? "open" : "saved",
    market: {
      id: "",
      question: `${combo.pickCount || legs.length} pick combo`,
      slug: "",
      eventSlug: "",
      image: coverMarket.image || coverMarket.icon || coverMarket.twitterCardImage || "",
      icon: coverMarket.icon || coverMarket.image || coverMarket.twitterCardImage || "",
      endDate: "",
      active,
      closed,
      outcomes: [],
      outcomePrices: [],
      volume: "",
      liquidity: "",
    },
    combo: {
      pickCount: combo.pickCount || legs.length,
      legs,
    },
    position: null,
    verification: {
      status: "unverified",
      label: "Combo",
      message: "短鏈 combo 已解析；combo 持倉暫不做單腿驗證",
      checkedAt: now,
    },
    createdAt: now,
    updatedAt: now,
  };
}

async function fetchMarketBySlug(slug) {
  const url = `${config.gammaBase}/markets/slug/${encodeURIComponent(slug)}`;
  const response = await fetch(url, { headers: { accept: "application/json" } });
  if (!response.ok) {
    throw new AppError("market_lookup_failed", `市場查詢失敗 (${response.status})`);
  }
  const market = await response.json();
  if (!market?.slug) throw new AppError("market_not_found", "找不到這個 Polymarket 市場");
  return market;
}

async function fetchMarketById(id) {
  const url = `${config.gammaBase}/markets/${encodeURIComponent(id)}`;
  const response = await fetch(url, { headers: { accept: "application/json" } });
  if (!response.ok) {
    throw new AppError("market_lookup_failed", `市場查詢失敗 (${response.status})`);
  }
  const market = await response.json();
  if (!market?.id) throw new AppError("market_not_found", "找不到這個 Polymarket 市場");
  return market;
}

async function findMatchingPosition(wallet, conditionId, slug, outcomeIndex) {
  const url = `${config.dataBase}/positions?user=${encodeURIComponent(wallet)}&limit=500`;
  try {
    const response = await fetch(url, { headers: { accept: "application/json" } });
    if (!response.ok) return { lookupError: `positions ${response.status}` };
    const positions = await response.json();
    if (!Array.isArray(positions)) return null;
    return (
      positions.find((position) => {
        return (
          sameLower(position.conditionId, conditionId) &&
          Number(position.outcomeIndex) === Number(outcomeIndex)
        );
      }) ||
      positions.find((position) => {
        return position.slug === slug && Number(position.outcomeIndex) === Number(outcomeIndex);
      }) ||
      null
    );
  } catch (error) {
    return { lookupError: error.message };
  }
}

function createVerification(position) {
  const checkedAt = new Date().toISOString();
  if (position?.lookupError) {
    return { status: "error", label: "查詢失敗", message: position.lookupError, checkedAt };
  }
  if (position) {
    return { status: "verified", label: "已驗證", message: "Data API 找到相符持倉", checkedAt };
  }
  return { status: "unverified", label: "未找到持倉", message: "share link 已解析，但 Data API 沒有找到相符持倉", checkedAt };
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
    if (error.code !== "ENOENT") console.error(`Could not read user ${uid}:`, error.message);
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
  const payload = { ...user, updatedAt: new Date().toISOString() };
  const file = userFile(user.uid);
  const tempFile = `${file}.${randomUUID()}.tmp`;
  await writeFile(tempFile, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  await rename(tempFile, file);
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
}

function userFile(uid) {
  return path.join(USERS_DIR, `${safeFilename(uid)}.json`);
}

function authenticateMiniApp(request) {
  const auth = String(request.headers.authorization || "");
  const initData = auth.startsWith("tma ") ? auth.slice(4) : "";

  if (initData && config.botToken) {
    const parsed = validateTelegramInitData(initData, config.botToken);
    const user = JSON.parse(parsed.get("user") || "{}");
    if (!user?.id) throw new HttpError(401, "missing_telegram_user");
    return { uid: String(user.id), user };
  }

  if (process.env.ALLOW_DEV_AUTH === "true") {
    const devUid = String(request.headers["x-dev-user-id"] || "dev-user");
    return { uid: devUid, user: { id: devUid, first_name: "Dev" } };
  }

  throw new HttpError(401, "telegram_auth_required");
}

function validateTelegramInitData(initData, botToken) {
  const params = new URLSearchParams(initData);
  const hash = params.get("hash") || "";
  params.delete("hash");

  const authDate = Number(params.get("auth_date") || 0);
  const ageSeconds = Date.now() / 1000 - authDate;
  if (!authDate || ageSeconds > 86400) throw new HttpError(401, "telegram_auth_expired");

  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");

  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const expected = createHmac("sha256", secret).update(dataCheckString).digest("hex");
  if (!constantEqual(hash, expected)) throw new HttpError(401, "bad_telegram_auth");

  return params;
}

function publicUser(session, userRecord) {
  return {
    uid: session.uid,
    telegram: session.user,
    profile: userRecord.profile || {},
  };
}

async function configureWebhook() {
  const webhookUrl = `${config.publicUrl}/api/telegram/webhook`;
  const payload = {
    url: webhookUrl,
    allowed_updates: ["message", "inline_query"],
    drop_pending_updates: false,
  };
  if (config.webhookSecret) payload.secret_token = config.webhookSecret;
  await telegramApi("setWebhook", payload);
  console.log(`Telegram webhook set: ${webhookUrl}`);
}

async function configureMenuButton() {
  await telegramApi("setChatMenuButton", {
    menu_button: {
      type: "web_app",
      text: "打開票夾",
      web_app: { url: `${config.publicUrl}/app` },
    },
  });
  console.log("Telegram menu button configured.");
}

async function telegramApi(method, payload = {}) {
  const response = await fetch(`https://api.telegram.org/bot${config.botToken}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.ok) {
    throw new Error(`${method}: ${data?.description || response.statusText}`);
  }
  return data.result;
}

async function sendTelegramMessage(chatId, text, replyMarkup) {
  return telegramApi("sendMessage", {
    chat_id: chatId,
    text,
    disable_web_page_preview: true,
    reply_markup: replyMarkup,
  });
}

async function sendTelegramPhoto(chatId, image, caption, replyMarkup) {
  const form = new FormData();
  form.set("chat_id", String(chatId));
  form.set("photo", new Blob([image], { type: "image/png" }), "polymarket-ticket.png");
  if (caption) form.set("caption", caption.slice(0, 1024));
  if (replyMarkup) form.set("reply_markup", JSON.stringify(replyMarkup));
  return telegramMultipartApi("sendPhoto", form);
}

async function answerInlineQuery(inlineQueryId, results) {
  return telegramApi("answerInlineQuery", {
    inline_query_id: inlineQueryId,
    results,
    cache_time: 1,
    is_personal: true,
  });
}

async function telegramMultipartApi(method, form) {
  const response = await fetch(`https://api.telegram.org/bot${config.botToken}/${method}`, {
    method: "POST",
    body: form,
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.ok) {
    throw new Error(`${method}: ${data?.description || response.statusText}`);
  }
  return data.result;
}

function appKeyboard() {
  return {
    inline_keyboard: [[{ text: "打開票夾", web_app: { url: `${config.publicUrl}/app` } }]],
  };
}

function introText() {
  return [
    "Polymarket 小票票夾",
    "",
    "把 Polymarket 小票連結貼給我，我會解析小票、補市場資料，並嘗試用公開持倉資料驗證。",
    "",
    "支援連結：",
    "https://polymarket.com/share/...",
    "https://polymarket.com/r/...",
    "",
    "在任何聊天室傳 /chatid，可以取得發送小票用的 chat id。",
  ].join("\n");
}

function linkOnlyText() {
  return [
    "目前只收 Polymarket 小票連結。",
    "",
    "請貼上像這樣的連結：",
    "https://polymarket.com/share/...",
    "https://polymarket.com/r/...",
  ].join("\n");
}

function importedText(ticket, created) {
  const lines = [
    created ? "已收藏小票" : "這張小票已存在，我已更新市場資料",
    "",
    ticket.title,
    `選項：${ticket.outcome}`,
    `本金：${formatCurrency(ticket.stake)}`,
    `可贏：${formatCurrency(ticket.toWin)}`,
    `驗證：${ticket.verification.label}`,
  ];

  if (ticket.combo?.legs?.length) {
    lines.push("", ...comboTextLines(ticket.combo.legs));
  }

  return lines.join("\n");
}

function chatIdText(chat) {
  return [
    "這個聊天室的 chat id：",
    String(chat.id),
    "",
    chat.title ? `標題：${chat.title}` : "",
    chat.username ? `Username：@${chat.username}` : "",
    "",
    "你可以在票券詳情裡把這個 id 當作發送目標。",
  ]
    .filter(Boolean)
    .join("\n");
}

function sharedTicketText(ticket, includeLink) {
  const lines = [
    "Polymarket 小票",
    "",
    ticket.title,
    `選項：${ticket.outcome}`,
    `本金：${formatCurrency(ticket.stake)}`,
    `可贏：${formatCurrency(ticket.toWin)}`,
    `均價：${formatPrice(ticket.avgPrice)}`,
    `驗證：${ticket.verification?.label || "未知"}`,
  ];

  if (ticket.combo?.legs?.length) {
    lines.push("", ...comboTextLines(ticket.combo.legs));
  }

  if (includeLink) {
    lines.push("", ticket.sourceUrl);
  }

  return lines.join("\n").slice(0, 3800);
}

function comboTextLines(legs) {
  return legs.slice(0, 8).map((leg, index) => {
    return `${index + 1}. ${leg.outcome} · ${leg.question}`;
  });
}

function sharedTicketCaption(ticket, includeLink) {
  return sharedTicketText(ticket, includeLink).slice(0, 1024);
}

function ticketInlinePhotoResult(uid, ticket, includeLink) {
  const imageUrl = ticketImageUrl(uid, ticket.id, "jpg", ticket.updatedAt || ticket.createdAt);
  return {
    type: "photo",
    id: `ticket-${ticket.id}-${includeLink ? "link" : "private"}`,
    photo_url: imageUrl,
    thumbnail_url: imageUrl,
    photo_width: 840,
    photo_height: 1120,
    title: "發送 Polymarket 小票",
    description: `${ticket.outcome || "Outcome"} · ${formatCurrency(ticket.toWin)} to win`,
    caption: sharedTicketCaption(ticket, includeLink),
  };
}

async function sendTicketImage(response, uidParam, ticketIdParam, signature, format = "png") {
  const uid = decodePathPart(uidParam);
  const ticketId = decodePathPart(ticketIdParam);
  if (!uid || !ticketId || !constantEqual(signature, ticketImageSignature(uid, ticketId))) {
    sendJson(response, 403, { ok: false, error: "bad_image_signature" });
    return;
  }

  const user = await readUser(uid);
  const ticket = user.tickets.find((item) => item.id === ticketId);
  if (!ticket) {
    sendJson(response, 404, { ok: false, error: "ticket_not_found" });
    return;
  }

  const normalizedFormat = String(format).toLowerCase().startsWith("jp") ? "jpg" : "png";
  const image = await renderTicketImage(ticket, normalizedFormat);
  response.writeHead(200, {
    "content-type": normalizedFormat === "jpg" ? "image/jpeg" : "image/png",
    "content-length": image.length,
    "cache-control": "private, max-age=60",
  });
  response.end(image);
}

function ticketImageUrl(uid, ticketId, format = "jpg", version = "") {
  const safeUid = encodeURIComponent(uid);
  const safeTicketId = encodeURIComponent(ticketId);
  const signature = ticketImageSignature(uid, ticketId);
  const extension = String(format).toLowerCase().startsWith("jp") ? "jpg" : "png";
  const cacheKey = version ? `?v=${encodeURIComponent(String(version))}` : "";
  return `${config.publicUrl}/api/ticket-image/${safeUid}/${safeTicketId}/${signature}.${extension}${cacheKey}`;
}

function ticketImageSignature(uid, ticketId) {
  const secret = config.webhookSecret || config.botToken || "ticket-image";
  return createHmac("sha256", secret)
    .update(`${uid}:${ticketId}`)
    .digest("base64url")
    .slice(0, 32);
}

async function renderTicketImage(ticket, format = "png") {
  const image = sharp(Buffer.from(buildTicketSvg(ticket)));
  if (format === "jpg") {
    return image.flatten({ background: "#f4f6fb" }).jpeg({ quality: 90 }).toBuffer();
  }
  return image.png().toBuffer();
}

function buildTicketSvg(ticket) {
  const market = ticket.market || {};
  const outcomePrices = Array.isArray(market.outcomePrices) ? market.outcomePrices : [];
  const yesPrice = outcomePrices[0] ? Number(outcomePrices[0]) : null;
  const noPrice = outcomePrices[1] ? Number(outcomePrices[1]) : null;
  const comboLegs = Array.isArray(ticket.combo?.legs) ? ticket.combo.legs : [];
  const isCombo = comboLegs.length > 0;
  const displayTitle = isCombo ? `${ticket.combo.pickCount || comboLegs.length} pick combo` : ticket.title;
  const questionLines = wrapSvgText(displayTitle, 38, 3);
  const headerLines = wrapSvgText(displayTitle, 25, 2);
  const date = formatImageDate(ticket.createdAt);
  const verification = ticket.verification || { status: "unverified", label: "未驗證" };
  const verifyColor = verification.status === "verified" ? "#146d48" : verification.status === "error" ? "#8c2a2a" : "#8b5600";
  const verifyTextColor = verification.status === "verified" ? "#dff7ec" : verification.status === "error" ? "#ffe3e3" : "#fff1cf";
  const bodyMarkup = isCombo
    ? svgComboTicketBody(ticket, comboLegs)
    : `
  ${svgTextBlock(questionLines, 116, 290, { size: 34, weight: 850, color: "#626878", lineHeight: 47 })}
  <rect x="116" y="394" width="122" height="84" rx="18" fill="#eef2ff"/>
  <text x="177" y="449" fill="#3157f6" font-family="${svgFont()}" font-size="38" font-weight="950" text-anchor="middle">${escapeXml(truncateText(ticket.outcome || "Outcome", 10))}</text>
  <text x="702" y="451" fill="#1f232b" font-family="${svgFont()}" font-size="42" font-weight="950" text-anchor="end">${escapeXml(formatPrice(ticket.avgPrice))}</text>
  <text x="116" y="546" fill="#626878" font-family="${svgFont()}" font-size="28" font-weight="850">Yes ${escapeXml(formatProbability(yesPrice))}</text>
  <text x="702" y="546" fill="#626878" font-family="${svgFont()}" font-size="28" font-weight="850" text-anchor="end">No ${escapeXml(formatProbability(noPrice))}</text>`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="840" height="1120" viewBox="0 0 840 1120">
  <defs>
    <linearGradient id="ticketBlue" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#3157f6"/>
      <stop offset="100%" stop-color="#2447e6"/>
    </linearGradient>
    <linearGradient id="topBlue" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#3157f6"/>
      <stop offset="100%" stop-color="#5875f6"/>
    </linearGradient>
    <filter id="shadow" x="-20%" y="-20%" width="140%" height="140%">
      <feDropShadow dx="0" dy="18" stdDeviation="24" flood-color="#253a7c" flood-opacity="0.18"/>
    </filter>
  </defs>
  <rect width="840" height="1120" rx="36" fill="#f4f6fb"/>
  <rect x="30" y="34" width="780" height="1038" rx="34" fill="url(#ticketBlue)" filter="url(#shadow)"/>
  <rect x="30" y="34" width="780" height="196" rx="34" fill="url(#topBlue)"/>
  <path d="M30 190h780v76H30z" fill="url(#topBlue)"/>

  <rect x="70" y="86" width="58" height="58" rx="14" fill="#fff"/>
  <path d="M79 105 99 95l20 10v20l-20 10-20-10v-20z" fill="#3157f6"/>
  ${svgTextBlock(headerLines, 150, 103, { size: 30, weight: 900, color: "#ffffff", lineHeight: 37 })}
  <text x="690" y="116" fill="#ffffff" fill-opacity="0.94" font-family="${svgFont()}" font-size="26" font-weight="850" text-anchor="middle">${escapeXml(shortAddress(ticket.wallet))}</text>

  <rect x="70" y="210" width="700" height="666" rx="22" fill="#ffffff"/>
  ${bodyMarkup}

  <line x1="120" y1="642" x2="720" y2="642" stroke="#d5dbea" stroke-width="4" stroke-dasharray="18 16" stroke-linecap="butt"/>
  <circle cx="70" cy="642" r="36" fill="url(#ticketBlue)"/>
  <circle cx="770" cy="642" r="36" fill="url(#ticketBlue)"/>

  <text x="116" y="736" fill="#1f232b" font-family="${svgFont()}" font-size="32" font-weight="900">${escapeXml(formatCurrency(ticket.stake))} to win</text>
  <text x="116" y="820" fill="#3157f6" font-family="${svgFont()}" font-size="76" font-weight="950">${escapeXml(formatCurrency(ticket.toWin))}</text>
  <rect x="590" y="745" width="132" height="80" rx="40" fill="#edf1ff"/>
  <text x="656" y="796" fill="#3157f6" font-family="${svgFont()}" font-size="34" font-weight="950" text-anchor="middle">${escapeXml(formatOdds(ticket.odds))}</text>

  <rect x="70" y="914" width="128" height="54" rx="27" fill="${verifyColor}" fill-opacity="0.76"/>
  <text x="134" y="950" fill="${verifyTextColor}" font-family="${svgFont()}" font-size="25" font-weight="900" text-anchor="middle">${escapeXml(verification.label || "未知")}</text>
  <rect x="556" y="914" width="174" height="54" rx="27" fill="#ffffff" fill-opacity="0.16"/>
  <text x="643" y="950" fill="#ffffff" fill-opacity="0.9" font-family="${svgFont()}" font-size="25" font-weight="900" text-anchor="middle">${escapeXml(date)}</text>
  <text x="420" y="1020" fill="#ffffff" fill-opacity="0.74" font-family="${svgFont()}" font-size="22" font-weight="850" text-anchor="middle">Polymarket Ticket Wallet</text>
</svg>`;
}

function svgTextBlock(lines, x, y, options) {
  const { size, weight, color, lineHeight } = options;
  const tspans = lines
    .map((line, index) => `<tspan x="${x}" y="${y + index * lineHeight}">${escapeXml(line)}</tspan>`)
    .join("");
  return `<text fill="${color}" font-family="${svgFont()}" font-size="${size}" font-weight="${weight}" line-height="${lineHeight}">${tspans}</text>`;
}

function svgComboTicketBody(ticket, legs) {
  const visibleLegs = legs.slice(0, 4);
  const rows = visibleLegs.map((leg, index) => svgComboLegRow(leg, index, 328 + index * 64)).join("");
  const overflow = legs.length > visibleLegs.length
    ? `<text x="116" y="${328 + visibleLegs.length * 64 + 34}" fill="#626878" font-family="${svgFont()}" font-size="22" font-weight="850">+${legs.length - visibleLegs.length} more picks</text>`
    : "";

  return `
  <rect x="116" y="274" width="138" height="62" rx="16" fill="#eef2ff"/>
  <text x="185" y="314" fill="#3157f6" font-family="${svgFont()}" font-size="29" font-weight="950" text-anchor="middle">${escapeXml(ticket.combo?.pickCount || legs.length)} Picks</text>
  <text x="702" y="315" fill="#1f232b" font-family="${svgFont()}" font-size="36" font-weight="950" text-anchor="end">${escapeXml(formatPrice(ticket.avgPrice))}</text>
  ${rows}
  ${overflow}`;
}

function svgComboLegRow(leg, index, y) {
  const question = truncateText(leg.question || leg.marketSlug || "Market", 44);
  return `
  <rect x="116" y="${y}" width="588" height="52" rx="13" fill="#f7f9ff" stroke="#dde3f0"/>
  <rect x="132" y="${y + 10}" width="64" height="32" rx="8" fill="#eef2ff"/>
  <text x="164" y="${y + 32}" fill="#3157f6" font-family="${svgFont()}" font-size="20" font-weight="950" text-anchor="middle">${escapeXml(leg.outcome || "Pick")}</text>
  <text x="212" y="${y + 32}" fill="#626878" font-family="${svgFont()}" font-size="21" font-weight="850">${escapeXml(index + 1)}. ${escapeXml(question)}</text>
  <text x="684" y="${y + 32}" fill="#1f232b" font-family="${svgFont()}" font-size="21" font-weight="950" text-anchor="end">${escapeXml(formatPrice(leg.price))}</text>`;
}

function wrapSvgText(value, maxChars, maxLines) {
  const words = String(value || "Polymarket 小票").split(/\s+/).filter(Boolean);
  const lines = [];
  let line = "";
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (candidate.length > maxChars && line) {
      lines.push(line);
      line = word;
    } else {
      line = candidate;
    }
    if (lines.length === maxLines) break;
  }
  if (line && lines.length < maxLines) lines.push(line);
  if (lines.length > maxLines) lines.length = maxLines;
  if (lines.length === maxLines && words.join(" ").length > lines.join(" ").length) {
    lines[maxLines - 1] = truncateText(lines[maxLines - 1], Math.max(6, maxChars - 3));
  }
  return lines.length ? lines : ["Polymarket 小票"];
}

function svgFont() {
  return "Inter, Noto Sans TC, Noto Sans, Arial, sans-serif";
}

function truncateText(value, max) {
  const text = String(value || "");
  return text.length > max ? `${text.slice(0, Math.max(0, max - 3))}...` : text;
}

async function sendStatic(response, entry) {
  const file = path.join(APP_ROOT, entry.file);
  try {
    const [content, info] = await Promise.all([readFile(file), stat(file)]);
    response.writeHead(200, {
      "content-type": entry.type,
      "content-length": content.length,
      "cache-control": "no-store",
      "last-modified": info.mtime.toUTCString(),
    });
    response.end(content);
  } catch {
    sendJson(response, 404, { ok: false, error: "static_not_found" });
  }
}

async function readJsonBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 1_000_000) throw new HttpError(413, "body_too_large");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "bad_json");
  }
}

function sendJson(response, statusCode, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  response.end(body);
}

function redirect(response, location) {
  response.writeHead(302, { location });
  response.end();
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

function extractPolymarketTicketUrl(text) {
  const urls = (String(text).match(/https?:\/\/[^\s<>"']+/gi) || []).map((url) =>
    url.replace(/[),.，。]+$/g, ""),
  );
  return urls.find((url) => {
    try {
      const parsed = new URL(url);
      const host = parsed.hostname.replace(/^www\./, "").toLowerCase();
      return (
        (host === "polymarket.com" && (parsed.pathname.startsWith("/share/") || parsed.pathname.startsWith("/r/"))) ||
        (host === "poly.market" && /^\/[A-Za-z0-9_-]+\/?$/.test(parsed.pathname))
      );
    } catch {
      return false;
    }
  });
}

function decodeHtmlEntities(value) {
  return String(value)
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function parseJsonArray(value) {
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(String(value || "[]"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function numericString(value) {
  const number = Number(value);
  return Number.isFinite(number) ? String(value) : "";
}

function numberOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function normalizeTargetChat(value) {
  const chatId = String(value || "").trim();
  if (!chatId) throw new AppError("missing_chat_id", "請輸入目標聊天室 chat id");
  if (chatId.length > 80) throw new AppError("bad_chat_id", "chat id 太長");
  if (chatId.startsWith("@")) {
    if (!/^@[A-Za-z0-9_]{5,64}$/.test(chatId)) {
      throw new AppError("bad_chat_id", "公開聊天室 username 格式不正確");
    }
    return chatId;
  }
  if (!/^-?\d{5,30}$/.test(chatId)) {
    throw new AppError("bad_chat_id", "chat id 格式不正確，請用 /chatid 取得");
  }
  return chatId;
}

function safeFilename(value) {
  return String(value).replace(/[^a-z0-9_-]+/gi, "-").replace(/^-|-$/g, "") || "uid";
}

function createTicketId() {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function sameLower(a, b) {
  return String(a || "").toLowerCase() === String(b || "").toLowerCase();
}

function trimSlash(value) {
  return String(value || "").replace(/\/+$/g, "");
}

function formatCurrency(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "$0";
  return `$${number.toLocaleString("en-US", { maximumFractionDigits: 4 })}`;
}

function formatPrice(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "-";
  return number.toFixed(4).replace(/0+$/g, "").replace(/\.$/, "");
}

function formatProbability(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "-";
  return `${Math.round(number * 1000) / 10}%`;
}

function formatOdds(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "-";
  return `${number.toFixed(number >= 10 ? 1 : 2)}x`;
}

function formatImageDate(value) {
  if (!value) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return "-";
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hour = String(date.getHours()).padStart(2, "0");
  const minute = String(date.getMinutes()).padStart(2, "0");
  return `${month}/${day} ${hour}:${minute}`;
}

function shortAddress(value, max = 14) {
  const text = String(value || "");
  if (text.length <= max) return text || "wallet";
  return `${text.slice(0, 6)}...${text.slice(-4)}`;
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function decodePathPart(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return "";
  }
}

function friendlyError(error) {
  if (error instanceof AppError || error instanceof HttpError) return error.message;
  return "請稍後再試";
}

function cleanTelegramError(message = "") {
  return String(message)
    .replace(/^sendMessage:\s*/i, "")
    .replace(/^sendPhoto:\s*/i, "")
    .replace(/^savePreparedInlineMessage:\s*/i, "")
    .replace(/bot\d+:[A-Za-z0-9_-]+/g, "bot<redacted>")
    .slice(0, 240);
}

function constantEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

class AppError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}
