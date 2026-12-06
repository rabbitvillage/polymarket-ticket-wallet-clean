const tg = window.Telegram?.WebApp;

const state = {
  tickets: [],
  user: null,
  filter: "all",
  query: "",
  loading: false,
  view: "wallet",
};

const els = {};

document.addEventListener("DOMContentLoaded", () => {
  cacheElements();
  bootTelegram();
  bindEvents();
  loadTickets();
});

function cacheElements() {
  [
    "refreshButton",
    "addButton",
    "pageTitle",
    "walletView",
    "importView",
    "emptyAddButton",
    "shareInput",
    "importButton",
    "metricTickets",
    "metricVerified",
    "metricStake",
    "metricPayout",
    "searchInput",
    "filterTabs",
    "userLabel",
    "syncLabel",
    "ticketStack",
    "emptyState",
    "ticketDialog",
    "dialogTitle",
    "dialogBody",
    "closeDialogButton",
    "bottomTabs",
    "toast",
  ].forEach((id) => {
    els[id] = document.getElementById(id);
  });
}

function bootTelegram() {
  if (!tg) return;
  tg.ready();
  tg.expand();
  tg.setHeaderColor("#3157f6");
  tg.setBackgroundColor("#f4f6fb");
}

function bindEvents() {
  els.refreshButton.addEventListener("click", loadTickets);
  els.addButton.addEventListener("click", () => switchView("import"));
  els.emptyAddButton.addEventListener("click", () => switchView("import"));
  els.importButton.addEventListener("click", importLink);
  els.shareInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      importLink();
    }
  });

  els.searchInput.addEventListener("input", (event) => {
    state.query = event.target.value.trim().toLowerCase();
    render();
  });

  els.filterTabs.addEventListener("click", (event) => {
    const button = event.target.closest("[data-filter]");
    if (!button) return;
    state.filter = button.dataset.filter;
    [...els.filterTabs.querySelectorAll("button")].forEach((tab) => {
      tab.classList.toggle("is-active", tab === button);
    });
    render();
  });

  els.bottomTabs.addEventListener("click", (event) => {
    const button = event.target.closest("[data-view]");
    if (!button) return;
    switchView(button.dataset.view);
  });

  els.ticketStack.addEventListener("click", (event) => {
    const actionButton = event.target.closest("[data-action]");
    if (actionButton) {
      event.stopPropagation();
      handleAction(actionButton);
      return;
    }

    const card = event.target.closest("[data-ticket-id]");
    if (card) openTicket(card.dataset.ticketId);
  });

  els.closeDialogButton.addEventListener("click", () => els.ticketDialog.close());
  els.ticketDialog.addEventListener("click", (event) => {
    if (event.target === els.ticketDialog) els.ticketDialog.close();
  });

  tg?.BackButton?.onClick?.(() => switchView("wallet"));
}

async function loadTickets() {
  setLoading(true);
  try {
    const payload = await api("/api/tickets");
    state.tickets = Array.isArray(payload.tickets) ? payload.tickets : [];
    state.user = payload.user || null;
    els.syncLabel.textContent = `同步於 ${formatTime(new Date())}`;
  } catch (error) {
    toast(error.message || "讀取失敗");
  } finally {
    setLoading(false);
    render();
  }
}

async function importLink() {
  const url = els.shareInput.value.trim();
  if (!url) {
    toast("先貼上 Polymarket share link");
    return;
  }

  setLoading(true);
  try {
    const payload = await api("/api/tickets/import", {
      method: "POST",
      body: JSON.stringify({ url }),
    });
    const ticket = payload.ticket;
    state.tickets = [ticket, ...state.tickets.filter((item) => item.id !== ticket.id)];
    els.shareInput.value = "";
    els.syncLabel.textContent = `同步於 ${formatTime(new Date())}`;
    toast(payload.created ? "已收藏小票" : "已更新小票");
    switchView("wallet", { renderAfter: false });
    render();
    tg?.HapticFeedback?.notificationOccurred("success");
  } catch (error) {
    toast(error.message || "匯入失敗");
    tg?.HapticFeedback?.notificationOccurred("error");
  } finally {
    setLoading(false);
  }
}

