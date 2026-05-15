// ==UserScript==
// @name         WhatsApp Current Chat Trigger
// @namespace    https://github.com/openai/codex
// @version      0.5.3
// @description  Replies in the current WhatsApp chat when watched senders post trigger messages.
// @match        https://web.whatsapp.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @run-at       document-idle
// ==/UserScript==

(function () {
  "use strict";

  if (window.__waGroupTriggerLoaded) {
    return;
  }
  window.__waGroupTriggerLoaded = true;

  const STORAGE_KEY = "wa-group-trigger-config";
  const PANEL_ID = "wa-group-trigger-panel";
  const MAX_LOG_LINES = 14;
  const MAX_TRACKED_MESSAGES = 500;
  const MESSAGE_TAIL_WINDOW = 6;
  const CHAT_BASELINE_GRACE_MS = 90000;

  const DEFAULT_CONFIG = {
    active: false,
    anySender: true,
    anySenderByChat: {},
    watchedSenders: "",
    watchedSendersByChat: {},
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
  };

  const TIME_FIELD_KEYS = [
    "cooldownMs",
    "senderCooldownMs",
    "duplicateWindowMs",
    "replyWindowMs",
    "randomDelayMinMs",
    "randomDelayMaxMs",
  ];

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

  const state = {
    config: loadConfig(),
    runtimeStarted: false,
    observer: null,
    observedRoot: null,
    scanTimer: null,
    pollTimer: null,
    autoSaveTimer: null,
    lastReplyAt: 0,
    processedMessageIds: new Set(),
    pendingReplies: new Set(),
    pendingTriggerSignatures: new Set(),
    logLines: [],
    panel: null,
    ui: {},
    currentChatKey: "",
    replyHistory: [],
    lastReplyBySender: new Map(),
    lastTriggerBySignature: new Map(),
    seenMessageKeyCountsByChat: new Map(),
    chatBaselineMsByChat: new Map(),
    recentSenders: [],
    selfSenderNames: new Set(),
  };

  function loadConfig() {
    const saved = storage.get(STORAGE_KEY, {});
    return normalizeConfig({ ...DEFAULT_CONFIG, ...(saved || {}) });
  }

  function saveConfig(nextConfig, options = {}) {
    const { silent = false, rerender = true } = options;
    state.config = normalizeConfig(nextConfig);
    storage.set(STORAGE_KEY, state.config);
    if (rerender) {
      renderConfig();
    }
    refreshStatus();
    if (!silent) {
      log("Configuracao salva.");
    }
  }

  function normalizeConfig(config) {
    const cooldownMs = toPositiveNumber(config.cooldownMs, DEFAULT_CONFIG.cooldownMs);
    const senderCooldownMs = toPositiveNumber(config.senderCooldownMs, DEFAULT_CONFIG.senderCooldownMs);
    const duplicateWindowMs = toPositiveNumber(config.duplicateWindowMs, DEFAULT_CONFIG.duplicateWindowMs);
    const maxRepliesPerWindow = toPositiveNumber(config.maxRepliesPerWindow, DEFAULT_CONFIG.maxRepliesPerWindow);
    const replyWindowMs = toPositiveNumber(config.replyWindowMs, DEFAULT_CONFIG.replyWindowMs);
    const minDelay = toPositiveNumber(config.randomDelayMinMs, DEFAULT_CONFIG.randomDelayMinMs);
    const maxDelay = Math.max(minDelay, toPositiveNumber(config.randomDelayMaxMs, DEFAULT_CONFIG.randomDelayMaxMs));

    const anySenderByChat = normalizeBooleanByChat(config.anySenderByChat);
    const watchedSendersByChat = normalizeWatchedSendersByChat(config.watchedSendersByChat);

    return {
      active: Boolean(config.active),
      anySender: config.anySender !== false,
      anySenderByChat,
      watchedSenders: String(config.watchedSenders || "").trim(),
      watchedSendersByChat,
      triggers: String(config.triggers || "").trim(),
      responses: String(config.responses || "").trim(),
      matchMode: config.matchMode === "exact" ? "exact" : "contains",
      cooldownMs,
      senderCooldownMs,
      duplicateWindowMs,
      maxRepliesPerWindow,
      replyWindowMs,
      randomDelayMinMs: minDelay,
      randomDelayMaxMs: maxDelay,
      blockWhileTyping: config.blockWhileTyping !== false,
      singlePendingReply: config.singlePendingReply !== false,
      debug: config.debug !== false,
    };
  }

  function normalizeBooleanByChat(rawValue) {
    if (!rawValue || typeof rawValue !== "object") {
      return {};
    }

    const normalizedEntries = [];

    for (const [chatKey, rawEnabled] of Object.entries(rawValue)) {
      const normalizedChatKey = normalizeText(chatKey);
      if (!normalizedChatKey) {
        continue;
      }

      normalizedEntries.push([normalizedChatKey, rawEnabled !== false]);
    }

    return Object.fromEntries(normalizedEntries);
  }

  function normalizeWatchedSendersByChat(rawValue) {
    if (!rawValue || typeof rawValue !== "object") {
      return {};
    }

    const entries = Object.entries(rawValue);
    const normalizedEntries = [];

    for (const [chatKey, rawSenders] of entries) {
      const normalizedChatKey = normalizeText(chatKey);
      const normalizedSenders = listToConfigString(parseMultilineList(rawSenders));
      if (!normalizedChatKey || !normalizedSenders) {
        continue;
      }

      normalizedEntries.push([normalizedChatKey, normalizedSenders]);
    }

    return Object.fromEntries(normalizedEntries);
  }

  function toPositiveNumber(value, fallbackValue) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) {
      return fallbackValue;
    }
    return parsed;
  }

  function msToSeconds(value) {
    return (Number(value) || 0) / 1000;
  }

  function secondsToMs(value, fallbackValue) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) {
      return fallbackValue;
    }
    return Math.round(parsed * 1000);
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

  function parseMultilineList(rawText) {
    return String(rawText || "")
      .split(/\r?\n/)
      .map((value) => value.trim())
      .filter((value) => value && !value.startsWith("#"));
  }

  function listToConfigString(values) {
    return values.map((value) => String(value || "").trim()).filter(Boolean).join("\n");
  }

  function normalizeText(text) {
    return String(text || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  }

  function digitsOnly(text) {
    return String(text || "").replace(/\D+/g, "");
  }

  function senderRuleKey(text) {
    const digits = digitsOnly(text);
    return digits || normalizeText(text);
  }

  function getWatchedSendersForChat(chatKey = state.currentChatKey) {
    const normalizedChatKey = normalizeText(chatKey);
    if (!normalizedChatKey) {
      return String(state.config.watchedSenders || "").trim();
    }

    return String(state.config.watchedSendersByChat?.[normalizedChatKey] || "").trim();
  }

  function getWatchedSenderRulesForChat(chatKey = state.currentChatKey) {
    return parseMultilineList(getWatchedSendersForChat(chatKey));
  }

  function getAnySenderForChat(chatKey = state.currentChatKey) {
    const normalizedChatKey = normalizeText(chatKey);
    if (!normalizedChatKey) {
      return state.config.anySender !== false;
    }

    if (Object.prototype.hasOwnProperty.call(state.config.anySenderByChat || {}, normalizedChatKey)) {
      return state.config.anySenderByChat[normalizedChatKey] !== false;
    }

    return getWatchedSenderRulesForChat(chatKey).length === 0 ? state.config.anySender !== false : false;
  }

  function applyWatchedSendersToConfig(configLike, rawText, chatKey = state.currentChatKey) {
    const normalizedChatKey = normalizeText(chatKey);
    const normalizedText = listToConfigString(parseMultilineList(rawText));
    const watchedSendersByChat = {
      ...(configLike.watchedSendersByChat || {}),
    };

    if (normalizedChatKey) {
      if (normalizedText) {
        watchedSendersByChat[normalizedChatKey] = normalizedText;
      } else {
        delete watchedSendersByChat[normalizedChatKey];
      }
    }

    return {
      ...configLike,
      watchedSenders: normalizedText,
      watchedSendersByChat,
    };
  }

  function applyAnySenderToConfig(configLike, enabled, chatKey = state.currentChatKey) {
    const normalizedChatKey = normalizeText(chatKey);
    const anySenderByChat = {
      ...(configLike.anySenderByChat || {}),
    };

    if (normalizedChatKey) {
      anySenderByChat[normalizedChatKey] = enabled !== false;
    }

    return {
      ...configLike,
      anySender: enabled !== false,
      anySenderByChat,
    };
  }

  function renderCurrentChatSenders() {
    if (!state.panel) {
      return;
    }

    if (state.ui.anySender) {
      state.ui.anySender.checked = getAnySenderForChat();
    }

    if (state.ui.watchedSenders) {
      state.ui.watchedSenders.value = getWatchedSendersForChat();
    }

    updateSenderFilterUI();
    renderSenderSuggestions();
  }

  function updateSenderFilterUI() {
    if (!state.panel) {
      return;
    }

    const anySenderEnabled = getAnySenderForChat();
    const disabled = anySenderEnabled;

    if (state.ui.watchedSenders) {
      state.ui.watchedSenders.disabled = disabled;
      state.ui.watchedSenders.placeholder = anySenderEnabled ? "Qualquer contato do chat pode disparar" : "Opcional: um por linha";
    }

    for (const button of [
      state.ui.loadSendersButton,
      state.ui.selectAllSendersButton,
      state.ui.clearSendersButton,
    ]) {
      if (button) {
        button.disabled = disabled;
      }
    }

    if (state.ui.senderChips) {
      state.ui.senderChips.classList.toggle("is-disabled", disabled);
      for (const input of state.ui.senderChips.querySelectorAll("input")) {
        input.disabled = disabled;
      }
    }
  }

  function isSelfLikeSenderName(senderName) {
    const normalized = normalizeText(senderName);
    return ["voce", "você", "eu", "you", "me"].includes(normalized);
  }

  function senderMatches(senderName) {
    if (getAnySenderForChat()) {
      return true;
    }

    const rules = getWatchedSenderRulesForChat();
    if (!rules.length) {
      return false;
    }

    const senderNormalized = normalizeText(senderName);
    const senderDigits = digitsOnly(senderName);

    return rules.some((rule) => {
      const normalizedRule = normalizeText(rule);
      const digitsRule = digitsOnly(rule);

      if (digitsRule) {
        return senderDigits === digitsRule || senderDigits.endsWith(digitsRule) || digitsRule.endsWith(senderDigits);
      }

      return (
        senderNormalized === normalizedRule ||
        senderNormalized.includes(normalizedRule) ||
        normalizedRule.includes(senderNormalized)
      );
    });
  }

  function parseTriggerRule(ruleText) {
    const trimmed = ruleText.trim();
    if (!trimmed) {
      return null;
    }

    const regexMatch = trimmed.match(/^\/(.+)\/([gimsuy]*)$/);
    if (regexMatch) {
      try {
        return { type: "regex", value: new RegExp(regexMatch[1], regexMatch[2]) };
      } catch (error) {
        log(`Regex invalida ignorada: ${trimmed}`);
        return null;
      }
    }

    return { type: "text", value: normalizeText(trimmed) };
  }

  function messageMatches(messageText) {
    const rules = parseMultilineList(state.config.triggers)
      .map(parseTriggerRule)
      .filter(Boolean);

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
    const responses = parseMultilineList(state.config.responses);
    if (!responses.length) {
      return "";
    }

    const index = Math.floor(Math.random() * responses.length);
    return responses[index];
  }

  function getManualTestMessage() {
    const responses = state.ui.responseList ? getListValuesFromContainer(state.ui.responseList) : parseMultilineList(state.config.responses);
    return responses[0] || "teste wa trigger";
  }

  function getSenderRulesFromCurrentView() {
    const source = state.ui.watchedSenders ? state.ui.watchedSenders.value : getWatchedSendersForChat();
    return parseMultilineList(source);
  }

  function rememberRecentSender(senderName) {
    const sender = String(senderName || "").trim();
    if (!sender || isSelfLikeSenderName(sender)) {
      return;
    }

    const key = senderRuleKey(sender);
    const nextSenders = [sender];

    for (const existing of state.recentSenders) {
      if (senderRuleKey(existing) !== key) {
        nextSenders.push(existing);
      }
    }

    state.recentSenders = nextSenders.slice(0, 16);
    renderSenderSuggestions();
  }

  function renderSenderSuggestions() {
    if (!state.ui.senderChips) {
      return;
    }

    const selectedKeys = new Set(getSenderRulesFromCurrentView().map(senderRuleKey));
    if (!state.recentSenders.length) {
      state.ui.senderChips.innerHTML = '<span class="wa-trigger-empty">Ainda nao achei remetentes recentes neste chat.</span>';
      return;
    }

    state.ui.senderChips.innerHTML = "";
    for (const sender of state.recentSenders) {
      const label = document.createElement("label");
      label.className = "wa-trigger-contact";
      label.dataset.sender = sender;
      if (selectedKeys.has(senderRuleKey(sender))) {
        label.classList.add("is-selected");
      }

      const input = document.createElement("input");
      input.type = "checkbox";
      input.dataset.sender = sender;
      input.checked = selectedKeys.has(senderRuleKey(sender));

      const text = document.createElement("span");
      text.textContent = sender;

      label.appendChild(input);
      label.appendChild(text);
      state.ui.senderChips.appendChild(label);
    }
  }

  function updateWatchedSendersField(lines) {
    const nextValue = lines.join("\n");
    if (state.ui.watchedSenders) {
      state.ui.watchedSenders.value = nextValue;
    }
  }

  function createListRow(kind, value, placeholder) {
    const row = document.createElement("div");
    row.className = "wa-trigger-list-row";

    const input = document.createElement("input");
    input.type = "text";
    input.value = value;
    input.placeholder = placeholder;
    input.dataset.role = "list-value";
    input.dataset.kind = kind;

    const removeButton = document.createElement("button");
    removeButton.type = "button";
    removeButton.textContent = "-";
    removeButton.dataset.action = "remove-list-row";
    removeButton.dataset.kind = kind;

    row.appendChild(input);
    row.appendChild(removeButton);
    return row;
  }

  function getListValuesFromContainer(container) {
    if (!container) {
      return [];
    }

    return Array.from(container.querySelectorAll('[data-role="list-value"]'))
      .map((input) => input.value.trim())
      .filter(Boolean);
  }

  function setListValuesInContainer(container, kind, values, placeholder) {
    if (!container) {
      return;
    }

    container.innerHTML = "";
    const nextValues = values.length ? values : [""];
    for (const value of nextValues) {
      container.appendChild(createListRow(kind, value, placeholder));
    }
  }

  function addListRow(container, kind, placeholder, value = "") {
    if (!container) {
      return;
    }

    container.appendChild(createListRow(kind, value, placeholder));
    const inputs = container.querySelectorAll('[data-role="list-value"]');
    const lastInput = inputs[inputs.length - 1];
    lastInput?.focus();
  }

  function removeListRow(button) {
    const row = button.closest(".wa-trigger-list-row");
    const container = row?.parentElement;
    row?.remove();

    if (container && !container.querySelector(".wa-trigger-list-row")) {
      const kind = button.dataset.kind || "generic";
      const placeholder = kind === "trigger" ? "Ex: ou" : "Ex: pode enviar";
      container.appendChild(createListRow(kind, "", placeholder));
    }
  }

  function persistCurrentPanel(options = {}) {
    if (!state.panel) {
      return;
    }

    saveConfig(readConfigFromPanel(), options);
  }

  function requestAutoSave(delay = 180) {
    window.clearTimeout(state.autoSaveTimer);
    state.autoSaveTimer = window.setTimeout(() => {
      persistCurrentPanel({ silent: true, rerender: false });
    }, delay);
  }

  function toggleWatchedSender(senderName) {
    if (state.ui.anySender?.checked) {
      state.ui.anySender.checked = false;
    }

    const currentRules = getSenderRulesFromCurrentView();
    const targetKey = senderRuleKey(senderName);
    const nextRules = currentRules.filter((rule) => senderRuleKey(rule) !== targetKey);
    const alreadySelected = nextRules.length !== currentRules.length;

    if (!alreadySelected) {
      nextRules.push(senderName);
    }

    updateWatchedSendersField(nextRules);
    saveConfig(readConfigFromPanel());
    log(alreadySelected ? `Remetente removido: ${senderName}` : `Remetente marcado: ${senderName}`);
  }

  function loadRecentSendersFromChat() {
    const found = [];
    const seen = new Set();

    for (const parsed of collectParsedMessages(180)) {
      if (!parsed || parsed.isSystem || parsed.isOutgoing || !parsed.sender) {
        continue;
      }

      const key = senderRuleKey(parsed.sender);
      if (seen.has(key)) {
        continue;
      }

      seen.add(key);
      found.push(parsed.sender);
    }

    for (const sender of collectHeaderParticipantNames()) {
      const key = senderRuleKey(sender);
      if (seen.has(key)) {
        continue;
      }

      seen.add(key);
      found.push(sender);
    }

    for (const sender of found.reverse()) {
      rememberRecentSender(sender);
    }

    log(found.length ? `${found.length} remetentes carregados do chat atual.` : "Nenhum remetente recente encontrado.");
  }

  function selectAllRecentSenders() {
    if (!state.recentSenders.length) {
      log("Nenhum contato detectado para marcar.");
      return;
    }

    if (state.ui.anySender?.checked) {
      state.ui.anySender.checked = false;
    }

    updateWatchedSendersField([...state.recentSenders]);
    saveConfig(readConfigFromPanel());
    log("Todos os contatos detectados foram marcados.");
  }

  function resetRuntimeState({ keepLog = true } = {}) {
    state.processedMessageIds.clear();
    state.pendingReplies.clear();
    state.pendingTriggerSignatures.clear();
    state.replyHistory = [];
    state.lastReplyBySender.clear();
    state.lastTriggerBySignature.clear();
    state.seenMessageKeyCountsByChat.clear();
    state.chatBaselineMsByChat.clear();
    state.recentSenders = [];
    state.selfSenderNames.clear();

    saveConfig(
      {
        ...state.config,
        anySender: true,
        anySenderByChat: {},
        watchedSenders: "",
        watchedSendersByChat: {},
      },
      { silent: true, rerender: false }
    );

    if (!keepLog) {
      state.logLines = [];
      if (state.ui.log) {
        state.ui.log.textContent = "";
      }
    }

    syncCurrentChat(true);
    renderCurrentChatSenders();
    refreshStatus();
    log("Reset completo feito. Contatos marcados, cache de chats e memoria interna foram limpos.", true);
  }

  function getCurrentChatTitle() {
    const selectors = [
      '#main header [data-testid="conversation-info-header-chat-title"]',
      '#main header span[title]',
      '#main header h1 span[dir="auto"]',
      '#main header h1 span',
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
    const title = getCurrentChatTitle();
    if (!title) {
      return "";
    }

    return normalizeText(title);
  }

  function collectHeaderParticipantNames() {
    const header = document.querySelector("#main header");
    const currentTitle = getCurrentChatTitle();
    const headerText = header?.innerText || "";
    const rawTokens = headerText
      .split(/\r?\n|,|·/)
      .map((token) => token.trim())
      .filter(Boolean);

    const names = [];
    const seen = new Set();

    for (const token of rawTokens) {
      const normalized = normalizeText(token);
      if (!normalized) {
        continue;
      }

      if (normalized === normalizeText(currentTitle)) {
        continue;
      }

      if (
        normalized.startsWith("clique para") ||
        normalized.startsWith("click to") ||
        normalized.includes("dados do grupo") ||
        normalized.includes("group info") ||
        /^\d+\s+(membro|membros|member|members|participante|participantes)/i.test(token)
      ) {
        continue;
      }

      const key = senderRuleKey(token);
      if (seen.has(key) || isSelfLikeSenderName(token)) {
        continue;
      }

      seen.add(key);
      names.push(token);
    }

    return names;
  }

  function getMessageElements() {
    const container = document.querySelector("#main");
    if (!container) {
      return [];
    }

    const rawNodes = Array.from(container.querySelectorAll("[data-id], [data-pre-plain-text]"));
    const uniqueById = new Map();

    for (const node of rawNodes) {
      const candidateNode =
        node.closest?.("[data-id]") ||
        (node instanceof HTMLElement && node.matches("[data-pre-plain-text]") ? node : null) ||
        node;
      const messageId =
        candidateNode?.getAttribute?.("data-id") ||
        candidateNode?.getAttribute?.("data-pre-plain-text") ||
        node.getAttribute?.("data-pre-plain-text");

      if (!candidateNode || !messageId) {
        continue;
      }

      uniqueById.set(messageId, candidateNode);
    }

    return Array.from(uniqueById.values()).slice(-120);
  }

  function parseSender(metaText) {
    const match = String(metaText || "").match(/\]\s(.+?):\s*$/);
    return match ? match[1].trim() : "";
  }

  function parseMetaTimestampMs(metaText) {
    const match = String(metaText || "").match(/\[(\d{1,2}):(\d{2})(?:,\s*(\d{1,2})\/(\d{1,2})\/(\d{2,4}))?\]/);
    if (!match) {
      return 0;
    }

    const now = new Date();
    const hours = Number(match[1]);
    const minutes = Number(match[2]);
    const day = match[3] ? Number(match[3]) : now.getDate();
    const monthIndex = match[4] ? Number(match[4]) - 1 : now.getMonth();
    const rawYear = match[5] ? Number(match[5]) : now.getFullYear();
    const year = rawYear < 100 ? 2000 + rawYear : rawYear;
    const candidate = new Date(year, monthIndex, day, hours, minutes, 0, 0).getTime();

    if (!Number.isFinite(candidate)) {
      return 0;
    }

    return candidate;
  }

  function getMessageStableKey(message) {
    return [
      message.isOutgoing ? "out" : "in",
      normalizeText(message.sender),
      normalizeText(message.text),
      String(message.metaText || "").trim(),
    ].join("|");
  }

  function countMessageKeys(messages) {
    const counts = new Map();
    for (const message of messages) {
      const key = getMessageStableKey(message);
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    return counts;
  }

  function getSeenCountsForCurrentChat() {
    if (!state.currentChatKey) {
      return new Map();
    }

    let counts = state.seenMessageKeyCountsByChat.get(state.currentChatKey);
    if (!counts) {
      counts = new Map();
      state.seenMessageKeyCountsByChat.set(state.currentChatKey, counts);
    }
    return counts;
  }

  function mergeSeenCounts(counts) {
    const seenCounts = getSeenCountsForCurrentChat();
    for (const [key, count] of counts.entries()) {
      seenCounts.set(key, Math.max(seenCounts.get(key) || 0, count));
    }
  }

  function getCurrentChatBaselineMs() {
    return state.chatBaselineMsByChat.get(state.currentChatKey) || 0;
  }

  function isMessageAfterChatBaseline(message) {
    const baselineMs = getCurrentChatBaselineMs();
    if (!baselineMs || !message.timestampMs) {
      return true;
    }

    return message.timestampMs + CHAT_BASELINE_GRACE_MS >= baselineMs;
  }

  function isNearMessageTail(messages, index) {
    return index >= Math.max(0, messages.length - MESSAGE_TAIL_WINDOW);
  }

  function isPanelExpanded() {
    return Boolean(state.panel && !state.panel.classList.contains("is-collapsed"));
  }

  function shouldRunBackgroundScan() {
    if (document.hidden) {
      return false;
    }

    return state.config.active || isPanelExpanded();
  }

  function cleanMessageText(rawText, senderName) {
    const lines = String(rawText || "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    if (!lines.length) {
      return "";
    }

    if (senderName && normalizeText(lines[0]) === normalizeText(senderName)) {
      lines.shift();
    }

    const lastLine = lines[lines.length - 1] || "";
    if (/^\d{1,2}:\d{2}$/.test(lastLine)) {
      lines.pop();
    }

    return lines.join("\n").trim();
  }

  function getMessageText(node, senderName) {
    const containers = [];
    const primaryTextSelector = '[data-testid="msg-text"], [data-testid="selectable-text"], .selectable-text';
    if (node instanceof HTMLElement && node.matches(primaryTextSelector)) {
      containers.push(node);
    }
    containers.push(...Array.from(node.querySelectorAll(primaryTextSelector)));

    if (!containers.length) {
      if (node instanceof HTMLElement && node.matches(".copyable-text")) {
        containers.push(node);
      }
      containers.push(...Array.from(node.querySelectorAll(".copyable-text")));
    }

    const parts = [];

    for (const container of containers) {
      const text = container.innerText?.trim();
      if (text) {
        parts.push(text);
      }
    }

    const uniqueParts = Array.from(new Set(parts));
    if (uniqueParts.length) {
      return cleanMessageText(uniqueParts.join("\n").trim(), senderName);
    }

    const fallback = node.innerText?.trim() || "";
    return cleanMessageText(fallback.slice(0, 500), senderName);
  }

  function getMessageDirection(node) {
    const messageNode =
      node.closest?.(".message-in, .message-out") ||
      node.querySelector?.(".message-in, .message-out");

    if (!(messageNode instanceof HTMLElement)) {
      return "";
    }

    if (messageNode.classList.contains("message-out")) {
      return "out";
    }

    if (messageNode.classList.contains("message-in")) {
      return "in";
    }

    return "";
  }

  function parseMessageNode(node) {
    const metaNode =
      (node instanceof HTMLElement && node.matches("[data-pre-plain-text]") ? node : null) ||
      node.querySelector("[data-pre-plain-text]");
    const metaText = metaNode?.getAttribute("data-pre-plain-text") || "";
    const timestampMs = parseMetaTimestampMs(metaText);
    const sender = parseSender(metaText);
    const text = getMessageText(node, sender);
    const id =
      node.getAttribute("data-id") ||
      metaNode?.closest("[data-id]")?.getAttribute("data-id") ||
      `${sender}|${text}`;
    const normalizedSender = normalizeText(sender);
    const direction = getMessageDirection(node);
    if (direction === "out" && normalizedSender) {
      state.selfSenderNames.add(normalizedSender);
    }
    const isOutgoing =
      direction === "out" ||
      (direction !== "in" && normalizedSender && state.selfSenderNames.has(normalizedSender));
    const isSystem = !metaText || !sender;

    if (!text) {
      return null;
    }

    return { id, sender, text, metaText, timestampMs, isOutgoing, isSystem };
  }

  function collectParsedMessages(limit = 60) {
    const nodes = getMessageElements().slice(-limit);
    const parsed = [];

    for (const node of nodes) {
      const item = parseMessageNode(node);
      if (item?.id) {
        parsed.push(item);
      }
    }

    return parsed;
  }

  function markProcessed(messageId) {
    state.processedMessageIds.add(messageId);
    if (state.processedMessageIds.size <= MAX_TRACKED_MESSAGES) {
      return;
    }

    const first = state.processedMessageIds.values().next();
    if (!first.done) {
      state.processedMessageIds.delete(first.value);
    }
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

  function findSendButton() {
    const selectors = [
      '#main footer button[aria-label="Enviar"]',
      '#main footer button[aria-label="Send"]',
      '#main footer [data-testid="compose-btn-send"]',
      '#main footer button span[data-icon="send"]',
      '#main footer button span[data-icon="wds-ic-send-filled"]',
    ];

    for (const selector of selectors) {
      const node = document.querySelector(selector);
      const button = node instanceof HTMLButtonElement ? node : node?.closest?.("button");
      if (button instanceof HTMLButtonElement) {
        return button;
      }
    }

    const icon = document.querySelector('#main footer [data-icon*="send"]');
    return icon instanceof HTMLElement ? icon.closest("button") : null;
  }

  function isComposerBusy(composer) {
    return Boolean(getComposerText(composer));
  }

  function getComposerText(composer) {
    return String(composer?.innerText || composer?.textContent || "")
      .replace(/\u00a0/g, " ")
      .trim();
  }

  function selectComposerContents(composer) {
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

  function dispatchComposerInput(composer, text, inputType = "insertText") {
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

    composer.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function clearComposerText(composer) {
    selectComposerContents(composer);
    document.execCommand("delete", false);

    if (getComposerText(composer)) {
      composer.textContent = "";
      dispatchComposerInput(composer, "", "deleteContentBackward");
    }
  }

  function setComposerText(composer, text) {
    clearComposerText(composer);
    selectComposerContents(composer);

    const inserted = document.execCommand("insertText", false, text);
    if (inserted) {
      return;
    }

    if (getComposerText(composer) !== text.trim()) {
      composer.textContent = text;
      dispatchComposerInput(composer, text);
    }
  }

  function pressEnterToSend(composer) {
    const eventOptions = {
      bubbles: true,
      cancelable: true,
      key: "Enter",
      code: "Enter",
      which: 13,
      keyCode: 13,
    };

    composer.dispatchEvent(new KeyboardEvent("keydown", eventOptions));
    composer.dispatchEvent(new KeyboardEvent("keypress", eventOptions));
    composer.dispatchEvent(new KeyboardEvent("keyup", eventOptions));
  }

  async function waitForSendButton(timeoutMs = 2500) {
    const startedAt = Date.now();

    while (Date.now() - startedAt <= timeoutMs) {
      const sendButton = findSendButton();
      if (sendButton && !sendButton.disabled && sendButton.getAttribute("aria-disabled") !== "true") {
        return sendButton;
      }

      await wait(80);
    }

    return null;
  }

  async function waitForComposerText(composer, expectedText, timeoutMs = 1200) {
    const expected = String(expectedText || "").trim();
    const startedAt = Date.now();

    while (Date.now() - startedAt <= timeoutMs) {
      if (getComposerText(composer) === expected) {
        return true;
      }

      await wait(50);
    }

    return false;
  }

  async function waitForComposerToClear(composer, timeoutMs = 2500) {
    const startedAt = Date.now();

    while (Date.now() - startedAt <= timeoutMs) {
      if (!getComposerText(composer)) {
        return true;
      }

      await wait(80);
    }

    return false;
  }

  async function sendReply(replyText) {
    const composer = findComposer();
    if (!composer) {
      throw new Error("Nao achei o campo de mensagem.");
    }

    if (state.config.blockWhileTyping && isComposerBusy(composer)) {
      throw new Error("A caixa de mensagem ja tem texto digitado.");
    }

    setComposerText(composer, replyText);

    if (!(await waitForComposerText(composer, replyText))) {
      throw new Error("O WhatsApp nao aceitou o texto no campo de mensagem.");
    }

    const sendButton = await waitForSendButton();
    if (sendButton) {
      sendButton.click();
    } else {
      pressEnterToSend(composer);
    }

    if (!(await waitForComposerToClear(composer))) {
      throw new Error("O WhatsApp nao confirmou o envio; a mensagem continuou na caixa.");
    }
  }

  async function sendManualTestMessage(customText) {
    const text = String(customText || "").trim() || getManualTestMessage();
    if (!text) {
      throw new Error("Nao ha texto para o teste.");
    }

    await sendReply(text);
    log(`Teste enviado manualmente: "${text}"`, true);
    return text;
  }

  function wait(ms) {
    return new Promise((resolve) => window.setTimeout(resolve, ms));
  }

  function randomDelayMs() {
    const min = state.config.randomDelayMinMs;
    const max = state.config.randomDelayMaxMs;
    if (max <= min) {
      return min;
    }
    return Math.floor(min + Math.random() * (max - min));
  }

  function pruneProtectionState(now = Date.now()) {
    state.replyHistory = state.replyHistory.filter((timestamp) => now - timestamp <= state.config.replyWindowMs);

    for (const [senderKey, timestamp] of state.lastReplyBySender.entries()) {
      if (now - timestamp > Math.max(state.config.senderCooldownMs, state.config.replyWindowMs)) {
        state.lastReplyBySender.delete(senderKey);
      }
    }

    for (const [signature, timestamp] of state.lastTriggerBySignature.entries()) {
      if (now - timestamp > Math.max(state.config.duplicateWindowMs, 3000)) {
        state.lastTriggerBySignature.delete(signature);
      }
    }
  }

  function getTriggerSignature(message) {
    return `${senderRuleKey(message.sender)}|${normalizeText(message.text)}`;
  }

  function checkReplyProtection(message) {
    const now = Date.now();
    pruneProtectionState(now);

    if (state.config.singlePendingReply && state.pendingReplies.size > 0) {
      return "Ja existe uma resposta pendente, entao este trigger foi ignorado.";
    }

    const elapsed = now - state.lastReplyAt;
    if (elapsed < state.config.cooldownMs) {
      return `Cooldown global ativo. Ignorando: "${message.text}"`;
    }

    const senderKey = senderRuleKey(message.sender);
    const lastSenderReplyAt = state.lastReplyBySender.get(senderKey) || 0;
    if (state.config.senderCooldownMs > 0 && now - lastSenderReplyAt < state.config.senderCooldownMs) {
      return `Cooldown do remetente ${message.sender} ainda ativo.`;
    }

    const signature = getTriggerSignature(message);
    if (state.pendingTriggerSignatures.has(signature)) {
      return "Esse gatilho ja esta em processamento.";
    }

    const lastDuplicateAt = state.lastTriggerBySignature.get(signature) || 0;
    if (now - lastDuplicateAt < Math.max(state.config.duplicateWindowMs, 3000)) {
      return "Mensagem repetida bloqueada pela protecao de duplicidade.";
    }

    if (state.config.maxRepliesPerWindow > 0 && state.replyHistory.length >= state.config.maxRepliesPerWindow) {
      return `Limite de ${state.config.maxRepliesPerWindow} respostas na janela atual atingido.`;
    }

    return "";
  }

  function registerReply(message) {
    const now = Date.now();
    state.lastReplyAt = now;
    state.replyHistory.push(now);
    state.lastReplyBySender.set(senderRuleKey(message.sender), now);
    state.lastTriggerBySignature.set(getTriggerSignature(message), now);
    pruneProtectionState(now);
  }

  function seedCurrentMessagesAsSeen() {
    state.processedMessageIds.clear();
    const parsedMessages = collectParsedMessages();
    mergeSeenCounts(countMessageKeys(parsedMessages));

    for (const parsed of parsedMessages) {
      markProcessed(parsed.id);
      if (parsed.sender && !parsed.isSystem && !parsed.isOutgoing) {
        rememberRecentSender(parsed.sender);
      }
    }
  }

  function syncCurrentChat(forceReseed = false) {
    const nextChatKey = getCurrentChatKey();
    if (!nextChatKey) {
      return false;
    }

    if (!forceReseed && state.currentChatKey === nextChatKey) {
      return true;
    }

    state.currentChatKey = nextChatKey;
    state.chatBaselineMsByChat.set(state.currentChatKey, Date.now());
    state.pendingReplies.clear();
    state.pendingTriggerSignatures.clear();
    state.recentSenders = [];
    renderCurrentChatSenders();
    seedCurrentMessagesAsSeen();
    renderCurrentChatSenders();
    log(`Chat sincronizado: ${getCurrentChatTitle()}. Mensagens antigas foram ignoradas.`, true);
    refreshStatus();
    return true;
  }

  async function maybeReply(message) {
    if (!state.config.active) {
      return;
    }

    if (message.isSystem || message.isOutgoing) {
      return;
    }

    if (!message.sender || !senderMatches(message.sender)) {
      return;
    }

    if (!messageMatches(message.text)) {
      return;
    }

    if (state.pendingReplies.has(message.id)) {
      return;
    }

    const protectionBlockReason = checkReplyProtection(message);
    if (protectionBlockReason) {
      log(protectionBlockReason);
      return;
    }

    const replyText = pickResponse();
    if (!replyText) {
      log("Sem respostas configuradas, nada foi enviado.");
      return;
    }

    state.pendingReplies.add(message.id);
    state.pendingTriggerSignatures.add(getTriggerSignature(message));
    const delay = randomDelayMs();
    const chatKeyAtTrigger = state.currentChatKey;
    log(`Trigger detectado de ${message.sender}. Respondendo em ${(delay / 1000).toFixed(1)} s.`);

    try {
      await wait(delay);

      if (!chatKeyAtTrigger || state.currentChatKey !== chatKeyAtTrigger) {
        log("Conversa mudou antes do envio, resposta cancelada.");
        return;
      }

      await sendReply(replyText);
      registerReply(message);
      log(`Resposta enviada: "${replyText}"`, true);
    } catch (error) {
      log(`Falha ao responder: ${error.message || error}`, true);
    } finally {
      state.pendingReplies.delete(message.id);
      state.pendingTriggerSignatures.delete(getTriggerSignature(message));
    }
  }

  function scanMessages(options = {}) {
    const { force = false } = options;
    syncCurrentChat();

    if (!force && !shouldRunBackgroundScan()) {
      return;
    }

    const parsedMessages = collectParsedMessages();
    if (!parsedMessages.length) {
      return;
    }

    const seenCounts = getSeenCountsForCurrentChat();
    const currentCounts = countMessageKeys(parsedMessages);
    const occurrenceCounts = new Map();

    for (const [index, parsed] of parsedMessages.entries()) {
      const key = getMessageStableKey(parsed);
      const occurrenceIndex = (occurrenceCounts.get(key) || 0) + 1;
      occurrenceCounts.set(key, occurrenceIndex);

      if (state.processedMessageIds.has(parsed.id)) {
        continue;
      }

      markProcessed(parsed.id);
      if (occurrenceIndex <= (seenCounts.get(key) || 0)) {
        continue;
      }

      if (parsed.sender && !parsed.isSystem && !parsed.isOutgoing) {
        rememberRecentSender(parsed.sender);
      }

      if (!isMessageAfterChatBaseline(parsed)) {
        continue;
      }

      if (!isNearMessageTail(parsedMessages, index)) {
        continue;
      }

      maybeReply(parsed);
    }

    mergeSeenCounts(currentCounts);
  }

  function scheduleScan(delay = 120) {
    window.clearTimeout(state.scanTimer);
    state.scanTimer = window.setTimeout(() => scanMessages(), delay);
  }

  function attachObserver() {
    if (!shouldRunBackgroundScan()) {
      return;
    }

    const nextRoot = document.querySelector("#main") || document.body;
    if (!nextRoot || state.observedRoot === nextRoot) {
      return;
    }

    if (state.observer) {
      state.observer.disconnect();
    }

    state.observer = new MutationObserver((mutations) => {
      if (mutations.some((mutation) => mutation.addedNodes.length > 0)) {
        scheduleScan(80);
      }
      refreshStatus();
    });

    state.observer.observe(nextRoot, { childList: true, subtree: true });
    state.observedRoot = nextRoot;
    log("Observador conectado.");
  }

  function refreshStatus() {
    if (!state.ui.status) {
      return;
    }

    const currentTitle = getCurrentChatTitle() || "nenhuma conversa aberta";
    const activeText = state.config.active ? "ativo" : "pausado";
    const senderCount = getAnySenderForChat()
      ? "qualquer"
      : (getWatchedSenderRulesForChat().length || "nenhum");
    pruneProtectionState();
    state.ui.status.textContent = `Status: ${activeText} | chat atual: ${currentTitle} | remetentes: ${senderCount} | fila: ${state.pendingReplies.size} | janela: ${state.replyHistory.length}`;
    state.ui.toggle.checked = state.config.active;
    state.ui.blockWhileTyping.checked = state.config.blockWhileTyping;
    state.ui.singlePendingReply.checked = state.config.singlePendingReply;
    state.ui.debug.checked = state.config.debug;
    if (state.ui.launcher) {
      state.ui.launcher.dataset.active = state.config.active ? "true" : "false";
      state.ui.launcher.textContent = state.config.active ? "WA ON" : "WA OFF";
    }
  }

  function buildPanel() {
    const panel = document.createElement("div");
    panel.id = PANEL_ID;
    panel.classList.add("is-collapsed");
    panel.innerHTML = `
      <button type="button" class="wa-trigger-launcher" data-action="toggle-panel">WA OFF</button>
      <div class="wa-trigger-card">
        <div class="wa-trigger-header">
          <strong>WA Trigger</strong>
          <button type="button" data-action="collapse">×</button>
        </div>
        <div class="wa-trigger-body">
          <label class="wa-trigger-inline">
            <input type="checkbox" data-field="active" />
            Ativar automacao
          </label>
          <label class="wa-trigger-inline">
            <input type="checkbox" data-field="anySender" />
            Qualquer contato
          </label>
          <div class="wa-trigger-hint">
            O script observa somente a conversa aberta no momento. Ao trocar de chat, ele passa a seguir o chat novo sem responder mensagens antigas.
          </div>
          <label>
            Contatos ou numeros permitidos
            <textarea data-field="watchedSenders" rows="3" placeholder="Opcional: um por linha"></textarea>
          </label>
          <div class="wa-trigger-actions">
            <button type="button" data-action="load-senders">Ler contatos do chat</button>
            <button type="button" data-action="select-all-senders">Marcar todos</button>
            <button type="button" data-action="clear-senders">Limpar marcados</button>
          </div>
          <div class="wa-trigger-hint">
            Contatos detectados neste chat. Marque so os que podem disparar a resposta.
          </div>
          <div class="wa-trigger-chip-list" data-role="sender-chips"></div>
          <label>Gatilhos</label>
          <div class="wa-trigger-list-box">
            <div class="wa-trigger-dynamic-list" data-role="trigger-list"></div>
            <button type="button" data-action="add-trigger">+ Gatilho</button>
          </div>
          <label>Respostas aleatorias</label>
          <div class="wa-trigger-list-box">
            <div class="wa-trigger-dynamic-list" data-role="response-list"></div>
            <button type="button" data-action="add-response">+ Resposta</button>
          </div>
          <div class="wa-trigger-grid">
            <label>
              Match
              <select data-field="matchMode">
                <option value="contains">contains</option>
                <option value="exact">exact</option>
              </select>
            </label>
            <label>
              Cooldown geral (s)
              <input type="number" data-field="cooldownMs" min="0" step="1" />
            </label>
            <label>
              Cooldown contato (s)
              <input type="number" data-field="senderCooldownMs" min="0" step="1" />
            </label>
            <label>
              Bloquear repetida por (s)
              <input type="number" data-field="duplicateWindowMs" min="0" step="1" />
            </label>
            <label>
              Max respostas por vez
              <input type="number" data-field="maxRepliesPerWindow" min="0" step="1" />
            </label>
            <label>
              Janela de limite (s)
              <input type="number" data-field="replyWindowMs" min="0" step="1" />
            </label>
            <label>
              Atraso min (s)
              <input type="number" data-field="randomDelayMinMs" min="0" step="0.1" />
            </label>
            <label>
              Atraso max (s)
              <input type="number" data-field="randomDelayMaxMs" min="0" step="0.1" />
            </label>
          </div>
          <label class="wa-trigger-inline">
            <input type="checkbox" data-field="blockWhileTyping" />
            Nao sobrescrever texto digitado
          </label>
          <label class="wa-trigger-inline">
            <input type="checkbox" data-field="singlePendingReply" />
            Uma resposta pendente por vez
          </label>
          <label class="wa-trigger-inline">
            <input type="checkbox" data-field="debug" />
            Mostrar logs
          </label>
          <div class="wa-trigger-actions">
            <button type="button" data-action="scan">Ler chat agora</button>
            <button type="button" data-action="send-test">Enviar teste</button>
            <button type="button" data-action="reset-runtime">Resetar</button>
            <button type="button" data-action="clear-log">Limpar log</button>
          </div>
          <div class="wa-trigger-status" data-role="status"></div>
          <pre class="wa-trigger-log" data-role="log"></pre>
        </div>
      </div>
    `;

    const style = document.createElement("style");
    style.textContent = `
      #${PANEL_ID} {
        position: fixed;
        bottom: 18px;
        right: 18px;
        z-index: 999999;
        display: flex;
        flex-direction: column;
        align-items: flex-end;
        gap: 10px;
        font-family: Arial, sans-serif;
        color: #e8fff8;
      }

      #${PANEL_ID} .wa-trigger-launcher {
        border: 0;
        min-width: 72px;
        height: 44px;
        border-radius: 999px;
        padding: 0 16px;
        background: linear-gradient(135deg, #1f8f4d, #25d366);
        color: #052814;
        font-weight: 800;
        cursor: pointer;
        box-shadow: 0 12px 30px rgba(0, 0, 0, 0.22);
      }

      #${PANEL_ID} .wa-trigger-launcher[data-active="false"] {
        background: linear-gradient(135deg, #6c757d, #adb5bd);
        color: #0b1216;
      }

      #${PANEL_ID} .wa-trigger-card {
        width: 360px;
        max-height: calc(100vh - 36px);
        overflow: auto;
        background: rgba(17, 27, 33, 0.96);
        border: 1px solid rgba(37, 211, 102, 0.35);
        border-radius: 14px;
        box-shadow: 0 18px 40px rgba(0, 0, 0, 0.28);
        backdrop-filter: blur(10px);
      }

      #${PANEL_ID} .wa-trigger-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 10px 12px;
        border-bottom: 1px solid rgba(255, 255, 255, 0.08);
      }

      #${PANEL_ID} .wa-trigger-header button,
      #${PANEL_ID} .wa-trigger-actions button {
        border: 0;
        border-radius: 10px;
        background: #25d366;
        color: #052814;
        font-weight: 700;
        cursor: pointer;
        padding: 8px 10px;
      }

      #${PANEL_ID} .wa-trigger-body {
        display: grid;
        gap: 10px;
        padding: 12px;
      }

      #${PANEL_ID} label {
        display: grid;
        gap: 6px;
        font-size: 12px;
      }

      #${PANEL_ID} input[type="text"],
      #${PANEL_ID} input[type="number"],
      #${PANEL_ID} textarea,
      #${PANEL_ID} select {
        width: 100%;
        box-sizing: border-box;
        border: 1px solid rgba(255, 255, 255, 0.12);
        border-radius: 10px;
        background: rgba(255, 255, 255, 0.06);
        color: #f3fff9;
        padding: 8px 10px;
        resize: vertical;
      }

      #${PANEL_ID} .wa-trigger-inline {
        display: flex;
        grid-auto-flow: column;
        justify-content: start;
        align-items: center;
        gap: 8px;
      }

      #${PANEL_ID} .wa-trigger-grid {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 10px;
      }

      #${PANEL_ID} .wa-trigger-actions {
        display: flex;
        gap: 8px;
        flex-wrap: wrap;
      }

      #${PANEL_ID} .wa-trigger-list-box {
        display: grid;
        gap: 8px;
      }

      #${PANEL_ID} .wa-trigger-dynamic-list {
        display: grid;
        gap: 8px;
      }

      #${PANEL_ID} .wa-trigger-list-row {
        display: grid;
        grid-template-columns: minmax(0, 1fr) auto;
        gap: 8px;
      }

      #${PANEL_ID} .wa-trigger-list-row button,
      #${PANEL_ID} .wa-trigger-list-box > button {
        border: 0;
        border-radius: 10px;
        background: rgba(37, 211, 102, 0.16);
        color: #d9fff0;
        cursor: pointer;
        padding: 8px 10px;
        font-weight: 700;
      }

      #${PANEL_ID} .wa-trigger-status {
        font-size: 12px;
        color: #b6dfcc;
      }

      #${PANEL_ID} .wa-trigger-hint {
        font-size: 12px;
        line-height: 1.45;
        color: #b6dfcc;
        padding: 8px 10px;
        border-radius: 10px;
        background: rgba(255, 255, 255, 0.06);
      }

      #${PANEL_ID} .wa-trigger-log {
        min-height: 120px;
        max-height: 180px;
        overflow: auto;
        margin: 0;
        border-radius: 10px;
        background: rgba(0, 0, 0, 0.28);
        padding: 10px;
        white-space: pre-wrap;
        word-break: break-word;
        font-size: 11px;
        line-height: 1.45;
      }

      #${PANEL_ID} .wa-trigger-chip-list {
        display: grid;
        gap: 8px;
      }

      #${PANEL_ID} .wa-trigger-chip-list.is-disabled {
        opacity: 0.55;
      }

      #${PANEL_ID} .wa-trigger-contact {
        display: flex;
        align-items: center;
        gap: 8px;
        border: 1px solid rgba(255, 255, 255, 0.14);
        border-radius: 12px;
        background: rgba(255, 255, 255, 0.06);
        color: #f3fff9;
        padding: 8px 10px;
        cursor: pointer;
        font-size: 12px;
      }

      #${PANEL_ID} .wa-trigger-contact.is-selected {
        background: rgba(37, 211, 102, 0.22);
        border-color: rgba(37, 211, 102, 0.45);
      }

      #${PANEL_ID} .wa-trigger-contact input {
        margin: 0;
      }

      #${PANEL_ID} .wa-trigger-empty {
        font-size: 12px;
        color: #8fb3a2;
      }

      #${PANEL_ID}.is-collapsed .wa-trigger-card {
        display: none;
      }
    `;

    document.head.appendChild(style);
    document.body.appendChild(panel);

    state.panel = panel;
    state.ui = {
      launcher: panel.querySelector('[data-action="toggle-panel"]'),
      toggle: panel.querySelector('[data-field="active"]'),
      anySender: panel.querySelector('[data-field="anySender"]'),
      watchedSenders: panel.querySelector('[data-field="watchedSenders"]'),
      senderChips: panel.querySelector('[data-role="sender-chips"]'),
      triggerList: panel.querySelector('[data-role="trigger-list"]'),
      responseList: panel.querySelector('[data-role="response-list"]'),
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
      scanButton: panel.querySelector('[data-action="scan"]'),
      clearLogButton: panel.querySelector('[data-action="clear-log"]'),
      loadSendersButton: panel.querySelector('[data-action="load-senders"]'),
      selectAllSendersButton: panel.querySelector('[data-action="select-all-senders"]'),
      clearSendersButton: panel.querySelector('[data-action="clear-senders"]'),
      addTriggerButton: panel.querySelector('[data-action="add-trigger"]'),
      addResponseButton: panel.querySelector('[data-action="add-response"]'),
      sendTestButton: panel.querySelector('[data-action="send-test"]'),
      resetRuntimeButton: panel.querySelector('[data-action="reset-runtime"]'),
      collapseButton: panel.querySelector('[data-action="collapse"]'),
    };

    state.ui.scanButton.addEventListener("click", () => {
      log("Leitura manual disparada.");
      scanMessages({ force: true });
    });

    state.ui.clearLogButton.addEventListener("click", () => {
      state.logLines = [];
      state.ui.log.textContent = "";
    });

    state.ui.loadSendersButton.addEventListener("click", () => {
      loadRecentSendersFromChat();
    });

    state.ui.selectAllSendersButton.addEventListener("click", () => {
      selectAllRecentSenders();
    });

    state.ui.clearSendersButton.addEventListener("click", () => {
      if (state.ui.anySender?.checked) {
        state.ui.anySender.checked = false;
      }

      updateWatchedSendersField([]);
      persistCurrentPanel({ silent: false, rerender: false });
      log("Lista de remetentes permitidos foi limpa.");
    });

    state.ui.addTriggerButton.addEventListener("click", () => {
      addListRow(state.ui.triggerList, "trigger", "Ex: ou");
      requestAutoSave();
    });

    state.ui.addResponseButton.addEventListener("click", () => {
      addListRow(state.ui.responseList, "response", "Ex: pode enviar");
      requestAutoSave();
    });

    state.ui.sendTestButton.addEventListener("click", async () => {
      try {
        await sendManualTestMessage();
      } catch (error) {
        log(`Falha no teste manual: ${error.message || error}`, true);
      }
    });

    state.ui.resetRuntimeButton.addEventListener("click", () => {
      resetRuntimeState({ keepLog: true });
    });

    state.ui.watchedSenders.addEventListener("input", () => {
      renderSenderSuggestions();
      requestAutoSave();
    });

    state.ui.anySender?.addEventListener("change", () => {
      updateSenderFilterUI();
      requestAutoSave();
    });

    state.ui.senderChips.addEventListener("change", (event) => {
      const target = event.target;
      if (!(target instanceof HTMLInputElement)) {
        return;
      }

      const senderName = target.dataset.sender || target.closest("[data-sender]")?.dataset.sender;
      if (senderName) {
        toggleWatchedSender(senderName);
      }
    });

    state.ui.triggerList.addEventListener("input", () => {
      requestAutoSave();
    });

    state.ui.responseList.addEventListener("input", () => {
      requestAutoSave();
    });

    state.ui.triggerList.addEventListener("click", (event) => {
      const target = event.target;
      if (target instanceof HTMLButtonElement && target.dataset.action === "remove-list-row") {
        removeListRow(target);
        requestAutoSave();
      }
    });

    state.ui.responseList.addEventListener("click", (event) => {
      const target = event.target;
      if (target instanceof HTMLButtonElement && target.dataset.action === "remove-list-row") {
        removeListRow(target);
        requestAutoSave();
      }
    });

    const autoSaveFields = [
      state.ui.matchMode,
      state.ui.cooldownMs,
      state.ui.senderCooldownMs,
      state.ui.duplicateWindowMs,
      state.ui.maxRepliesPerWindow,
      state.ui.replyWindowMs,
      state.ui.randomDelayMinMs,
      state.ui.randomDelayMaxMs,
      state.ui.anySender,
      state.ui.blockWhileTyping,
      state.ui.singlePendingReply,
      state.ui.debug,
    ];

    for (const field of autoSaveFields) {
      field?.addEventListener("input", () => requestAutoSave());
      field?.addEventListener("change", () => requestAutoSave());
    }

    state.ui.toggle.addEventListener("change", () => {
      persistCurrentPanel({ silent: false, rerender: false });
      if (state.ui.toggle.checked) {
        attachObserver();
        scheduleScan(120);
      }
    });

    state.ui.launcher.addEventListener("click", () => {
      panel.classList.toggle("is-collapsed");
      if (!panel.classList.contains("is-collapsed")) {
        scheduleScan(120);
      }
    });

    state.ui.collapseButton.addEventListener("click", () => {
      panel.classList.add("is-collapsed");
    });
  }

  function readConfigFromPanel() {
    return applyAnySenderToConfig(applyWatchedSendersToConfig({
      active: state.ui.toggle.checked,
      anySender: state.ui.anySender?.checked !== false,
      anySenderByChat: { ...(state.config.anySenderByChat || {}) },
      watchedSenders: state.ui.watchedSenders.value,
      watchedSendersByChat: { ...(state.config.watchedSendersByChat || {}) },
      triggers: listToConfigString(getListValuesFromContainer(state.ui.triggerList)),
      responses: listToConfigString(getListValuesFromContainer(state.ui.responseList)),
      matchMode: state.ui.matchMode.value,
      cooldownMs: secondsToMs(state.ui.cooldownMs.value, state.config.cooldownMs),
      senderCooldownMs: secondsToMs(state.ui.senderCooldownMs.value, state.config.senderCooldownMs),
      duplicateWindowMs: secondsToMs(state.ui.duplicateWindowMs.value, state.config.duplicateWindowMs),
      maxRepliesPerWindow: state.ui.maxRepliesPerWindow.value,
      replyWindowMs: secondsToMs(state.ui.replyWindowMs.value, state.config.replyWindowMs),
      randomDelayMinMs: secondsToMs(state.ui.randomDelayMinMs.value, state.config.randomDelayMinMs),
      randomDelayMaxMs: secondsToMs(state.ui.randomDelayMaxMs.value, state.config.randomDelayMaxMs),
      blockWhileTyping: state.ui.blockWhileTyping.checked,
      singlePendingReply: state.ui.singlePendingReply.checked,
      debug: state.ui.debug.checked,
    }, state.ui.watchedSenders.value), state.ui.anySender?.checked !== false);
  }

  function renderConfig() {
    if (!state.panel) {
      return;
    }

    state.ui.toggle.checked = state.config.active;
    state.ui.anySender.checked = getAnySenderForChat();
    state.ui.watchedSenders.value = getWatchedSendersForChat();
    setListValuesInContainer(state.ui.triggerList, "trigger", parseMultilineList(state.config.triggers), "Ex: ou");
    setListValuesInContainer(state.ui.responseList, "response", parseMultilineList(state.config.responses), "Ex: pode enviar");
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
    updateSenderFilterUI();
    renderSenderSuggestions();
  }

  function canStartRuntime() {
    return Boolean(
      document.body &&
        document.head &&
        document.querySelector("#pane-side") &&
        document.querySelector("#main")
    );
  }

  function startRuntime() {
    if (state.runtimeStarted || !canStartRuntime() || document.getElementById(PANEL_ID)) {
      return false;
    }

    state.runtimeStarted = true;
    buildPanel();
    renderConfig();
    syncCurrentChat();
    refreshStatus();
    attachObserver();

    state.pollTimer = window.setInterval(() => {
      if (!shouldRunBackgroundScan()) {
        refreshStatus();
        return;
      }

      attachObserver();
      refreshStatus();
      scanMessages();
    }, 1200);

    scheduleScan(900);
    window.__waTriggerApi = {
      forceScan: () => scanMessages({ force: true }),
      getCurrentChatTitle,
      getCurrentChatKey,
      getConfig: () => ({ ...state.config }),
      saveConfig,
      sendTestMessage: sendManualTestMessage,
      refreshContacts: loadRecentSendersFromChat,
      resetRuntimeState,
      getState: () => ({
        currentChatKey: state.currentChatKey,
        pendingReplies: Array.from(state.pendingReplies),
        processedCount: state.processedMessageIds.size,
        recentSenders: [...state.recentSenders],
      }),
    };
    log("Script iniciado.", true);
    return true;
  }

  function scheduleRuntimeBootstrap(delay = 0) {
    window.setTimeout(() => {
      const runner = () => {
        if (!startRuntime()) {
          scheduleRuntimeBootstrap(1200);
        }
      };

      if (typeof window.requestIdleCallback === "function") {
        window.requestIdleCallback(runner, { timeout: 1500 });
      } else {
        runner();
      }
    }, delay);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => scheduleRuntimeBootstrap(1600), { once: true });
  } else {
    scheduleRuntimeBootstrap(1600);
  }

  window.addEventListener("load", () => scheduleRuntimeBootstrap(2400), { once: true });
})();
