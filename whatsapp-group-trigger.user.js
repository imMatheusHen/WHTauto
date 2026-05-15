// ==UserScript==
// @name         WhatsApp Current Chat Trigger
// @namespace    https://github.com/openai/codex
// @version      0.6.1
// @description  Replies in the current WhatsApp chat when watched senders post trigger messages.
// @match        https://web.whatsapp.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @run-at       document-idle
// ==/UserScript==

(function () {
  "use strict";

  if (window.__waCurrentChatTriggerLoaded) {
    return;
  }
  window.__waCurrentChatTriggerLoaded = true;

  const STORAGE_KEY = "wa-current-chat-trigger-config";
  const LEGACY_STORAGE_KEY = "wa-group-trigger-config";
  const PANEL_ID = "wa-current-chat-trigger-panel";
  const MAX_LOG_LINES = 18;
  const MAX_SEEN_IDS = 500;
  const MESSAGE_TAIL_SIZE = 10;
  const CHAT_OPEN_GRACE_MS = 120000;
  const QUOTED_MESSAGE_SELECTOR = [
    '[data-testid="quoted-message"]',
    '[data-testid="quoted-msg"]',
    '[data-testid*="quote"]',
    '[data-testid*="quoted"]',
    '[aria-label*="Mensagem citada"]',
    '[aria-label*="mensagem citada"]',
    '[aria-label*="Responder a"]',
    '[aria-label*="responder a"]',
    '[aria-label*="Quoted"]',
    '[aria-label*="quoted"]',
    '[aria-label*="citada"]',
    '[aria-label*="Citada"]',
    '[aria-label*="respondida"]',
    '[aria-label*="Respondida"]',
  ].join(", ");

  const DEFAULT_CONFIG = {
    active: false,
    anySender: true,
    watchedSenders: "",
    triggers: "",
    responses: "sim",
    matchMode: "contains",
    cooldownMs: 4000,
    senderCooldownMs: 15000,
    duplicateWindowMs: 20000,
    maxRepliesPerWindow: 3,
    replyWindowMs: 60000,
    randomDelayMinMs: 200,
    randomDelayMaxMs: 900,
    blockWhileTyping: true,
    singlePendingReply: true,
    debug: true,
    panelPosition: null,
  };

  const state = {
    config: null,
    started: false,
    panel: null,
    ui: {},
    observer: null,
    pollTimer: null,
    scanTimer: null,
    autoSaveTimer: null,
    currentChatKey: "",
    chatOpenedAt: 0,
    seenIds: new Set(),
    recentSenders: [],
    logLines: [],
    pendingReply: false,
    lastReplyAt: 0,
    replyHistory: [],
    lastReplyBySender: new Map(),
    lastTriggerBySignature: new Map(),
    dragSuppressClickUntil: 0,
  };

  const storage = {
    get(key, fallbackValue) {
      try {
        if (typeof GM_getValue === "function") {
          return GM_getValue(key, fallbackValue);
        }
      } catch (error) {
        console.warn("[WA Trigger] GM_getValue failed:", error);
      }

      try {
        const raw = window.localStorage.getItem(key);
        return raw == null ? fallbackValue : JSON.parse(raw);
      } catch (error) {
        console.warn("[WA Trigger] localStorage read failed:", error);
        return fallbackValue;
      }
    },
    set(key, value) {
      try {
        if (typeof GM_setValue === "function") {
          GM_setValue(key, value);
          return;
        }
      } catch (error) {
        console.warn("[WA Trigger] GM_setValue failed:", error);
      }

      try {
        window.localStorage.setItem(key, JSON.stringify(value));
      } catch (error) {
        console.warn("[WA Trigger] localStorage write failed:", error);
      }
    },
  };

  state.config = loadConfig();

  function loadConfig() {
    const saved = storage.get(STORAGE_KEY, null) || storage.get(LEGACY_STORAGE_KEY, {});
    return normalizeConfig({ ...DEFAULT_CONFIG, ...(saved || {}) });
  }

  function normalizeConfig(config) {
    const minDelay = toPositiveNumber(config.randomDelayMinMs, DEFAULT_CONFIG.randomDelayMinMs);
    const maxDelay = Math.max(minDelay, toPositiveNumber(config.randomDelayMaxMs, DEFAULT_CONFIG.randomDelayMaxMs));

    return {
      active: Boolean(config.active),
      anySender: config.anySender !== false,
      watchedSenders: String(config.watchedSenders || "").trim(),
      triggers: String(config.triggers || "").trim(),
      responses: String(config.responses || "").trim(),
      matchMode: config.matchMode === "exact" ? "exact" : "contains",
      cooldownMs: toPositiveNumber(config.cooldownMs, DEFAULT_CONFIG.cooldownMs),
      senderCooldownMs: toPositiveNumber(config.senderCooldownMs, DEFAULT_CONFIG.senderCooldownMs),
      duplicateWindowMs: toPositiveNumber(config.duplicateWindowMs, DEFAULT_CONFIG.duplicateWindowMs),
      maxRepliesPerWindow: toPositiveNumber(config.maxRepliesPerWindow, DEFAULT_CONFIG.maxRepliesPerWindow),
      replyWindowMs: toPositiveNumber(config.replyWindowMs, DEFAULT_CONFIG.replyWindowMs),
      randomDelayMinMs: minDelay,
      randomDelayMaxMs: maxDelay,
      blockWhileTyping: config.blockWhileTyping !== false,
      singlePendingReply: config.singlePendingReply !== false,
      debug: config.debug !== false,
      panelPosition: normalizePanelPosition(config.panelPosition),
    };
  }

  function normalizePanelPosition(position) {
    if (!position || typeof position !== "object") {
      return null;
    }

    const left = Number(position.left);
    const top = Number(position.top);
    if (!Number.isFinite(left) || !Number.isFinite(top)) {
      return null;
    }

    return { left: Math.max(0, left), top: Math.max(0, top) };
  }

  function saveConfig(nextConfig, options = {}) {
    const previousActive = state.config.active;
    state.config = normalizeConfig(nextConfig);
    storage.set(STORAGE_KEY, state.config);

    if (options.render !== false) {
      renderConfig();
    }

    if (!previousActive && state.config.active) {
      syncCurrentChat(true);
      attachObserver();
      scheduleScan(150);
    }

    refreshStatus();

    if (!options.silent) {
      log("Configuracao salva.");
    }
  }

  function toPositiveNumber(value, fallbackValue) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallbackValue;
  }

  function msToSeconds(value) {
    return (Number(value) || 0) / 1000;
  }

  function secondsToMs(value, fallbackValue) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed * 1000) : fallbackValue;
  }

  function parseLines(rawText) {
    return String(rawText || "")
      .split(/\r?\n/)
      .map((value) => value.trim())
      .filter((value) => value && !value.startsWith("#"));
  }

  function listToText(values) {
    return values.map((value) => String(value || "").trim()).filter(Boolean).join("\n");
  }

  function normalizeText(value) {
    return String(value || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  }

  function digitsOnly(value) {
    return String(value || "").replace(/\D+/g, "");
  }

  function senderKey(value) {
    return digitsOnly(value) || normalizeText(value);
  }

  function wait(ms) {
    return new Promise((resolve) => window.setTimeout(resolve, ms));
  }

  function log(message, force = false) {
    if (!force && !state.config.debug) {
      return;
    }

    const stamp = new Date().toLocaleTimeString();
    state.logLines.push(`[${stamp}] ${message}`);
    if (state.logLines.length > MAX_LOG_LINES) {
      state.logLines.shift();
    }

    if (state.ui.log) {
      state.ui.log.textContent = state.logLines.join("\n");
      state.ui.log.scrollTop = state.ui.log.scrollHeight;
    }

    console.debug("[WA Trigger]", message);
  }

  function getCurrentChatTitle() {
    const selectors = [
      '#main header [data-testid="conversation-info-header-chat-title"]',
      '#main header span[title]',
      '#main header h1 span[dir="auto"]',
      "#main header h1 span",
    ];

    for (const selector of selectors) {
      const node = document.querySelector(selector);
      const text = node?.getAttribute?.("title") || node?.textContent;
      if (text && text.trim()) {
        return text.trim();
      }
    }

    return "";
  }

  function getCurrentChatKey() {
    return normalizeText(getCurrentChatTitle());
  }

  function getMessagesRoot() {
    return (
      document.querySelector('#main [data-testid="conversation-panel-messages"]') ||
      document.querySelector("#main")
    );
  }

  function getMessageNodes(limit = 80) {
    const root = getMessagesRoot();
    if (!root) {
      return [];
    }

    const seen = new Set();
    const nodes = [];

    for (const node of root.querySelectorAll("[data-id]")) {
      if (!(node instanceof HTMLElement)) {
        continue;
      }

      const id = node.getAttribute("data-id");
      if (!id || seen.has(id)) {
        continue;
      }

      if (!node.querySelector("[data-pre-plain-text]") || !node.querySelector(".message-in, .message-out")) {
        continue;
      }

      seen.add(id);
      nodes.push(node);
    }

    return nodes.slice(-limit);
  }

  function parseSender(metaText) {
    const match = String(metaText || "").match(/\]\s(.+?):\s*$/);
    return match ? match[1].trim() : "";
  }

  function parseTimestamp(metaText) {
    const match = String(metaText || "").match(/\[(\d{1,2}):(\d{2})(?:,\s*(\d{1,2})\/(\d{1,2})\/(\d{2,4}))?\]/);
    if (!match) {
      return 0;
    }

    const now = new Date();
    const year = match[5] ? Number(match[5]) : now.getFullYear();
    const fullYear = year < 100 ? 2000 + year : year;
    const date = new Date(
      fullYear,
      match[4] ? Number(match[4]) - 1 : now.getMonth(),
      match[3] ? Number(match[3]) : now.getDate(),
      Number(match[1]),
      Number(match[2]),
      0,
      0
    );

    const timestamp = date.getTime();
    return Number.isFinite(timestamp) ? timestamp : 0;
  }

  function cleanMessageText(rawText, senderName) {
    const lines = String(rawText || "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    if (senderName && normalizeText(lines[0]) === normalizeText(senderName)) {
      lines.shift();
    }

    while (lines.length && /^\d{1,2}:\d{2}$/.test(lines[lines.length - 1])) {
      lines.pop();
    }

    return lines.join("\n").trim();
  }

  function isInsideQuotedMessage(textNode, messageNode) {
    const quotedNode = textNode.closest?.(QUOTED_MESSAGE_SELECTOR);
    return Boolean(quotedNode && quotedNode !== messageNode && messageNode.contains(quotedNode));
  }

  function closestWithin(element, root, predicate) {
    let current = element;
    while (current && current !== root) {
      if (predicate(current)) {
        return current;
      }
      current = current.parentElement;
    }

    return null;
  }

  function isInsideMessageBody(textNode, messageNode) {
    return Boolean(
      closestWithin(textNode, messageNode, (element) => element.classList?.contains("_amk6"))
    );
  }

  function getFallbackMessageText(node) {
    const clone = node.cloneNode(true);
    for (const quotedNode of clone.querySelectorAll(QUOTED_MESSAGE_SELECTOR)) {
      quotedNode.remove();
    }

    const body = clone.querySelector("._amk6");
    const copyable = clone.querySelector(".copyable-text");
    return body?.textContent || copyable?.textContent || clone.textContent || "";
  }

  function getMessageText(node, senderName) {
    let textNodes = Array.from(
      node.querySelectorAll('[data-testid="msg-text"], [data-testid="selectable-text"], .selectable-text')
    ).filter((textNode) => textNode instanceof HTMLElement && !isInsideQuotedMessage(textNode, node));
    const bodyTextNodes = textNodes.filter((textNode) => isInsideMessageBody(textNode, node));
    if (bodyTextNodes.length) {
      textNodes = bodyTextNodes;
    }

    const parts = [];
    for (const textNode of textNodes) {
      const nestedDuplicate = textNodes.some((other) => other !== textNode && textNode.contains(other));
      if (!nestedDuplicate && textNode.innerText?.trim()) {
        parts.push(textNode.innerText.trim());
      }
    }

    if (parts.length) {
      return cleanMessageText([...new Set(parts)].join("\n"), senderName);
    }

    return cleanMessageText(getFallbackMessageText(node), senderName);
  }

  function parseMessageNode(node) {
    const id = node.getAttribute("data-id") || "";
    const metaNode = node.querySelector("[data-pre-plain-text]");
    const metaText = metaNode?.getAttribute("data-pre-plain-text") || "";
    const sender = parseSender(metaText);
    const text = getMessageText(node, sender);
    const incoming = Boolean(node.querySelector(".message-in"));
    const outgoing = Boolean(node.querySelector(".message-out"));
    const timestampMs = parseTimestamp(metaText);

    if (!id || !sender || !text || (!incoming && !outgoing)) {
      return null;
    }

    return { id, sender, text, metaText, incoming, outgoing, timestampMs };
  }

  function collectMessages(limit = 80) {
    return getMessageNodes(limit)
      .map(parseMessageNode)
      .filter(Boolean);
  }

  function rememberSeen(id) {
    if (!id) {
      return;
    }

    state.seenIds.add(id);
    if (state.seenIds.size <= MAX_SEEN_IDS) {
      return;
    }

    const first = state.seenIds.values().next();
    if (!first.done) {
      state.seenIds.delete(first.value);
    }
  }

  function rememberSender(senderName) {
    const sender = String(senderName || "").trim();
    if (!sender) {
      return;
    }

    const key = senderKey(sender);
    state.recentSenders = [sender, ...state.recentSenders.filter((item) => senderKey(item) !== key)].slice(0, 20);
    renderSenderChips();
  }

  function seedCurrentMessages() {
    state.seenIds.clear();

    for (const message of collectMessages()) {
      rememberSeen(message.id);
      if (message.incoming) {
        rememberSender(message.sender);
      }
    }
  }

  function syncCurrentChat(force = false) {
    const nextChatKey = getCurrentChatKey();
    if (!nextChatKey) {
      return false;
    }

    if (!force && nextChatKey === state.currentChatKey) {
      return true;
    }

    state.currentChatKey = nextChatKey;
    state.chatOpenedAt = Date.now();
    state.recentSenders = [];
    state.pendingReply = false;
    seedCurrentMessages();
    refreshStatus();
    log(`Chat sincronizado: ${getCurrentChatTitle()}. Mensagens atuais foram marcadas como ja vistas.`, true);
    return true;
  }

  function isFreshMessage(message, index, messages) {
    if (index < Math.max(0, messages.length - MESSAGE_TAIL_SIZE)) {
      return false;
    }

    if (!message.timestampMs || !state.chatOpenedAt) {
      return true;
    }

    return message.timestampMs + CHAT_OPEN_GRACE_MS >= state.chatOpenedAt;
  }

  function senderMatches(senderName) {
    if (state.config.anySender) {
      return true;
    }

    const rules = parseLines(state.config.watchedSenders);
    if (!rules.length) {
      return false;
    }

    const normalizedSender = normalizeText(senderName);
    const senderDigits = digitsOnly(senderName);

    return rules.some((rule) => {
      const normalizedRule = normalizeText(rule);
      const ruleDigits = digitsOnly(rule);

      if (ruleDigits) {
        return senderDigits === ruleDigits || senderDigits.endsWith(ruleDigits) || ruleDigits.endsWith(senderDigits);
      }

      return (
        normalizedSender === normalizedRule ||
        normalizedSender.includes(normalizedRule) ||
        normalizedRule.includes(normalizedSender)
      );
    });
  }

  function parseTrigger(ruleText) {
    const trimmed = String(ruleText || "").trim();
    const regexMatch = trimmed.match(/^\/(.+)\/([gimsuy]*)$/);
    if (!regexMatch) {
      return { type: "text", value: normalizeText(trimmed) };
    }

    try {
      return { type: "regex", value: new RegExp(regexMatch[1], regexMatch[2]) };
    } catch (error) {
      log(`Regex invalida ignorada: ${trimmed}`);
      return null;
    }
  }

  function messageMatches(messageText) {
    const rules = parseLines(state.config.triggers).map(parseTrigger).filter(Boolean);
    if (!rules.length) {
      return false;
    }

    const normalizedMessage = normalizeText(messageText);
    return rules.some((rule) => {
      if (rule.type === "regex") {
        return rule.value.test(messageText);
      }

      if (state.config.matchMode === "exact") {
        return normalizedMessage === rule.value;
      }

      return normalizedMessage.includes(rule.value);
    });
  }

  function pickResponse() {
    const responses = parseLines(state.config.responses);
    if (!responses.length) {
      return "";
    }

    return responses[Math.floor(Math.random() * responses.length)];
  }

  function randomDelay() {
    const min = state.config.randomDelayMinMs;
    const max = state.config.randomDelayMaxMs;
    return max <= min ? min : Math.floor(min + Math.random() * (max - min));
  }

  function pruneProtectionState(now = Date.now()) {
    state.replyHistory = state.replyHistory.filter((timestamp) => now - timestamp <= state.config.replyWindowMs);

    for (const [key, timestamp] of state.lastReplyBySender.entries()) {
      if (now - timestamp > Math.max(state.config.senderCooldownMs, state.config.replyWindowMs)) {
        state.lastReplyBySender.delete(key);
      }
    }

    for (const [key, timestamp] of state.lastTriggerBySignature.entries()) {
      if (now - timestamp > Math.max(state.config.duplicateWindowMs, 3000)) {
        state.lastTriggerBySignature.delete(key);
      }
    }
  }

  function getTriggerSignature(message) {
    return `${senderKey(message.sender)}|${normalizeText(message.text)}`;
  }

  function getProtectionBlockReason(message) {
    const now = Date.now();
    pruneProtectionState(now);

    if (state.config.singlePendingReply && state.pendingReply) {
      return "Ja existe uma resposta pendente.";
    }

    if (now - state.lastReplyAt < state.config.cooldownMs) {
      return "Cooldown geral ativo.";
    }

    const senderRule = senderKey(message.sender);
    const lastSenderReplyAt = state.lastReplyBySender.get(senderRule) || 0;
    if (now - lastSenderReplyAt < state.config.senderCooldownMs) {
      return `Cooldown do remetente ${message.sender} ativo.`;
    }

    const signature = getTriggerSignature(message);
    const lastTriggerAt = state.lastTriggerBySignature.get(signature) || 0;
    if (now - lastTriggerAt < Math.max(state.config.duplicateWindowMs, 3000)) {
      return "Mensagem repetida bloqueada.";
    }

    if (state.config.maxRepliesPerWindow > 0 && state.replyHistory.length >= state.config.maxRepliesPerWindow) {
      return "Limite de respostas na janela atual atingido.";
    }

    return "";
  }

  function registerReply(message) {
    const now = Date.now();
    state.lastReplyAt = now;
    state.replyHistory.push(now);
    state.lastReplyBySender.set(senderKey(message.sender), now);
    state.lastTriggerBySignature.set(getTriggerSignature(message), now);
    pruneProtectionState(now);
  }

  async function maybeReply(message) {
    if (!state.config.active || !message.incoming) {
      return;
    }

    if (!senderMatches(message.sender) || !messageMatches(message.text)) {
      return;
    }

    const blockReason = getProtectionBlockReason(message);
    if (blockReason) {
      log(`${blockReason} Ignorado: ${message.sender} -> "${message.text}"`);
      return;
    }

    const replyText = pickResponse();
    if (!replyText) {
      log("Sem resposta configurada.");
      return;
    }

    const chatKeyAtTrigger = state.currentChatKey;
    const delay = randomDelay();
    state.pendingReply = true;
    refreshStatus();
    log(`Trigger de ${message.sender}: "${message.text}". Respondendo em ${(delay / 1000).toFixed(1)}s.`, true);

    try {
      await wait(delay);

      if (!chatKeyAtTrigger || chatKeyAtTrigger !== state.currentChatKey) {
        log("Chat mudou antes do envio; resposta cancelada.", true);
        return;
      }

      await sendMessage(replyText);
      registerReply(message);
      log(`Resposta enviada: "${replyText}"`, true);
    } catch (error) {
      log(`Falha ao responder: ${error.message || error}`, true);
    } finally {
      state.pendingReply = false;
      refreshStatus();
    }
  }

  function scanMessages(options = {}) {
    const { force = false } = options;
    if (!syncCurrentChat()) {
      return;
    }

    if (!force && !state.config.active && !isPanelOpen()) {
      return;
    }

    const messages = collectMessages();
    for (const [index, message] of messages.entries()) {
      if (state.seenIds.has(message.id)) {
        continue;
      }

      rememberSeen(message.id);

      if (message.incoming) {
        rememberSender(message.sender);
      }

      if (!isFreshMessage(message, index, messages)) {
        continue;
      }

      maybeReply(message);
    }

    refreshStatus();
  }

  function findComposer() {
    const selectors = [
      '#main footer [data-testid="conversation-compose-box-input"]',
      '#main footer div[contenteditable="true"][role="textbox"]',
      '#main footer div[contenteditable="true"]',
      '#main div[role="textbox"][contenteditable="true"]',
    ];

    for (const selector of selectors) {
      const node = document.querySelector(selector);
      if (node instanceof HTMLElement) {
        return node;
      }
    }

    return null;
  }

  function getComposerText(composer) {
    return String(composer?.innerText || composer?.textContent || "")
      .replace(/\u00a0/g, " ")
      .trim();
  }

  function findSendButton() {
    const selectors = [
      '#main footer button[aria-label="Enviar"]',
      '#main footer button[aria-label="Send"]',
      '#main footer [data-testid="compose-btn-send"]',
      '#main footer span[data-icon="send"]',
      '#main footer span[data-icon="wds-ic-send-filled"]',
    ];

    for (const selector of selectors) {
      const node = document.querySelector(selector);
      const button = node instanceof HTMLButtonElement ? node : node?.closest?.("button");
      if (button instanceof HTMLButtonElement && !button.disabled && button.getAttribute("aria-disabled") !== "true") {
        return button;
      }
    }

    return null;
  }

  async function waitForSendButton(timeoutMs = 2500) {
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
      const button = findSendButton();
      if (button) {
        return button;
      }
      await wait(80);
    }
    return null;
  }

  async function waitForComposerText(composer, expectedText, timeoutMs = 1200) {
    const expected = String(expectedText || "").trim();
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
      if (getComposerText(composer) === expected) {
        return true;
      }
      await wait(50);
    }
    return false;
  }

  async function waitForComposerEmpty(composer, timeoutMs = 3000) {
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
      if (!getComposerText(composer)) {
        return true;
      }
      await wait(80);
    }
    return false;
  }

  function dispatchInput(composer, text, inputType = "insertText") {
    try {
      composer.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          cancelable: true,
          data: text,
          inputType,
        })
      );
    } catch (error) {
      composer.dispatchEvent(new Event("input", { bubbles: true, cancelable: true }));
    }
  }

  function selectComposer(composer) {
    composer.focus();
    const selection = window.getSelection();
    if (!selection) {
      return;
    }

    const range = document.createRange();
    range.selectNodeContents(composer);
    selection.removeAllRanges();
    selection.addRange(range);
  }

  function clearComposer(composer) {
    if (!getComposerText(composer)) {
      return;
    }

    selectComposer(composer);
    document.execCommand("delete", false);

    if (getComposerText(composer)) {
      composer.textContent = "";
      dispatchInput(composer, "", "deleteContentBackward");
    }
  }

  function pasteText(composer, text) {
    try {
      const data = new DataTransfer();
      data.setData("text/plain", text);
      const event = new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: data,
      });
      composer.dispatchEvent(event);
    } catch (error) {
      return false;
    }

    return true;
  }

  async function insertComposerText(composer, text) {
    clearComposer(composer);
    composer.focus();
    document.execCommand("insertText", false, text);
    await wait(80);

    if (getComposerText(composer) === text.trim()) {
      return;
    }

    clearComposer(composer);
    pasteText(composer, text);
    await wait(120);

    if (getComposerText(composer) === text.trim()) {
      return;
    }

    clearComposer(composer);
    composer.textContent = text;
    dispatchInput(composer, text);
  }

  function pressEnter(composer) {
    const options = {
      bubbles: true,
      cancelable: true,
      key: "Enter",
      code: "Enter",
      which: 13,
      keyCode: 13,
    };

    composer.dispatchEvent(new KeyboardEvent("keydown", options));
    composer.dispatchEvent(new KeyboardEvent("keypress", options));
    composer.dispatchEvent(new KeyboardEvent("keyup", options));
  }

  async function sendMessage(text) {
    const message = String(text || "").trim();
    if (!message) {
      throw new Error("Mensagem vazia.");
    }

    const composer = findComposer();
    if (!composer) {
      throw new Error("Nao achei o campo de mensagem.");
    }

    if (state.config.blockWhileTyping && getComposerText(composer)) {
      throw new Error("A caixa de mensagem ja tem texto. Nao vou sobrescrever.");
    }

    await insertComposerText(composer, message);

    if (!(await waitForComposerText(composer, message))) {
      throw new Error("O WhatsApp nao aceitou o texto no campo.");
    }

    const button = await waitForSendButton();
    if (button) {
      button.click();
    } else {
      pressEnter(composer);
    }

    if (!(await waitForComposerEmpty(composer))) {
      throw new Error("O WhatsApp nao confirmou o envio; a caixa continuou preenchida.");
    }
  }

  async function sendManualTestMessage(customText) {
    const text = String(customText || "").trim() || parseLines(state.config.responses)[0] || "teste wa trigger";
    await sendMessage(text);
    log(`Teste enviado: "${text}"`, true);
    return text;
  }

  function scheduleScan(delay = 120) {
    window.clearTimeout(state.scanTimer);
    state.scanTimer = window.setTimeout(() => scanMessages(), delay);
  }

  function attachObserver() {
    const root = getMessagesRoot() || document.body;
    if (!root || state.observer?.__root === root) {
      return;
    }

    state.observer?.disconnect();
    state.observer = new MutationObserver((mutations) => {
      if (mutations.some((mutation) => mutation.addedNodes.length > 0)) {
        scheduleScan(120);
      }
    });
    state.observer.observe(root, { childList: true, subtree: true });
    state.observer.__root = root;
    log("Observador conectado.");
  }

  function clampPanelPosition(left, top) {
    const panel = state.panel;
    if (!panel) {
      return { left: 24, top: Math.max(8, window.innerHeight - 170) };
    }

    const rect = panel.getBoundingClientRect();
    const maxLeft = Math.max(8, window.innerWidth - rect.width - 8);
    const maxTop = Math.max(8, window.innerHeight - rect.height - 8);

    return {
      left: Math.min(Math.max(8, left), maxLeft),
      top: Math.min(Math.max(8, top), maxTop),
    };
  }

  function applyPanelPosition() {
    if (!state.panel) {
      return;
    }

    if (!state.config.panelPosition) {
      state.panel.style.left = "";
      state.panel.style.top = "";
      state.panel.style.right = "";
      state.panel.style.bottom = "";
      return;
    }

    const position = clampPanelPosition(state.config.panelPosition.left, state.config.panelPosition.top);
    state.panel.style.left = `${position.left}px`;
    state.panel.style.top = `${position.top}px`;
    state.panel.style.right = "auto";
    state.panel.style.bottom = "auto";
  }

  function savePanelPosition(left, top) {
    const panelPosition = clampPanelPosition(left, top);
    state.config = normalizeConfig({ ...state.config, panelPosition });
    storage.set(STORAGE_KEY, state.config);
    applyPanelPosition();
  }

  function setupPanelDrag() {
    const header = state.panel?.querySelector("header");
    for (const target of [state.ui.launcher, header]) {
      target?.addEventListener("pointerdown", startPanelDrag);
    }

    window.addEventListener("resize", applyPanelPosition);
  }

  function startPanelDrag(event) {
    if (event.button !== 0 || !state.panel) {
      return;
    }

    if (event.target?.closest?.('input, textarea, select, [data-action="collapse"]')) {
      return;
    }

    const startRect = state.panel.getBoundingClientRect();
    const startX = event.clientX;
    const startY = event.clientY;
    const offsetX = startX - startRect.left;
    const offsetY = startY - startRect.top;
    let moved = false;

    event.preventDefault();
    event.currentTarget?.setPointerCapture?.(event.pointerId);
    state.panel.classList.add("is-dragging");

    const move = (moveEvent) => {
      const deltaX = Math.abs(moveEvent.clientX - startX);
      const deltaY = Math.abs(moveEvent.clientY - startY);
      if (deltaX > 4 || deltaY > 4) {
        moved = true;
      }

      if (!moved) {
        return;
      }

      const position = clampPanelPosition(moveEvent.clientX - offsetX, moveEvent.clientY - offsetY);
      state.panel.style.left = `${position.left}px`;
      state.panel.style.top = `${position.top}px`;
      state.panel.style.right = "auto";
      state.panel.style.bottom = "auto";
    };

    const stop = (upEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
      state.panel.classList.remove("is-dragging");
      event.currentTarget?.releasePointerCapture?.(event.pointerId);

      if (moved) {
        state.dragSuppressClickUntil = Date.now() + 300;
        savePanelPosition(upEvent.clientX - offsetX, upEvent.clientY - offsetY);
      }
    };

    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop, { once: true });
  }

  function buildPanel() {
    const panel = document.createElement("div");
    panel.id = PANEL_ID;
    panel.className = "is-collapsed";
    panel.innerHTML = `
      <button type="button" class="wa-trigger-launcher" data-action="toggle-panel" title="WA Trigger - arraste para mover">WA</button>
      <section class="wa-trigger-card">
        <header>
          <strong>WA Trigger</strong>
          <span>arraste aqui</span>
          <button type="button" data-action="collapse">x</button>
        </header>
        <main>
          <label class="inline"><input type="checkbox" data-field="active"> Ativar automacao</label>
          <label class="inline"><input type="checkbox" data-field="anySender"> Qualquer contato pode disparar</label>
          <label>Contatos permitidos<textarea data-field="watchedSenders" rows="3" placeholder="Um nome ou numero por linha"></textarea></label>
          <div class="chips" data-role="sender-chips"></div>
          <div class="actions">
            <button type="button" data-action="load-senders">Ler contatos</button>
            <button type="button" data-action="select-senders">Marcar detectados</button>
            <button type="button" data-action="clear-senders">Limpar contatos</button>
          </div>
          <label>Gatilhos<textarea data-field="triggers" rows="4" placeholder="Um gatilho por linha. Ex: teste"></textarea></label>
          <label>Respostas<textarea data-field="responses" rows="4" placeholder="Uma resposta por linha"></textarea></label>
          <div class="grid">
            <label>Match<select data-field="matchMode"><option value="contains">contains</option><option value="exact">exact</option></select></label>
            <label>Cooldown geral (s)<input type="number" data-field="cooldownMs" min="0" step="1"></label>
            <label>Cooldown contato (s)<input type="number" data-field="senderCooldownMs" min="0" step="1"></label>
            <label>Bloquear repetida (s)<input type="number" data-field="duplicateWindowMs" min="0" step="1"></label>
            <label>Max por janela<input type="number" data-field="maxRepliesPerWindow" min="0" step="1"></label>
            <label>Janela (s)<input type="number" data-field="replyWindowMs" min="0" step="1"></label>
            <label>Atraso min (s)<input type="number" data-field="randomDelayMinMs" min="0" step="0.1"></label>
            <label>Atraso max (s)<input type="number" data-field="randomDelayMaxMs" min="0" step="0.1"></label>
          </div>
          <label class="inline"><input type="checkbox" data-field="blockWhileTyping"> Nao sobrescrever caixa digitada</label>
          <label class="inline"><input type="checkbox" data-field="singlePendingReply"> Uma resposta pendente por vez</label>
          <label class="inline"><input type="checkbox" data-field="debug"> Mostrar logs</label>
          <div class="actions">
            <button type="button" data-action="scan">Ler agora</button>
            <button type="button" data-action="send-test">Enviar teste</button>
            <button type="button" data-action="reset">Reset memoria</button>
            <button type="button" data-action="clear-log">Limpar log</button>
          </div>
          <p class="status" data-role="status"></p>
          <pre data-role="log"></pre>
        </main>
      </section>
    `;

    const style = document.createElement("style");
    style.textContent = `
      #${PANEL_ID} {
        position: fixed;
        left: 24px;
        bottom: 112px;
        z-index: 999999;
        display: flex;
        flex-direction: column;
        align-items: flex-start;
        gap: 10px;
        font-family: Arial, sans-serif;
        color: #eefbf4;
      }
      #${PANEL_ID}.is-collapsed .wa-trigger-card { display: none; }
      #${PANEL_ID} button {
        border: 0;
        border-radius: 10px;
        background: #25d366;
        color: #062414;
        cursor: pointer;
        font-weight: 700;
        padding: 8px 10px;
      }
      #${PANEL_ID} .wa-trigger-launcher {
        width: 64px;
        min-width: 64px;
        height: 64px;
        display: grid;
        place-items: center;
        border-radius: 999px;
        background: radial-gradient(circle at 30% 25%, #d7ffe8 0 12%, #25d366 38%, #128c7e 100%);
        color: #062414;
        letter-spacing: .04em;
        font-size: 16px;
        box-shadow: 0 16px 34px rgba(0,0,0,.3), inset 0 1px 0 rgba(255,255,255,.45);
        position: relative;
        touch-action: none;
        cursor: grab;
        transition: transform .16s ease, box-shadow .16s ease, filter .16s ease;
      }
      #${PANEL_ID} .wa-trigger-launcher:hover {
        transform: translateY(-2px);
        filter: saturate(1.08);
        box-shadow: 0 20px 40px rgba(0,0,0,.34), inset 0 1px 0 rgba(255,255,255,.5);
      }
      #${PANEL_ID} .wa-trigger-launcher::after {
        content: "";
        position: absolute;
        left: 11px;
        bottom: 2px;
        width: 18px;
        height: 18px;
        background: #128c7e;
        border-bottom-left-radius: 18px;
        transform: rotate(-28deg);
        z-index: -1;
      }
      #${PANEL_ID} .wa-trigger-launcher[data-active="false"] {
        background: radial-gradient(circle at 30% 25%, #f7fbfc 0 12%, #bcc8ce 40%, #7d8a91 100%);
        color: #111b21;
      }
      #${PANEL_ID} .wa-trigger-card {
        width: min(360px, calc(100vw - 24px));
        max-height: calc(100vh - 90px);
        overflow: auto;
        border: 1px solid rgba(37,211,102,.35);
        border-radius: 14px;
        background: rgba(17, 27, 33, .97);
        box-shadow: 0 18px 44px rgba(0,0,0,.35);
      }
      #${PANEL_ID} header {
        display: flex;
        justify-content: space-between;
        align-items: center;
        gap: 8px;
        padding: 10px 12px;
        border-bottom: 1px solid rgba(255,255,255,.08);
        cursor: grab;
        touch-action: none;
      }
      #${PANEL_ID} header span {
        flex: 1;
        color: #7fb79a;
        font-size: 11px;
        text-align: right;
        user-select: none;
      }
      #${PANEL_ID}.is-dragging,
      #${PANEL_ID}.is-dragging * {
        cursor: grabbing !important;
        user-select: none;
      }
      #${PANEL_ID}.is-dragging .wa-trigger-launcher {
        transform: none;
        filter: none;
      }
      #${PANEL_ID} main {
        display: grid;
        gap: 10px;
        padding: 12px;
      }
      #${PANEL_ID} label {
        display: grid;
        gap: 6px;
        font-size: 12px;
      }
      #${PANEL_ID} .inline {
        display: flex;
        align-items: center;
        gap: 8px;
      }
      #${PANEL_ID} textarea,
      #${PANEL_ID} input[type="number"],
      #${PANEL_ID} select {
        box-sizing: border-box;
        width: 100%;
        border: 1px solid rgba(255,255,255,.13);
        border-radius: 10px;
        background: rgba(255,255,255,.07);
        color: #eefbf4;
        padding: 8px 10px;
      }
      #${PANEL_ID} textarea { resize: vertical; }
      #${PANEL_ID} .grid {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 10px;
      }
      #${PANEL_ID} .actions,
      #${PANEL_ID} .chips {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
      }
      #${PANEL_ID} .chip {
        border: 1px solid rgba(255,255,255,.14);
        border-radius: 999px;
        background: rgba(255,255,255,.07);
        color: #eefbf4;
        padding: 6px 9px;
        font-size: 12px;
      }
      #${PANEL_ID} .chip.is-selected {
        border-color: rgba(37,211,102,.65);
        background: rgba(37,211,102,.22);
      }
      #${PANEL_ID} .status {
        margin: 0;
        color: #b6dfcc;
        font-size: 12px;
        line-height: 1.4;
      }
      #${PANEL_ID} pre {
        min-height: 110px;
        max-height: 180px;
        overflow: auto;
        margin: 0;
        border-radius: 10px;
        background: rgba(0,0,0,.28);
        padding: 10px;
        white-space: pre-wrap;
        word-break: break-word;
        font-size: 11px;
        line-height: 1.45;
      }
    `;

    document.head.appendChild(style);
    document.body.appendChild(panel);

    state.panel = panel;
    state.ui = {
      launcher: panel.querySelector('[data-action="toggle-panel"]'),
      active: panel.querySelector('[data-field="active"]'),
      anySender: panel.querySelector('[data-field="anySender"]'),
      watchedSenders: panel.querySelector('[data-field="watchedSenders"]'),
      senderChips: panel.querySelector('[data-role="sender-chips"]'),
      triggers: panel.querySelector('[data-field="triggers"]'),
      responses: panel.querySelector('[data-field="responses"]'),
      matchMode: panel.querySelector('[data-field="matchMode"]'),
      cooldownMs: panel.querySelector('[data-field="cooldownMs"]'),
      senderCooldownMs: panel.querySelector('[data-field="senderCooldownMs"]'),
      duplicateWindowMs: panel.querySelector('[data-field="duplicateWindowMs"]'),
      maxRepliesPerWindow: panel.querySelector('[data-field="maxRepliesPerWindow"]'),
      replyWindowMs: panel.querySelector('[data-field="replyWindowMs"]'),
      randomDelayMinMs: panel.querySelector('[data-field="randomDelayMinMs"]'),
      randomDelayMaxMs: panel.querySelector('[data-field="randomDelayMaxMs"]'),
      blockWhileTyping: panel.querySelector('[data-field="blockWhileTyping"]'),
      singlePendingReply: panel.querySelector('[data-field="singlePendingReply"]'),
      debug: panel.querySelector('[data-field="debug"]'),
      status: panel.querySelector('[data-role="status"]'),
      log: panel.querySelector('[data-role="log"]'),
    };

    panel.addEventListener("input", handlePanelInput);
    panel.addEventListener("change", handlePanelInput);
    panel.addEventListener("click", handlePanelClick);
    setupPanelDrag();
    applyPanelPosition();
  }

  function isPanelOpen() {
    return Boolean(state.panel && !state.panel.classList.contains("is-collapsed"));
  }

  function readConfigFromPanel() {
    return {
      active: Boolean(state.ui.active?.checked),
      anySender: Boolean(state.ui.anySender?.checked),
      watchedSenders: state.ui.watchedSenders?.value || "",
      triggers: state.ui.triggers?.value || "",
      responses: state.ui.responses?.value || "",
      matchMode: state.ui.matchMode?.value || "contains",
      cooldownMs: secondsToMs(state.ui.cooldownMs?.value, state.config.cooldownMs),
      senderCooldownMs: secondsToMs(state.ui.senderCooldownMs?.value, state.config.senderCooldownMs),
      duplicateWindowMs: secondsToMs(state.ui.duplicateWindowMs?.value, state.config.duplicateWindowMs),
      maxRepliesPerWindow: state.ui.maxRepliesPerWindow?.value,
      replyWindowMs: secondsToMs(state.ui.replyWindowMs?.value, state.config.replyWindowMs),
      randomDelayMinMs: secondsToMs(state.ui.randomDelayMinMs?.value, state.config.randomDelayMinMs),
      randomDelayMaxMs: secondsToMs(state.ui.randomDelayMaxMs?.value, state.config.randomDelayMaxMs),
      blockWhileTyping: Boolean(state.ui.blockWhileTyping?.checked),
      singlePendingReply: Boolean(state.ui.singlePendingReply?.checked),
      debug: Boolean(state.ui.debug?.checked),
      panelPosition: state.config.panelPosition,
    };
  }

  function renderConfig() {
    if (!state.panel) {
      return;
    }

    state.ui.active.checked = state.config.active;
    state.ui.anySender.checked = state.config.anySender;
    state.ui.watchedSenders.value = state.config.watchedSenders;
    state.ui.triggers.value = state.config.triggers;
    state.ui.responses.value = state.config.responses;
    state.ui.matchMode.value = state.config.matchMode;
    state.ui.cooldownMs.value = String(msToSeconds(state.config.cooldownMs));
    state.ui.senderCooldownMs.value = String(msToSeconds(state.config.senderCooldownMs));
    state.ui.duplicateWindowMs.value = String(msToSeconds(state.config.duplicateWindowMs));
    state.ui.maxRepliesPerWindow.value = String(state.config.maxRepliesPerWindow);
    state.ui.replyWindowMs.value = String(msToSeconds(state.config.replyWindowMs));
    state.ui.randomDelayMinMs.value = String(msToSeconds(state.config.randomDelayMinMs));
    state.ui.randomDelayMaxMs.value = String(msToSeconds(state.config.randomDelayMaxMs));
    state.ui.blockWhileTyping.checked = state.config.blockWhileTyping;
    state.ui.singlePendingReply.checked = state.config.singlePendingReply;
    state.ui.debug.checked = state.config.debug;
    renderSenderChips();
    refreshStatus();
  }

  function handlePanelInput(event) {
    const target = event.target;
    if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement)) {
      return;
    }

    window.clearTimeout(state.autoSaveTimer);
    state.autoSaveTimer = window.setTimeout(() => {
      saveConfig(readConfigFromPanel(), { silent: true, render: false });
    }, 180);
  }

  function handlePanelClick(event) {
    const button = event.target?.closest?.("button");
    if (!(button instanceof HTMLButtonElement)) {
      return;
    }

    if (Date.now() < state.dragSuppressClickUntil) {
      return;
    }

    const action = button.dataset.action;

    if (action === "toggle-panel") {
      state.panel.classList.toggle("is-collapsed");
      applyPanelPosition();
      if (isPanelOpen()) {
        scanMessages({ force: true });
      }
      return;
    }

    if (action === "collapse") {
      state.panel.classList.add("is-collapsed");
      return;
    }

    if (action === "load-senders") {
      loadRecentSendersFromChat();
      return;
    }

    if (action === "select-senders") {
      state.ui.anySender.checked = false;
      state.ui.watchedSenders.value = listToText(state.recentSenders);
      saveConfig(readConfigFromPanel());
      return;
    }

    if (action === "clear-senders") {
      state.ui.anySender.checked = false;
      state.ui.watchedSenders.value = "";
      saveConfig(readConfigFromPanel());
      return;
    }

    if (action === "scan") {
      scanMessages({ force: true });
      log("Leitura manual feita.");
      return;
    }

    if (action === "send-test") {
      sendManualTestMessage().catch((error) => log(`Falha no teste: ${error.message || error}`, true));
      return;
    }

    if (action === "reset") {
      resetRuntimeState();
      return;
    }

    if (action === "clear-log") {
      state.logLines = [];
      state.ui.log.textContent = "";
      return;
    }

    if (button.dataset.sender) {
      toggleSender(button.dataset.sender);
    }
  }

  function renderSenderChips() {
    if (!state.ui.senderChips) {
      return;
    }

    const selected = new Set(parseLines(state.ui.watchedSenders?.value || state.config.watchedSenders).map(senderKey));
    state.ui.senderChips.innerHTML = "";

    if (!state.recentSenders.length) {
      const empty = document.createElement("span");
      empty.className = "chip";
      empty.textContent = "Nenhum contato detectado ainda";
      state.ui.senderChips.appendChild(empty);
      return;
    }

    for (const sender of state.recentSenders) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "chip";
      button.dataset.sender = sender;
      button.textContent = sender;
      if (selected.has(senderKey(sender))) {
        button.classList.add("is-selected");
      }
      state.ui.senderChips.appendChild(button);
    }
  }

  function toggleSender(sender) {
    const current = parseLines(state.ui.watchedSenders.value);
    const key = senderKey(sender);
    const next = current.filter((value) => senderKey(value) !== key);

    if (next.length === current.length) {
      next.push(sender);
    }

    state.ui.anySender.checked = false;
    state.ui.watchedSenders.value = listToText(next);
    saveConfig(readConfigFromPanel());
  }

  function loadRecentSendersFromChat() {
    const found = [];
    const seen = new Set();

    for (const message of collectMessages(160)) {
      if (!message.incoming) {
        continue;
      }

      const key = senderKey(message.sender);
      if (!seen.has(key)) {
        seen.add(key);
        found.push(message.sender);
      }
    }

    state.recentSenders = found.reverse().slice(0, 20);
    renderSenderChips();
    log(found.length ? `${found.length} contato(s) detectado(s).` : "Nenhum contato detectado.");
  }

  function resetRuntimeState() {
    state.seenIds.clear();
    state.replyHistory = [];
    state.lastReplyBySender.clear();
    state.lastTriggerBySignature.clear();
    state.pendingReply = false;
    syncCurrentChat(true);
    log("Memoria interna resetada.", true);
  }

  function refreshStatus() {
    if (!state.ui.status) {
      return;
    }

    pruneProtectionState();
    const chatTitle = getCurrentChatTitle() || "nenhum chat";
    const senderCount = state.config.anySender ? "qualquer" : parseLines(state.config.watchedSenders).length || "nenhum";
    state.ui.status.textContent = `Status: ${state.config.active ? "ativo" : "pausado"} | chat: ${chatTitle} | remetentes: ${senderCount} | fila: ${state.pendingReply ? 1 : 0} | janela: ${state.replyHistory.length}`;

    if (state.ui.launcher) {
      state.ui.launcher.dataset.active = state.config.active ? "true" : "false";
      state.ui.launcher.textContent = state.config.active ? "ON" : "WA";
      state.ui.launcher.title = state.config.active
        ? "WA Trigger ativo - arraste para mover"
        : "WA Trigger pausado - arraste para mover";
    }
  }

  function canStart() {
    return Boolean(document.body && document.head && document.querySelector("#pane-side") && document.querySelector("#main"));
  }

  function start() {
    if (state.started || !canStart() || document.getElementById(PANEL_ID)) {
      return false;
    }

    state.started = true;
    buildPanel();
    renderConfig();
    syncCurrentChat(true);
    attachObserver();
    state.pollTimer = window.setInterval(() => {
      syncCurrentChat();
      attachObserver();
      if (state.config.active || isPanelOpen()) {
        scanMessages();
      } else {
        refreshStatus();
      }
    }, 1200);

    window.__waTriggerApi = {
      forceScan: () => scanMessages({ force: true }),
      getConfig: () => ({ ...state.config }),
      saveConfig,
      sendTestMessage: sendManualTestMessage,
      getCurrentChatTitle,
      getMessages: () => collectMessages(),
      refreshContacts: loadRecentSendersFromChat,
      resetRuntimeState,
      getState: () => ({
        currentChatKey: state.currentChatKey,
        seenCount: state.seenIds.size,
        recentSenders: [...state.recentSenders],
        pendingReply: state.pendingReply,
        active: state.config.active,
      }),
    };

    log("Script iniciado.", true);
    return true;
  }

  function bootstrap(delay = 1200) {
    window.setTimeout(() => {
      if (!start()) {
        bootstrap(1200);
      }
    }, delay);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => bootstrap(), { once: true });
  } else {
    bootstrap();
  }
})();