async function handleAction(button) {
  const ticket = state.tickets.find((item) => item.id === button.dataset.id);
  if (!ticket) return;

  if (button.dataset.action === "open") {
    window.open(ticket.sourceUrl, "_blank", "noopener");
    return;
  }

  if (button.dataset.action === "copy") {
    await copyText(ticket.sourceUrl);
    toast("連結已複製");
    return;
  }

  if (button.dataset.action === "send") {
    await shareTicket(ticket);
    return;
  }

  if (button.dataset.action === "delete") {
    if (!confirm(`刪除「${ticket.title}」？`)) return;
    await api(`/api/tickets/${encodeURIComponent(ticket.id)}`, { method: "DELETE" });
    state.tickets = state.tickets.filter((item) => item.id !== ticket.id);
    toast("已刪除");
    render();
  }
}

function openTicket(id) {
  const ticket = state.tickets.find((item) => item.id === id);
  if (!ticket) return;

  els.dialogTitle.textContent = ticket.title || "Polymarket 小票";
  els.dialogBody.innerHTML = `
    <dl class="detail-grid">
      ${detailRow("選項", ticket.outcome)}
      ${detailRow("本金", formatCurrency(ticket.stake))}
      ${detailRow("可贏", formatCurrency(ticket.toWin))}
      ${detailRow("平均價格", formatPrice(ticket.avgPrice))}
      ${detailRow("目前價格", formatPrice(ticket.currentPrice))}
      ${detailRow("驗證", ticket.verification?.label || "未知")}
      ${detailRow("Wallet", shortAddress(ticket.wallet, 18))}
      ${detailRow("Market", ticket.marketSlug)}
      ${detailRow("建立", formatDate(ticket.createdAt))}
    </dl>
    ${comboDetail(ticket)}
    <div class="dialog-actions">
      <button class="ghost-button" type="button" data-dialog-copy="${escapeAttr(ticket.sourceUrl)}">
        <i data-lucide="copy"></i><span>複製連結</span>
      </button>
      <button class="ghost-button" type="button" data-dialog-share="${escapeAttr(ticket.id)}">
        <i data-lucide="send"></i><span>選聊天室</span>
      </button>
      <a class="primary-link" href="${escapeAttr(ticket.sourceUrl)}" target="_blank" rel="noopener">
        <i data-lucide="external-link"></i><span>打開 Polymarket</span>
      </a>
    </div>
    <form class="send-panel" data-send-ticket="${escapeAttr(ticket.id)}">
      <label class="send-chat-field">
        <span>發送到聊天室</span>
        <input name="chatId" type="text" inputmode="text" placeholder="貼上 chat id 或 @channelusername" autocomplete="off" />
      </label>
      <label class="check-row">
        <input name="includeLink" type="checkbox" />
        <span>附上 Polymarket 原始連結</span>
      </label>
      <button class="primary-button" type="submit">
        <i data-lucide="send"></i><span>發送小票圖片</span>
      </button>
    </form>
  `;

  const copyButton = els.dialogBody.querySelector("[data-dialog-copy]");
  copyButton.addEventListener("click", async () => {
    await copyText(copyButton.dataset.dialogCopy);
    toast("連結已複製");
  });

  const shareButton = els.dialogBody.querySelector("[data-dialog-share]");
  shareButton.addEventListener("click", () => shareTicket(ticket));

  const sendForm = els.dialogBody.querySelector("[data-send-ticket]");
  sendForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    await sendTicket(sendForm, ticket.id);
  });

  els.ticketDialog.showModal();
  refreshIcons();
}

async function sendTicket(form, ticketId) {
  const button = form.querySelector('button[type="submit"]');
  const chatId = form.elements.chatId.value.trim();
  const includeLink = form.elements.includeLink.checked;
  if (!chatId) {
    toast("請輸入目標 chat id");
    return;
  }

  button.disabled = true;
  try {
    await api(`/api/tickets/${encodeURIComponent(ticketId)}/send`, {
      method: "POST",
      body: JSON.stringify({ chatId, includeLink }),
    });
    toast(includeLink ? "已發送小票圖片，包含連結" : "已發送小票圖片，未包含連結");
    tg?.HapticFeedback?.notificationOccurred("success");
  } catch (error) {
    toast(error.message || "發送失敗");
    tg?.HapticFeedback?.notificationOccurred("error");
  } finally {
    button.disabled = false;
  }
}

