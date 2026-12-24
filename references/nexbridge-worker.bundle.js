var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// src/lib/errors.js
var ApiError = class extends Error {
  static {
    __name(this, "ApiError");
  }
  constructor(service, status, message, retryable = false) {
    super(`${service}: ${message}`);
    this.name = "ApiError";
    this.service = service;
    this.status = status;
    this.retryable = retryable;
  }
};
function isRetryableStatus(status) {
  return status === 408 || status === 429 || status >= 500;
}
__name(isRetryableStatus, "isRetryableStatus");
function formatPublicError(error) {
  if (error instanceof ApiError) return `HTTP ${error.status}: ${error.message.replace(/^\w+:\s*/, "").slice(0, 160)}`;
  return "\u4E34\u65F6\u670D\u52A1\u5F02\u5E38";
}
__name(formatPublicError, "formatPublicError");

// src/lib/tags.js
var BUILTIN_TAGS = Object.freeze([
  Object.freeze({ index: 0, name: "\u65E5\u5E38", hashtag: "#\u65E5\u5E38" }),
  Object.freeze({ index: 1, name: "\u7075\u611F", hashtag: "#\u7075\u611F" }),
  Object.freeze({ index: 2, name: "\u5F85\u529E", hashtag: "#\u5F85\u529E" }),
  Object.freeze({ index: 3, name: "\u8D44\u6599", hashtag: "#\u8D44\u6599" }),
  Object.freeze({ index: 4, name: "\u6280\u672F", hashtag: "#\u6280\u672F" }),
  Object.freeze({ index: 5, name: "\u9879\u76EE", hashtag: "#\u9879\u76EE" }),
  Object.freeze({ index: 6, name: "\u5DE5\u4F5C", hashtag: "#\u5DE5\u4F5C" }),
  Object.freeze({ index: 7, name: "\u8D22\u52A1", hashtag: "#\u8D22\u52A1" }),
  Object.freeze({ index: 8, name: "\u5BB6\u65CF", hashtag: "#\u5BB6\u65CF" }),
  Object.freeze({ index: 9, name: "\u5BB6\u5EAD", hashtag: "#\u5BB6\u5EAD" }),
  Object.freeze({ index: 10, name: "\u5065\u5EB7", hashtag: "#\u5065\u5EB7" }),
  Object.freeze({ index: 11, name: "\u65C5\u884C", hashtag: "#\u65C5\u884C" })
]);
function isValidTagIndex(index) {
  return Number.isInteger(index) && index >= 0 && index < BUILTIN_TAGS.length;
}
__name(isValidTagIndex, "isValidTagIndex");
function getTagByIndex(index) {
  return isValidTagIndex(index) ? BUILTIN_TAGS[index] : null;
}
__name(getTagByIndex, "getTagByIndex");
function normalizeTagIndices(indices) {
  if (!Array.isArray(indices)) return [];
  const unique = /* @__PURE__ */ new Set();
  for (const raw of indices) {
    const num = Number(raw);
    if (isValidTagIndex(num)) unique.add(num);
  }
  return [...unique].sort((a, b) => a - b);
}
__name(normalizeTagIndices, "normalizeTagIndices");
function parseSelectedTags(raw) {
  if (Array.isArray(raw)) return normalizeTagIndices(raw);
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    return normalizeTagIndices(JSON.parse(raw));
  } catch {
    return [];
  }
}
__name(parseSelectedTags, "parseSelectedTags");
function serializeSelectedTags(indices) {
  return JSON.stringify(normalizeTagIndices(indices));
}
__name(serializeSelectedTags, "serializeSelectedTags");
function toggleTagIndex(currentIndices, tagIndex) {
  if (!isValidTagIndex(tagIndex)) return normalizeTagIndices(currentIndices);
  const next = new Set(normalizeTagIndices(currentIndices));
  if (next.has(tagIndex)) next.delete(tagIndex);
  else next.add(tagIndex);
  return [...next].sort((a, b) => a - b);
}
__name(toggleTagIndex, "toggleTagIndex");
function formatSelectedTags(indices) {
  return normalizeTagIndices(indices).map((index) => BUILTIN_TAGS[index].hashtag).join(" ");
}
__name(formatSelectedTags, "formatSelectedTags");
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
__name(escapeRegExp, "escapeRegExp");
function hasHashtag(text, tagName) {
  if (!text || !tagName) return false;
  const pattern = new RegExp(
    `(?<![A-Za-z0-9_/:])#${escapeRegExp(tagName)}(?![\\p{L}\\p{N}_-])`,
    "u"
  );
  return pattern.test(text);
}
__name(hasHashtag, "hasHashtag");
function composeContent(rawContent, selectedIndices) {
  const base = String(rawContent || "").trim();
  const tagsToAppend = normalizeTagIndices(selectedIndices).map((index) => BUILTIN_TAGS[index]).filter((tag) => !hasHashtag(base, tag.name)).map((tag) => tag.hashtag);
  if (!tagsToAppend.length) return base;
  if (!base) return tagsToAppend.join(" ");
  return `${base}

${tagsToAppend.join(" ")}`;
}
__name(composeContent, "composeContent");