function render() {
  renderView();
  renderIdentity();
  renderMetrics();
  renderTickets();
  refreshIcons();
}

function switchView(view, options = {}) {
  if (!["wallet", "import"].includes(view)) return;
  state.view = view;
  if (view === "import") {
    setTimeout(() => els.shareInput.focus(), 60);
  }
  if (options.renderAfter !== false) render();
}

function renderView() {
  const isWallet = state.view === "wallet";
  els.walletView.classList.toggle("is-active", isWallet);
  els.importView.classList.toggle("is-active", !isWallet);
  els.walletView.hidden = !isWallet;
  els.importView.hidden = isWallet;
  els.pageTitle.textContent = isWallet ? "票夾" : "新增小票";
  els.refreshButton.hidden = !isWallet;
  els.addButton.hidden = !isWallet;

  [...els.bottomTabs.querySelectorAll("[data-view]")].forEach((button) => {
    button.classList.toggle("is-active", button.dataset.view === state.view);
  });

  if (tg?.BackButton) {
    if (isWallet) tg.BackButton.hide();
    else tg.BackButton.show();
  }
}

function renderIdentity() {
  const user = state.user?.telegram || {};
  const name = [user.first_name, user.last_name].filter(Boolean).join(" ") || user.username;
  els.userLabel.textContent = name ? `${name} 的票夾` : "Telegram Mini App";
}

function renderMetrics() {
  const totals = state.tickets.reduce(
    (acc, ticket) => {
      acc.stake += Number(ticket.stake) || 0;
      acc.payout += Number(ticket.toWin) || 0;
      if (ticket.verification?.status === "verified") acc.verified += 1;
      return acc;
    },
    { stake: 0, payout: 0, verified: 0 },
  );

  els.metricTickets.textContent = state.tickets.length;
  els.metricVerified.textContent = totals.verified;
  els.metricStake.textContent = formatCurrency(totals.stake);
  els.metricPayout.textContent = formatCurrency(totals.payout);
}

function renderTickets() {
  const tickets = filteredTickets();
  els.emptyState.hidden = tickets.length > 0 || state.loading;
  els.ticketStack.innerHTML = tickets.map(renderTicket).join("");
}

function filteredTickets() {
  return state.tickets
    .filter((ticket) => {
      if (state.filter === "all") return true;
      if (state.filter === "verified") return ticket.verification?.status === "verified";
      return ticket.status === state.filter;
    })
    .filter((ticket) => {
      if (!state.query) return true;
      const haystack = [
        ticket.title,
        ticket.outcome,
        ticket.wallet,
        ticket.marketSlug,
        ticket.verification?.label,
        ...(ticket.combo?.legs || []).flatMap((leg) => [leg.question, leg.outcome, leg.marketSlug]),
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(state.query);
    })
    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
}

function renderTicket(ticket, index) {
  const market = ticket.market || {};
  const status = ticket.status || "saved";
  const verification = ticket.verification || { status: "unverified", label: "未驗證" };
  const imageStyle = market.image ? ` style="--market-image: url('${escapeAttr(market.image)}')"` : "";
  const outcomePrices = Array.isArray(market.outcomePrices) ? market.outcomePrices : [];
  const yesPrice = outcomePrices[0] ? Number(outcomePrices[0]) : null;
  const noPrice = outcomePrices[1] ? Number(outcomePrices[1]) : null;
  const isCombo = Array.isArray(ticket.combo?.legs) && ticket.combo.legs.length > 0;
  const ticketBody = isCombo
    ? comboCardBody(ticket)
    : `
          <p class="market-question">${escapeHtml(ticket.title)}</p>
          <div class="outcome-row">
            <span class="outcome-badge">${escapeHtml(ticket.outcome || "Outcome")}</span>
            <strong>${escapeHtml(formatPrice(ticket.avgPrice))}</strong>
          </div>
          <div class="price-row">
            <span>Yes ${formatProbability(yesPrice)}</span>
            <span>No ${formatProbability(noPrice)}</span>
          </div>
        `;

  return `
    <article class="ticket-card is-${escapeAttr(status)}" data-ticket-id="${escapeAttr(ticket.id)}" style="--stack-index:${index}; --stack-z:${100 - index}">
      <div class="ticket-top"${imageStyle}>
        <div class="ticket-shade"></div>
        <div class="ticket-title-row">
          <span class="pm-mark" aria-hidden="true"></span>
          <span>${escapeHtml(shortTitle(ticket.title))}</span>
        </div>
        <span class="wallet-label">${escapeHtml(shortAddress(ticket.wallet))}</span>
      </div>

      <div class="ticket-paper">
        <div class="ticket-body">
          ${ticketBody}
        </div>

        <div class="tear-line"></div>

        <div class="ticket-bottom">
          <div>
            <p class="stake-label">${escapeHtml(formatCurrency(ticket.stake))} to win</p>
            <p class="payout-value">${escapeHtml(formatCurrency(ticket.toWin))}</p>
          </div>
          <span class="odds-pill">${escapeHtml(formatOdds(ticket.odds))}</span>
        </div>
      </div>

      <div class="card-footer">
        <span class="verify-pill verify-${escapeAttr(verification.status)}">${escapeHtml(verification.label)}</span>
        <span class="date-pill">${escapeHtml(formatDate(ticket.createdAt))}</span>
        <div class="card-actions">
          ${cardButton("copy", ticket.id, "copy", "複製連結")}
          ${cardButton("send", ticket.id, "send", "發送到聊天室")}
          ${cardButton("open", ticket.id, "external-link", "打開")}
          ${cardButton("delete", ticket.id, "trash-2", "刪除")}
        </div>
      </div>
    </article>
  `;
}

async function shareTicket(ticket) {
  if (tg?.shareMessage) {
    try {
      const payload = await api(`/api/tickets/${encodeURIComponent(ticket.id)}/prepare-share`, {
        method: "POST",
        body: JSON.stringify({ includeLink: false }),
      });
      tg.shareMessage(payload.messageId, (sent) => {
        toast(sent ? "已送出小票圖片" : "已取消發送");
      });
      tg?.HapticFeedback?.impactOccurred("light");
      return;
    } catch (error) {
      toast("改用 Telegram 分享選單");
    }
  }

  if (tg?.switchInlineQuery) {
    try {
      tg.switchInlineQuery(ticket.id, ["users", "groups", "channels"]);
      toast("選擇聊天室後點選小票圖片送出");
      tg?.HapticFeedback?.impactOccurred("light");
      return;
    } catch {
      // Fall through to Telegram's generic share sheet below.
    }
  }

  const shareUrl = `https://t.me/share/url?text=${encodeURIComponent(ticketShareText(ticket, false))}`;
  if (tg?.openTelegramLink) {
    tg.openTelegramLink(shareUrl);
  } else {
    window.open(shareUrl, "_blank", "noopener");
  }
}

function ticketShareText(ticket, includeLink) {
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
    lines.push("", ...ticket.combo.legs.map((leg, index) => {
      return `${index + 1}. ${leg.outcome} · ${leg.question}`;
    }));
  }

  if (includeLink) lines.push("", ticket.sourceUrl);
  return lines.join("\n").slice(0, 1000);
}

function comboCardBody(ticket) {
  const legs = ticket.combo.legs.slice(0, 4);
  return `
    <div class="combo-card-head">
      <span class="outcome-badge combo-badge">${escapeHtml(ticket.combo.pickCount || legs.length)} Picks</span>
      <strong>${escapeHtml(formatPrice(ticket.avgPrice))}</strong>
    </div>
    <ol class="combo-legs compact">
      ${legs.map((leg) => comboLegItem(leg)).join("")}
    </ol>
  `;
}