// src/adapters/telegram.js
var TELEGRAM_TEXT_LIMIT = 4096;
var TELEGRAM_CAPTION_LIMIT = 1024;
var TAG_COLUMNS = 3;
async function callTelegram(env, method, payload) {
  let response;
  try {
    response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
  } catch (error) {
    throw new ApiError("Telegram", 0, error.message, true);
  }
  let data;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok || !data?.ok) {
    const status = data?.error_code || response.status;
    throw new ApiError("Telegram", status, data?.description || `HTTP ${response.status}`, isRetryableStatus(status));
  }
  return data.result;
}
__name(callTelegram, "callTelegram");
var answerCallback = /* @__PURE__ */ __name((env, callbackQueryId, text) => callTelegram(env, "answerCallbackQuery", { callback_query_id: callbackQueryId, text }), "answerCallback");
var editMessage = /* @__PURE__ */ __name((env, chatId, messageId, text, replyMarkup) => callTelegram(env, "editMessageText", {
  chat_id: chatId,
  message_id: messageId,
  text,
  ...replyMarkup ? { reply_markup: replyMarkup } : {}
}), "editMessage");
function buildControlPayload(sessionId, selectedTags = [], mediaCount = 0) {
  const normalized = normalizeTagIndices(selectedTags);
  const selectedSet = new Set(normalized);
  const tagRows = [];
  for (let offset = 0; offset < BUILTIN_TAGS.length; offset += TAG_COLUMNS) {
    tagRows.push(
      BUILTIN_TAGS.slice(offset, offset + TAG_COLUMNS).map((tag) => ({
        text: selectedSet.has(tag.index) ? `\u2705 ${tag.name}` : `\u2B1C ${tag.name}`,
        callback_data: `t|${tag.index}|${sessionId}`
      }))
    );
  }
  const inline_keyboard = [
    ...tagRows,
    [
      { text: "\u{1F31F} \u516C\u5F00\u540C\u6B65 (Public)", callback_data: `v|PUB|${sessionId}` },
      { text: "\u{1F512} \u79C1\u6709\u5B58\u6863 (Private)", callback_data: `v|PRV|${sessionId}` }
    ]
  ];
  const mediaLabel = mediaCount > 0 ? `\uFF08\u5DF2\u6536\u96C6 ${mediaCount} \u5F20\u56FE\u7247\uFF09` : "";
  const tagsLabel = normalized.length ? formatSelectedTags(normalized) : "\u65E0";
  const text = `\u{1F4E6} \u8D44\u6E90\u5DF2\u6682\u5B58${mediaLabel}
\u5DF2\u9009\u6807\u7B7E\uFF1A${tagsLabel}

\u70B9\u51FB\u4E0B\u65B9\u6807\u7B7E\u53EF\u591A\u9009\u6216\u53D6\u6D88\uFF0C\u9009\u597D\u540E\u76F4\u63A5\u70B9\u51FB\u540C\u6B65\u6A21\u5F0F\uFF1A`;
  return { text, reply_markup: { inline_keyboard } };
}
__name(buildControlPayload, "buildControlPayload");
var sendKeyboard = /* @__PURE__ */ __name((env, chatId, sessionId, selectedTags = [], mediaCount = 0) => {
  const payload = buildControlPayload(sessionId, selectedTags, mediaCount);
  return callTelegram(env, "sendMessage", { chat_id: chatId, ...payload });
}, "sendKeyboard");
async function updateKeyboard(env, chatId, messageId, sessionId, selectedTags = [], mediaCount = 0) {
  const payload = buildControlPayload(sessionId, selectedTags, mediaCount);
  try {
    return await editMessage(env, chatId, messageId, payload.text, payload.reply_markup);
  } catch (error) {
    if (error instanceof ApiError && error.status === 400 && /message is not modified/i.test(error.message)) {
      return null;
    }
    throw error;
  }
}
__name(updateKeyboard, "updateKeyboard");
async function getTelegramFile(env, fileId) {
  const file = await callTelegram(env, "getFile", { file_id: fileId });
  const response = await fetch(`https://api.telegram.org/file/bot${env.TELEGRAM_TOKEN}/${file.file_path}`);
  if (!response.ok) throw new ApiError("Telegram file", response.status, `download failed`, isRetryableStatus(response.status));
  return response;
}
__name(getTelegramFile, "getTelegramFile");
function splitTelegramText(text, maxLength = TELEGRAM_TEXT_LIMIT) {
  const source = String(text || "");
  if (source.length <= maxLength) return [source];
  const chunks = [];
  let remaining = source;
  while (remaining.length > maxLength) {
    const slice = remaining.slice(0, maxLength);
    let splitAt = slice.lastIndexOf("\n");
    if (splitAt < Math.floor(maxLength * 0.5)) {
      const spaceAt = slice.lastIndexOf(" ");
      if (spaceAt >= Math.floor(maxLength * 0.5)) splitAt = spaceAt;
      else splitAt = maxLength;
    }
    const chunk = remaining.slice(0, splitAt).trimEnd();
    chunks.push(chunk || remaining.slice(0, maxLength));
    remaining = remaining.slice(chunk ? splitAt : maxLength).trimStart();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}
__name(splitTelegramText, "splitTelegramText");
async function sendToChannel(env, channelId, content, fileIds = [], options = {}) {
  const text = String(content || "");
  if (!fileIds.length) {
    if (text.length <= TELEGRAM_TEXT_LIMIT) {
      return callTelegram(env, "sendMessage", { chat_id: channelId, text: text || " " });
    }
    let lastResult = null;
    for (const chunk of splitTelegramText(text, TELEGRAM_TEXT_LIMIT)) {
      lastResult = await callTelegram(env, "sendMessage", { chat_id: channelId, text: chunk });
    }
    return lastResult;
  }
  if (text.length <= TELEGRAM_CAPTION_LIMIT) {
    if (fileIds.length === 1) {
      return callTelegram(env, "sendPhoto", { chat_id: channelId, photo: fileIds[0], caption: text });
    }
    const media = fileIds.map((fileId, index) => ({
      type: "photo",
      media: fileId,
      ...index === 0 && text ? { caption: text } : {}
    }));
    return callTelegram(env, "sendMediaGroup", { chat_id: channelId, media });
  }
  let replyToMessageId = options.channelMediaMessageId || null;
  if (!replyToMessageId) {
    if (fileIds.length === 1) {
      const photoResult = await callTelegram(env, "sendPhoto", { chat_id: channelId, photo: fileIds[0] });
      replyToMessageId = photoResult?.message_id || null;
    } else {
      const media = fileIds.map((fileId) => ({ type: "photo", media: fileId }));
      const groupResult = await callTelegram(env, "sendMediaGroup", { chat_id: channelId, media });
      replyToMessageId = Array.isArray(groupResult) ? groupResult[0]?.message_id || null : groupResult?.message_id || null;
    }
    if (replyToMessageId && options.onMediaSent) {
      await options.onMediaSent(replyToMessageId);
    }
  }
  let lastTextResult = null;
  for (const chunk of splitTelegramText(text, TELEGRAM_TEXT_LIMIT)) {
    lastTextResult = await callTelegram(env, "sendMessage", {
      chat_id: channelId,
      text: chunk,
      ...replyToMessageId ? { reply_to_message_id: replyToMessageId } : {}
    });
    if (lastTextResult?.message_id) {
      replyToMessageId = lastTextResult.message_id;
    }
  }
  return lastTextResult;
}
__name(sendToChannel, "sendToChannel");

// src/lib/logger.js
function sanitize(value) {
  if (value instanceof Error) return { name: value.name, message: value.message };
  if (typeof value !== "string") return value;
  return value.replace(/bot\d+:[A-Za-z0-9_-]+/g, "bot[REDACTED]").replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]").slice(0, 1e3);
}
__name(sanitize, "sanitize");
function jsonLog(level, event, fields = {}) {
  const safe = Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, sanitize(value)]));
  console[level](JSON.stringify({ event, ...safe }));
}
__name(jsonLog, "jsonLog");

// src/repositories/store.js
async function saveMessage(env, message, sessionId, text, fileId, mediaToken = null) {
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const mediaUpdatedAt = mediaToken ? now : null;
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO sync_sessions
      (session_id, chat_id, source_message_id, content, created_at, expires_at, media_token, media_updated_at)
      VALUES (?, ?, ?, ?, ?, datetime(?, '+1 day'), ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        content = CASE WHEN excluded.content <> '' THEN excluded.content ELSE sync_sessions.content END,
        media_token = COALESCE(excluded.media_token, sync_sessions.media_token),
        media_updated_at = COALESCE(excluded.media_updated_at, sync_sessions.media_updated_at)`).bind(sessionId, String(message.chat.id), message.message_id, text, now, now, mediaToken, mediaUpdatedAt),
    ...fileId ? [env.DB.prepare(`INSERT OR IGNORE INTO sync_media (session_id, message_id, file_id, sort_order) VALUES (?, ?, ?, ?)`).bind(sessionId, message.message_id, fileId, message.message_id)] : []
  ]);
}
__name(saveMessage, "saveMessage");
async function getSession(env, sessionId) {
  const row = await env.DB.prepare(`SELECT s.*,
    (SELECT COUNT(*) FROM sync_media m WHERE m.session_id = s.session_id) AS media_count,
    EXISTS(SELECT 1 FROM sync_jobs j WHERE j.session_id = s.session_id) AS has_job
    FROM sync_sessions s WHERE s.session_id = ?`).bind(sessionId).first();
  if (!row) return null;
  return {
    ...row,
    selectedTags: parseSelectedTags(row.selected_tags),
    mediaCount: Number(row.media_count || 0),
    hasJob: Boolean(row.has_job)
  };
}
__name(getSession, "getSession");
async function claimControlMessage(env, sessionId) {
  const result = await env.DB.prepare(
    `UPDATE sync_sessions SET control_message_id = -1 WHERE session_id = ? AND control_message_id IS NULL`
  ).bind(sessionId).run();
  return Boolean(result?.meta?.changes > 0);
}
__name(claimControlMessage, "claimControlMessage");
async function setControlMessage(env, sessionId, messageId) {
  await env.DB.prepare(
    `UPDATE sync_sessions SET control_message_id = ? WHERE session_id = ?`
  ).bind(messageId, sessionId).run();
}
__name(setControlMessage, "setControlMessage");
async function toggleSessionTag(env, sessionId, tagIndex, callbackId = null) {
  const session = await getSession(env, sessionId);
  if (!session) return { status: "missing", selectedTags: [], mediaCount: 0 };
  if (callbackId) {
    const dedupe = await env.DB.prepare(
      `INSERT OR IGNORE INTO processed_callbacks (callback_id, session_id) VALUES (?, ?)`
    ).bind(String(callbackId), sessionId).run();
    if (!dedupe?.meta?.changes) {
      return {
        status: "duplicate",
        selectedTags: session.selectedTags,
        mediaCount: session.mediaCount
      };
    }
  }
  const nextTags = toggleTagIndex(session.selectedTags, tagIndex);
  const serialized = serializeSelectedTags(nextTags);
  await env.DB.prepare(
    `UPDATE sync_sessions SET selected_tags = ? WHERE session_id = ?`
  ).bind(serialized, sessionId).run();
  return {
    status: nextTags.includes(tagIndex) ? "added" : "removed",
    selectedTags: nextTags,
    mediaCount: session.mediaCount
  };
}
__name(toggleSessionTag, "toggleSessionTag");
async function createJob(env, sessionId, visibility, chatId, resultMessageId) {
  const jobId = crypto.randomUUID();
  const insertResult = await env.DB.prepare(`INSERT OR IGNORE INTO sync_jobs
    (job_id, session_id, visibility, status, memos_status, channel_status, selected_tags, result_chat_id, result_message_id, created_at, updated_at)
    SELECT ?, session_id, ?, 'queued', 'pending', 'pending', COALESCE(selected_tags, '[]'), ?, ?, datetime('now'), datetime('now')
    FROM sync_sessions WHERE session_id = ?`).bind(jobId, visibility, String(chatId), resultMessageId, sessionId).run();
  const job = await env.DB.prepare(`SELECT * FROM sync_jobs WHERE session_id = ? AND visibility = ?`).bind(sessionId, visibility).first();
  if (!job) return null;
  return {
    ...job,
    created: Boolean(insertResult?.meta?.changes > 0),
    selectedTags: parseSelectedTags(job.selected_tags)
  };
}
__name(createJob, "createJob");
async function loadJob(env, jobId) {
  const job = await env.DB.prepare(
    `SELECT j.*, s.content FROM sync_jobs j JOIN sync_sessions s ON s.session_id = j.session_id WHERE j.job_id = ?`
  ).bind(jobId).first();
  if (!job) return null;
  const media = await env.DB.prepare(
    `SELECT file_id FROM sync_media WHERE session_id = ? ORDER BY sort_order ASC, message_id ASC`
  ).bind(job.session_id).all();
  return {
    ...job,
    selectedTags: parseSelectedTags(job.selected_tags),
    fileIds: media.results.map((row) => row.file_id)
  };
}
__name(loadJob, "loadJob");
async function setChannelMediaMessageId(env, jobId, messageId) {
  if (!messageId) return;
  await env.DB.prepare(
    `UPDATE sync_jobs SET channel_media_message_id = ?, updated_at = datetime('now') WHERE job_id = ?`
  ).bind(messageId, jobId).run();
}
__name(setChannelMediaMessageId, "setChannelMediaMessageId");
async function updateTarget(env, jobId, target, status, error = null) {
  const allowed2 = target === "memos" ? "memos" : "channel";
  await env.DB.prepare(`UPDATE sync_jobs SET ${allowed2}_status = ?, ${allowed2}_error = ?, ${allowed2}_attempts = ${allowed2}_attempts + 1, updated_at = datetime('now') WHERE job_id = ?`).bind(status, error, jobId).run();
}
__name(updateTarget, "updateTarget");
async function finishJob(env, jobId, status) {
  await env.DB.prepare(`UPDATE sync_jobs SET status = ?, updated_at = datetime('now'), completed_at = CASE WHEN ? IN ('success','partial','failed') THEN datetime('now') ELSE completed_at END WHERE job_id = ?`).bind(status, status, jobId).run();
}
__name(finishJob, "finishJob");

// src/handlers/webhook.js
var DEFAULT_MEDIA_GROUP_SETTLE_MS = 1200;
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
__name(sleep, "sleep");
function getSettleDelayMs(env) {
  if (env.MEDIA_GROUP_SETTLE_MS === void 0 || env.MEDIA_GROUP_SETTLE_MS === null || env.MEDIA_GROUP_SETTLE_MS === "") {
    return DEFAULT_MEDIA_GROUP_SETTLE_MS;
  }
  const parsed = Number(env.MEDIA_GROUP_SETTLE_MS);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_MEDIA_GROUP_SETTLE_MS;
}
__name(getSettleDelayMs, "getSettleDelayMs");
function allowed(message, env) {
  if (!env.ALLOWED_USER_IDS) return true;
  const ids = env.ALLOWED_USER_IDS.split(",").map((value) => value.trim()).filter(Boolean);
  return ids.includes(String(message.from?.id));
}
__name(allowed, "allowed");
async function safeAnswerCallback(env, callbackQueryId, text) {
  if (!callbackQueryId) return;
  try {
    await answerCallback(env, callbackQueryId, text);
  } catch (error) {
    jsonLog("warn", "callback_answer_failed", { error });
  }
}
__name(safeAnswerCallback, "safeAnswerCallback");
async function ensureOrRefreshControlKeyboard(env, chatId, session) {
  if (session.control_message_id === null || session.control_message_id === void 0) {
    const claimed = await claimControlMessage(env, session.session_id);
    if (!claimed) return;
    try {
      const sent = await sendKeyboard(env, chatId, session.session_id, session.selectedTags, session.mediaCount);
      await setControlMessage(env, session.session_id, sent?.message_id ?? 0);
    } catch (error) {
      await setControlMessage(env, session.session_id, null);
      throw error;
    }
    return;
  }
  if (session.control_message_id > 0) {
    await updateKeyboard(env, chatId, session.control_message_id, session.session_id, session.selectedTags, session.mediaCount);
  }
}
__name(ensureOrRefreshControlKeyboard, "ensureOrRefreshControlKeyboard");
async function waitForMediaGroupSettle(env, sessionId) {
  const settleMs = getSettleDelayMs(env);
  let session = await getSession(env, sessionId);
  if (settleMs <= 0) return session;
  for (let attempt = 0; attempt < 5 && session?.media_updated_at; attempt++) {
    const updatedAt = Date.parse(session.media_updated_at);
    if (!Number.isFinite(updatedAt)) break;
    const remaining = settleMs - (Date.now() - updatedAt);
    if (remaining <= 0) break;
    await sleep(remaining);
    session = await getSession(env, sessionId);
  }
  return session;
}
__name(waitForMediaGroupSettle, "waitForMediaGroupSettle");
function parseCallbackData(raw) {
  const parts = String(raw || "").split("|");
  if (parts[0] === "t" && parts.length >= 3) {
    const tagIndex = Number(parts[1]);
    const sessionId = parts.slice(2).join("|");
    if (isValidTagIndex(tagIndex) && sessionId) {
      return { type: "tag", tagIndex, sessionId };
    }
  }
  if (parts[0] === "v" && (parts[1] === "PUB" || parts[1] === "PRV") && parts.length >= 3) {
    const sessionId = parts.slice(2).join("|");
    if (sessionId) {
      return { type: "vis", visibility: parts[1] === "PUB" ? "PUBLIC" : "PRIVATE", sessionId };
    }
  }
  if (parts[0] === "vis" && (parts[1] === "PUBLIC" || parts[1] === "PRIVATE") && parts.length >= 3) {
    const sessionId = parts.slice(2).join("|");
    if (sessionId) {
      return { type: "vis", visibility: parts[1], sessionId };
    }
  }
  return null;
}
__name(parseCallbackData, "parseCallbackData");
async function handleMessage(message, env) {
  if (!allowed(message, env)) {
    jsonLog("warn", "user_rejected", { userId: String(message.from?.id || "unknown") });
    return;
  }
  const text = message.caption || message.text || "";
  const photos = message.photo || [];
  const fileId = photos.length ? photos[photos.length - 1].file_id : null;
  if (!text && !fileId) return;
  const isMediaGroup = Boolean(message.media_group_id);
  const sessionId = message.media_group_id || `single_${message.message_id}`;
  const mediaToken = isMediaGroup ? crypto.randomUUID() : null;
  await saveMessage(env, message, sessionId, text, fileId, mediaToken);
  if (isMediaGroup) {
    const settleMs = getSettleDelayMs(env);
    if (settleMs > 0) await sleep(settleMs);
  }
  const session = await getSession(env, sessionId);
  if (!session || session.hasJob) return;
  if (isMediaGroup && session.media_token !== mediaToken) return;
  await ensureOrRefreshControlKeyboard(env, message.chat.id, session);
}
__name(handleMessage, "handleMessage");
async function handleCallback(query, env) {
  const parsed = parseCallbackData(query.data);
  if (!parsed) {
    await safeAnswerCallback(env, query.id, "\u65E0\u6548\u64CD\u4F5C");
    return;
  }
  if (!allowed(query, env)) {
    await safeAnswerCallback(env, query.id, "\u65E0\u6743\u9650\u64CD\u4F5C");
    return;
  }
  const chatId = query.message.chat.id;
  const messageId = query.message.message_id;
  if (parsed.type === "tag") {
    const result = await toggleSessionTag(env, parsed.sessionId, parsed.tagIndex, query.id);
    if (result.status === "missing") {
      await safeAnswerCallback(env, query.id, "\u4F1A\u8BDD\u4E0D\u5B58\u5728\u6216\u5DF2\u8FC7\u671F");
      return;
    }
    if (result.status === "duplicate") {
      await safeAnswerCallback(env, query.id, "\u64CD\u4F5C\u5DF2\u5904\u7406");
      return;
    }
    const tag = getTagByIndex(parsed.tagIndex);
    const notice = result.status === "added" ? `\u5DF2\u9009\u62E9 ${tag.hashtag}` : `\u5DF2\u53D6\u6D88 ${tag.hashtag}`;
    await safeAnswerCallback(env, query.id, notice);
    await updateKeyboard(env, chatId, messageId, parsed.sessionId, result.selectedTags, result.mediaCount);
    return;
  }
  await safeAnswerCallback(env, query.id, "\u4EFB\u52A1\u5DF2\u63A5\u6536");
  try {
    const session = await waitForMediaGroupSettle(env, parsed.sessionId);
    if (!session) {
      await editMessage(env, chatId, messageId, "\u274C \u65E0\u6CD5\u521B\u5EFA\u540C\u6B65\u4EFB\u52A1\n\u4F1A\u8BDD\u4E0D\u5B58\u5728\u6216\u5DF2\u8FC7\u671F");
      return;
    }
    const job = await createJob(env, parsed.sessionId, parsed.visibility, chatId, messageId);
    if (!job) {
      await editMessage(env, chatId, messageId, "\u274C \u65E0\u6CD5\u521B\u5EFA\u540C\u6B65\u4EFB\u52A1\n\u4F1A\u8BDD\u4E0D\u5B58\u5728\u6216\u5DF2\u8FC7\u671F");
      return;
    }
    if (job.created) {
      await env.SYNC_QUEUE.send({ jobId: job.job_id });
    }
    const tagsText = job.selectedTags.length ? formatSelectedTags(job.selectedTags) : "\u65E0";
    await editMessage(
      env,
      chatId,
      messageId,
      `\u23F3 \u5DF2\u8FDB\u5165\u540C\u6B65\u961F\u5217
\u6A21\u5F0F\uFF1A${parsed.visibility}
\u6807\u7B7E\uFF1A${tagsText}
\u4EFB\u52A1\uFF1A${job.job_id.slice(0, 8)}`
    );
  } catch (error) {
    jsonLog("error", "job_enqueue_failed", { error, sessionId: parsed.sessionId });
    await editMessage(env, chatId, messageId, `\u274C \u65E0\u6CD5\u521B\u5EFA\u540C\u6B65\u4EFB\u52A1
${error.message.slice(0, 180)}`);
  }
}
__name(handleCallback, "handleCallback");

// src/adapters/memos.js
async function memosRequest(env, path, options) {
  let response;
  try {
    response = await fetch(`${env.MEMOS_BASE_URL.replace(/\/$/, "")}${path}`, options);
  } catch (error) {
    throw new ApiError("Memos", 0, error.message, true);
  }
  if (!response.ok) {
    const body = (await response.text()).slice(0, 500);
    throw new ApiError("Memos", response.status, body || response.statusText, isRetryableStatus(response.status));
  }
  try {
    return await response.json();
  } catch {
    throw new ApiError("Memos", response.status, "\u54CD\u5E94\u4E0D\u662F\u6709\u6548 JSON", false);
  }
}
__name(memosRequest, "memosRequest");
function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 32768;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}
__name(arrayBufferToBase64, "arrayBufferToBase64");
async function uploadAttachment(env, fileId) {
  const imageResponse = await getTelegramFile(env, fileId);
  const responseType = imageResponse.headers.get("Content-Type") || "";
  const imageType = responseType.toLowerCase().startsWith("image/") ? responseType : "image/jpeg";
  const content = arrayBufferToBase64(await imageResponse.arrayBuffer());
  const attachment = await memosRequest(env, "/api/v1/attachments", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.MEMOS_TOKEN}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      filename: "tg_image.jpg",
      type: imageType,
      content
    })
  });
  if (!attachment?.name) throw new ApiError("Memos", 200, "\u9644\u4EF6\u54CD\u5E94\u7F3A\u5C11 name", false);
  return attachment;
}
__name(uploadAttachment, "uploadAttachment");
async function createMemo(env, content, visibility, fileIds) {
  const attachments = [];
  for (const fileId of fileIds) attachments.push(await uploadAttachment(env, fileId));
  return memosRequest(env, "/api/v1/memos", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.MEMOS_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      content: content.trim(),
      visibility,
      attachments
    })
  });
}
__name(createMemo, "createMemo");

// src/handlers/queue.js
async function processQueueBatch(batch, env) {
  for (const message of batch.messages) {
    try {
      const retry = await processJob(env, message.body.jobId);
      if (retry && message.attempts < 3) message.retry({ delaySeconds: message.attempts === 1 ? 30 : 120 });
      else message.ack();
    } catch (error) {
      jsonLog("error", "queue_job_crashed", { error, jobId: message.body?.jobId });
      if (message.attempts < 3) message.retry({ delaySeconds: 60 });
      else message.ack();
    }
  }
}
__name(processQueueBatch, "processQueueBatch");
async function processJob(env, jobId) {
  let job = await loadJob(env, jobId);
  if (!job || ["success", "partial", "failed"].includes(job.status)) return false;
  await finishJob(env, jobId, "processing");
  const finalContent = composeContent(job.content, job.selectedTags);
  let retry = false;
  if (job.memos_status !== "success") {
    try {
      await createMemo(env, finalContent, job.visibility, job.fileIds);
      await updateTarget(env, jobId, "memos", "success");
    } catch (error) {
      retry ||= Boolean(error.retryable);
      await updateTarget(env, jobId, "memos", error.retryable ? "retrying" : "failed", formatPublicError(error));
      jsonLog("error", "sync_target_failed", { jobId, target: "memos", status: error.status, error });
    }
  }
  if (job.channel_status !== "success") {
    const channelId = job.visibility === "PUBLIC" ? env.CHANNEL_ID_PUBLIC : env.CHANNEL_ID_PRIVATE;
    try {
      await sendToChannel(env, channelId, finalContent, job.fileIds, {
        channelMediaMessageId: job.channel_media_message_id,
        onMediaSent: /* @__PURE__ */ __name((messageId) => setChannelMediaMessageId(env, jobId, messageId), "onMediaSent")
      });
      await updateTarget(env, jobId, "channel", "success");
    } catch (error) {
      retry ||= Boolean(error.retryable);
      await updateTarget(env, jobId, "channel", error.retryable ? "retrying" : "failed", formatPublicError(error));
      jsonLog("error", "sync_target_failed", { jobId, target: "channel", status: error.status, error });
    }
  }
  job = await loadJob(env, jobId);
  const done = [job.memos_status, job.channel_status].every((status2) => ["success", "failed"].includes(status2));
  const status = !done ? "retrying" : job.memos_status === "success" && job.channel_status === "success" ? "success" : job.memos_status === "failed" && job.channel_status === "failed" ? "failed" : "partial";
  await finishJob(env, jobId, status);
  await updateResult(env, job);
  return retry && !done;
}
__name(processJob, "processJob");
async function updateResult(env, job) {
  const icon = job.memos_status === "success" && job.channel_status === "success" ? "\u2705" : "\u26A0\uFE0F";
  const line = /* @__PURE__ */ __name((label, status, error) => `${label}\uFF1A${status === "success" ? "\u6210\u529F" : status === "retrying" ? "\u7B49\u5F85\u91CD\u8BD5" : `\u5931\u8D25\uFF08${error || "\u672A\u77E5\u9519\u8BEF"}\uFF09`}`, "line");
  const tagsText = job.selectedTags.length ? formatSelectedTags(job.selectedTags) : "\u65E0";
  const text = `${icon} \u540C\u6B65\u7ED3\u679C

${line("Memos", job.memos_status, job.memos_error)}
${line("TG\u9891\u9053", job.channel_status, job.channel_error)}
\u6807\u7B7E\uFF1A${tagsText}
\u4EFB\u52A1\uFF1A${job.job_id.slice(0, 8)}`;
  try {
    await editMessage(env, job.result_chat_id, job.result_message_id, text);
  } catch (error) {
    jsonLog("warn", "result_message_failed", { jobId: job.job_id, error });
  }
}
__name(updateResult, "updateResult");

// src/index.js
var index_default = {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === `/health/${env.ADMIN_HEALTH_SECRET || "disabled"}`) {
      return health(env);
    }
    if (request.method !== "POST" || url.pathname !== `/${env.SECRET_PATH}`) {
      return new Response("Unauthorized or Invalid Request", { status: 403 });
    }
    if (env.TELEGRAM_WEBHOOK_SECRET && request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.TELEGRAM_WEBHOOK_SECRET) {
      return new Response("Unauthorized", { status: 401 });
    }
    try {
      const update = await request.json();
      if (update.callback_query) {
        ctx.waitUntil(handleCallback(update.callback_query, env));
      } else if (update.message) {
        ctx.waitUntil(handleMessage(update.message, env));
      }
      return new Response("OK");
    } catch (error) {
      jsonLog("error", "webhook_failed", { error });
      return new Response("Error", { status: 500 });
    }
  },
  async queue(batch, env) {
    await processQueueBatch(batch, env);
  }
};
async function health(env) {
  if (!env.ADMIN_HEALTH_SECRET) return new Response("Not Found", { status: 404 });
  const required = ["TELEGRAM_TOKEN", "MEMOS_TOKEN", "MEMOS_BASE_URL", "CHANNEL_ID_PUBLIC", "CHANNEL_ID_PRIVATE", "SECRET_PATH"];
  const missing = required.filter((key) => !env[key]);
  let database = "ok";
  try {
    await env.DB.prepare("SELECT 1").first();
  } catch {
    database = "error";
  }
  return Response.json({
    ok: missing.length === 0 && database === "ok" && Boolean(env.SYNC_QUEUE),
    version: env.DEPLOY_VERSION || "development",
    database,
    queue: env.SYNC_QUEUE ? "ok" : "missing",
    missing
  });
}
__name(health, "health");
export {
  index_default as default
};
//# sourceMappingURL=index.js.map