function comboDetail(ticket) {
  const legs = ticket.combo?.legs || [];
  if (!legs.length) return "";
  return `
    <section class="combo-detail" aria-label="Combo picks">
      <h3>Combo Picks</h3>
      <ol class="combo-legs">
        ${legs.map((leg) => comboLegItem(leg)).join("")}
      </ol>
    </section>
  `;
}

function comboLegItem(leg) {
  return `
    <li class="combo-leg">
      <span class="combo-leg-outcome">${escapeHtml(leg.outcome || "Pick")}</span>
      <span class="combo-leg-question">${escapeHtml(leg.question || leg.marketSlug || "Market")}</span>
      <span class="combo-leg-price">${escapeHtml(formatPrice(leg.price))}</span>
    </li>
  `;
}

function cardButton(action, id, icon, label) {
  return `
    <button class="icon-button mini" type="button" data-action="${escapeAttr(action)}" data-id="${escapeAttr(id)}" title="${escapeAttr(label)}" aria-label="${escapeAttr(label)}">
      <i data-lucide="${escapeAttr(icon)}"></i>
    </button>
  `;
}

async function api(path, options = {}) {
  const headers = {
    "content-type": "application/json",
    ...(options.headers || {}),
  };
  const initData = tg?.initData || "";
  if (initData) headers.authorization = `tma ${initData}`;

  const response = await fetch(path, { ...options, headers });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.ok === false) {
    throw new Error(apiErrorMessage(payload.error || payload.message || response.statusText));
  }
  return payload;
}

function apiErrorMessage(code) {
  const messages = {
    telegram_auth_required: "請從 Telegram 裡打開 Mini App",
    bad_telegram_auth: "Telegram 驗證失敗，請重新打開票夾",
    telegram_auth_expired: "登入已過期，請重新打開票夾",
    ticket_not_found: "找不到這張小票",
    telegram_disabled: "Telegram 發送尚未啟用",
    missing_chat_id: "請輸入目標聊天室",
    bad_chat_id: "chat id 格式不正確",
    telegram_send_failed: "Telegram 發送失敗",
    telegram_share_unavailable: "Telegram 分享選單暫時不可用",
    not_share_url: "請貼上 Polymarket 小票連結",
    bad_route: "只支援 Polymarket share 或 r 短鏈",
    short_link_failed: "短連結解析失敗",
    combo_payload_missing: "短連結裡沒有可解析的小票資料",
    bad_combo_payload: "combo 小票資料解析失敗",
    bad_combo_legs: "combo 小票內容不完整",
  };
  return messages[code] || code || "請稍後再試";
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.left = "-9999px";
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand("copy");
    textarea.remove();
  }
}

function setLoading(loading) {
  state.loading = loading;
  els.importButton.disabled = loading;
  els.refreshButton.disabled = loading;
  els.syncLabel.textContent = loading ? "同步中" : els.syncLabel.textContent;
}

function detailRow(label, value) {
  return `
    <dt>${escapeHtml(label)}</dt>
    <dd>${escapeHtml(value ?? "-")}</dd>
  `;
}

function shortTitle(value) {
  const text = String(value || "Polymarket");
  return text.length > 34 ? `${text.slice(0, 34)}...` : text;
}

function shortAddress(value, max = 14) {
  const text = String(value || "");
  if (text.length <= max) return text || "wallet";
  return `${text.slice(0, 6)}...${text.slice(-4)}`;
}

function formatCurrency(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "$0";
  return `$${number.toLocaleString("en-US", {
    minimumFractionDigits: number % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 4,
  })}`;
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

function formatDate(value) {
  if (!value) return "-";
  return new Intl.DateTimeFormat("zh-TW", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(value));
}

function formatTime(value) {
  return new Intl.DateTimeFormat("zh-TW", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(value);
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function escapeAttr(value) {
  return escapeHtml(value).replace(/`/g, "&#096;");
}

let toastTimer = 0;
function toast(message) {
  clearTimeout(toastTimer);
  els.toast.textContent = message;
  els.toast.classList.add("is-visible");
  toastTimer = setTimeout(() => {
    els.toast.classList.remove("is-visible");
  }, 2600);
}

function refreshIcons() {
  if (window.lucide) window.lucide.createIcons();
}
