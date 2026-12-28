<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import {
  renderSafeTelegramHtml,
  stripTelegramHtmlToPlainText,
} from "../../shared/telegramHtml";
import { apiRequest } from "../api/client";
import { formatLocalDateTime } from "../utils/format";
import ContactsView from "./ContactsView.vue";

interface ConversationItem {
  id: string;
  botId: string | null;
  channelType:
    | "telegram_private"
    | "telegram_topic"
    | "telegram_group"
    | "telegram_channel"
    | "system"
    | "gateway";
  externalChatId: string | null;
  externalTopicId: string | null;
  peerUserId: string | null;
  peerUsername: string | null;
  title: string;
  subtitle: string;
  lastMessagePreview: string;
  lastMessageAt: string | null;
  lastInboundAt: string | null;
  lastRepliedAt: string | null;
  retentionDays: number | null;
  isUnreplied: boolean;
  isBlocked: boolean;
}

interface MessageItem {
  id: string;
  conversationId: string;
  direction: "inbound" | "outbound";
  sourceChannel: "telegram" | "web" | "gateway" | "system";
  senderType: "visitor" | "admin" | "service" | "system" | "bot";
  senderName: string;
  bodyText: string;
  mediaMeta: Array<{ kind: string; filename?: string | null }>;
  telegramMessageId: string | null;
  deliveryJobId: string | null;
  delivery: {
    jobId: string;
    status: string;
    lastError: string | null;
    targets: Array<{
      targetKey: string;
      targetType: string;
      status: string;
      lastError: string | null;
    }>;
  } | null;
  isPinnedRetention: boolean;
  createdAt: string;
}

const emit = defineEmits<{
  notify: [kind: "ok" | "warn" | "err", message: string];
}>();

const filter = ref<"all" | "unreplied" | "private" | "group" | "gateway">("all");
const searchQuery = ref("");
const conversations = ref<ConversationItem[]>([]);
const selectedId = ref<string | null>(null);
const messages = ref<MessageItem[]>([]);
const loadingList = ref(false);
const loadingMessages = ref(false);
const sending = ref(false);
const replyText = ref("");
const showContactSettings = ref(false);
const messageListEl = ref<HTMLElement | null>(null);

const selectedConversation = computed(
  () => conversations.value.find((c) => c.id === selectedId.value) ?? null,
);

const canReply = computed(() => {
  const conv = selectedConversation.value;
  if (!conv) return false;
  if (!conv.externalChatId) return false;
  if (conv.isBlocked) return false;
  return true;
});

function channelGlyph(type: ConversationItem["channelType"]): string {
  switch (type) {
    case "telegram_private":
      return "私";
    case "telegram_topic":
    case "telegram_group":
    case "telegram_channel":
      return "群";
    case "gateway":
      return "应";
    default:
      return "系";
  }
}

function sourceLabel(src: MessageItem["sourceChannel"]): string {
  switch (src) {
    case "web":
      return "Web 回复";
    case "gateway":
      return "网关发送";
    case "system":
      return "系统消息";
    default:
      return "Telegram";
  }
}

function deliveryStatusLabel(status: string): string {
  switch (status) {
    case "sent":
      return "已投递";
    case "pending":
    case "leased":
      return "投递中";
    case "retry":
      return "重试中";
    case "partial":
      return "部分失败";
    case "unknown":
      return "结果未知";
    case "dead":
    case "failed":
      return "投递失败";
    case "cancelled":
      return "已取消";
    default:
      return status;
  }
}

function scrollToBottom(): void {
  void nextTick(() => {
    if (messageListEl.value) {
      messageListEl.value.scrollTop = messageListEl.value.scrollHeight;
    }
  });
}

const AUTO_REFRESH_MS = 5000;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let polling = false;

function isNearBottom(): boolean {
  const el = messageListEl.value;
  if (!el) return true;
  return el.scrollHeight - el.scrollTop - el.clientHeight < 80;
}

async function loadConversations(
  preserveSelection = true,
  silent = false,
): Promise<void> {
  if (!silent) loadingList.value = true;
  try {
    const params = new URLSearchParams();
    params.set("filter", filter.value);
    if (searchQuery.value.trim()) {
      params.set("q", searchQuery.value.trim());
    }
    const res = await apiRequest<{ conversations: ConversationItem[] }>(
      `/api/v1/conversations?${params.toString()}`,
    );
    conversations.value = res.conversations;
    if (
      preserveSelection &&
      selectedId.value &&
      res.conversations.some((c) => c.id === selectedId.value)
    ) {
      return;
    }
    selectedId.value = res.conversations[0]?.id ?? null;
  } catch (err) {
    if (!silent) {
      emit("notify", "err", err instanceof Error ? err.message : "加载会话列表失败");
    }
  } finally {
    if (!silent) loadingList.value = false;
  }
}

async function loadMessages(convId: string, silent = false): Promise<void> {
  if (!silent) loadingMessages.value = true;
  const wasNearBottom = silent ? isNearBottom() : true;
  const prevLastId = messages.value[messages.value.length - 1]?.id ?? null;
  try {
    const res = await apiRequest<{
      conversation: ConversationItem;
      messages: MessageItem[];
    }>(`/api/v1/conversations/${encodeURIComponent(convId)}/messages`);
    // Guard against race if user switched conversation while request was in flight
    if (selectedId.value !== convId) return;
    messages.value = res.messages;
    const nextLastId = res.messages[res.messages.length - 1]?.id ?? null;
    if (!silent || (nextLastId !== prevLastId && wasNearBottom)) {
      scrollToBottom();
    }
  } catch (err) {
    if (!silent) {
      emit("notify", "err", err instanceof Error ? err.message : "加载消息历史失败");
    }
  } finally {
    if (!silent) loadingMessages.value = false;
  }
}

async function silentRefreshTick(): Promise<void> {
  if (polling || sending.value) return;
  if (typeof document !== "undefined" && document.visibilityState !== "visible") {
    return;
  }
  polling = true;
  try {
    await loadConversations(true, true);
    if (selectedId.value) {
      await loadMessages(selectedId.value, true);
    }
  } finally {
    polling = false;
  }
}

function onVisibilityChange(): void {
  if (document.visibilityState === "visible") {
    void silentRefreshTick();
  }
}

async function sendReply(): Promise<void> {
  if (!selectedId.value || !canReply.value) return;
  const text = replyText.value.trim();
  if (!text) return;

  sending.value = true;
  try {
    await apiRequest(`/api/v1/conversations/${encodeURIComponent(selectedId.value)}/reply`, {
      method: "POST",
      body: { text },
    });
    replyText.value = "";
    await Promise.all([loadMessages(selectedId.value), loadConversations(true)]);
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "发送回复失败");
  } finally {
    sending.value = false;
  }
}

async function updateConversationRetention(event: Event): Promise<void> {
  const conv = selectedConversation.value;
  if (!conv) return;
  const raw = (event.target as HTMLSelectElement).value;
  const nextDays = raw === "" ? null : Number(raw);
  try {
    await apiRequest(`/api/v1/conversations/${encodeURIComponent(conv.id)}/retention`, {
      method: "PATCH",
      body: { retentionDays: nextDays },
    });
    conv.retentionDays = nextDays;
    emit(
      "notify",
      "ok",
      nextDays === null ? "已设为永久保留该会话消息。" : `已设为自动清除 ${nextDays} 天前的消息。`,
    );
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "更新会话保留周期失败");
  }
}

async function toggleRetention(msg: MessageItem): Promise<void> {
  try {
    const nextPinned = !msg.isPinnedRetention;
    await apiRequest(`/api/v1/messages/${encodeURIComponent(msg.id)}/retention`, {
      method: "PATCH",
      body: { pinned: nextPinned },
    });
    msg.isPinnedRetention = nextPinned;
    emit("notify", "ok", nextPinned ? "已标记为长期保留。" : "已恢复默认保留策略。");
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "更新保留状态失败");
  }
}

function onReplyKeydown(e: KeyboardEvent): void {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    void sendReply();
  }
}

watch(selectedId, (id) => {
  if (id) {
    void loadMessages(id);
  } else {
    messages.value = [];
  }
});

watch(filter, () => {
  void loadConversations(true);
});

function onWindowKeydown(e: KeyboardEvent): void {
  if (e.key === "Escape" && showContactSettings.value) {
    showContactSettings.value = false;
  }
}

onMounted(() => {
  void loadConversations(false);
  pollTimer = setInterval(() => {
    void silentRefreshTick();
  }, AUTO_REFRESH_MS);
  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("keydown", onWindowKeydown);
});

onBeforeUnmount(() => {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  document.removeEventListener("visibilitychange", onVisibilityChange);
  window.removeEventListener("keydown", onWindowKeydown);
});
</script>

<template>
  <div class="stack msg-page-wrap">
    <header class="card-header">
      <div>
        <h2 class="title">消息中心</h2>
        <p class="subtitle">统一查看各渠道消息、搜索历史并直接回复 Telegram 会话（与 Telegram 对话同步）</p>
      </div>
      <div class="btn-row">
        <button
          class="button button-ghost button-sm"
          type="button"
          @click="showContactSettings = true"
        >
          访客私信设置
        </button>
        <button
          class="button button-ghost button-sm"
          type="button"
          :disabled="loadingList"
          @click="loadConversations(true)"
        >
          刷新
        </button>
      </div>
    </header>

    <div
      v-if="showContactSettings"
      class="modal-backdrop"
      @click.self="showContactSettings = false"
    >
      <div class="modal-dialog modal-dialog-wide stack" role="dialog" aria-modal="true" aria-label="访客私信设置">
        <div class="card-header">
          <h3 class="section-title">访客私信设置</h3>
          <button
            class="button button-ghost button-sm"
            type="button"
            @click="showContactSettings = false"
          >
            关闭
          </button>
        </div>
        <ContactsView @notify="(k, m) => emit('notify', k, m)" />
      </div>
    </div>

    <section class="msg-center-shell card">
      <aside class="msg-sidebar">
        <div class="msg-search-box">
          <input
            v-model="searchQuery"
            type="search"
            placeholder="搜索会话或消息内容..."
            @keyup.enter="loadConversations(true)"
          />
          <button
            class="button button-ghost button-sm"
            type="button"
            @click="loadConversations(true)"
          >
            搜索
          </button>
        </div>

        <div class="msg-filter-row">
          <button
            v-for="item in [
              { key: 'all', label: '全部' },
              { key: 'unreplied', label: '待回复' },
              { key: 'private', label: '私信' },
              { key: 'group', label: '群组/话题' },
              { key: 'gateway', label: '应用' },
            ] as const"
            :key="item.key"
            type="button"
            class="tab-pill"
            :class="{ active: filter === item.key }"
            @click="filter = item.key"
          >
            {{ item.label }}
          </button>
        </div>

        <div class="msg-conv-list">
          <div v-if="loadingList && conversations.length === 0" class="notice" style="padding: 1rem">
            正在加载会话...
          </div>
          <div v-else-if="conversations.length === 0" class="notice" style="padding: 1rem">
            暂无符合条件的会话。收到 Telegram 消息或应用推送后将自动显示在这里。
          </div>
          <button
            v-for="conv in conversations"
            :key="conv.id"
            type="button"
            class="msg-conv-item"
            :class="{ active: conv.id === selectedId }"
            @click="selectedId = conv.id"
          >
            <span class="msg-avatar" :class="`type-${conv.channelType}`">
              {{ channelGlyph(conv.channelType) }}
            </span>
            <div class="msg-conv-body">
              <div class="msg-conv-top">
                <strong class="msg-conv-title">{{ conv.title || "未命名会话" }}</strong>
                <span v-if="conv.isUnreplied" class="badge badge-warn">待回复</span>
                <span v-else-if="conv.isBlocked" class="badge badge-err">已拉黑</span>
              </div>
              <div class="msg-conv-preview">
                {{ stripTelegramHtmlToPlainText(conv.lastMessagePreview) || conv.subtitle || "暂无消息摘要" }}
              </div>
            </div>
          </button>
        </div>
      </aside>

      <div class="msg-thread-pane">
        <template v-if="selectedConversation">
          <header class="msg-thread-header">
            <div>
              <strong>{{ selectedConversation.title || "未命名会话" }}</strong>
              <div class="notice" style="font-size: 0.78rem">
                {{ selectedConversation.subtitle || selectedConversation.channelType }}
              </div>
            </div>
            <div class="btn-row">
              <label class="msg-retention-control">
                <span class="notice" style="font-size: 0.78rem">自动清除</span>
                <select
                  class="msg-retention-select"
                  :value="selectedConversation.retentionDays ?? ''"
                  @change="updateConversationRetention"
                >
                  <option value="">永久保留</option>
                  <option value="7">7 天</option>
                  <option value="30">30 天</option>
                  <option value="90">90 天</option>
                  <option value="180">180 天</option>
                  <option value="365">365 天</option>
                </select>
              </label>
              <button
                class="button button-ghost button-sm"
                type="button"
                :disabled="loadingMessages"
                @click="loadMessages(selectedConversation.id)"
              >
                刷新消息
              </button>
            </div>
          </header>

          <div ref="messageListEl" class="msg-timeline">
            <div v-if="loadingMessages && messages.length === 0" class="notice">
              正在加载消息历史...
            </div>
            <div v-else-if="messages.length === 0" class="notice">
              该会话暂无消息记录。
            </div>
            <div
              v-for="msg in messages"
              :key="msg.id"
              class="msg-row"
              :class="msg.direction === 'outbound' ? 'is-out' : 'is-in'"
            >
              <div class="msg-bubble-wrap">
                <div class="msg-meta-top">
                  <span>{{ msg.senderName || (msg.direction === "outbound" ? "管理员" : "对方") }}</span>
                  <span>· {{ formatLocalDateTime(msg.createdAt) }}</span>
                </div>
                <div class="msg-bubble">
                  <!-- eslint-disable-next-line vue/no-v-html -->
                  <div v-if="msg.bodyText" class="msg-text" v-html="renderSafeTelegramHtml(msg.bodyText)"></div>
                  <div v-if="msg.mediaMeta.length > 0" class="msg-media-tags">
                    <span
                      v-for="(m, idx) in msg.mediaMeta"
                      :key="idx"
                      class="badge"
                    >
                      [{{ m.kind }}] {{ m.filename || "" }}
                    </span>
                  </div>
                </div>
                <div class="msg-meta-bottom">
                  <span>
                    {{ sourceLabel(msg.sourceChannel) }}
                    <template v-if="msg.delivery">
                      · {{ deliveryStatusLabel(msg.delivery.status) }}
                    </template>
                    <template v-else-if="msg.direction === 'outbound' && msg.telegramMessageId">
                      · 已投递
                    </template>
                  </span>
                  <button
                    type="button"
                    class="link-btn"
                    @click="toggleRetention(msg)"
                  >
                    {{ msg.isPinnedRetention ? "★ 长期保留" : "☆ 标为长期保留" }}
                  </button>
                </div>
              </div>
            </div>
          </div>

          <footer class="msg-composer">
            <textarea
              v-model="replyText"
              rows="2"
              :disabled="!canReply || sending"
              :placeholder="
                selectedConversation.isBlocked
                  ? '该访客已拉黑，请先在访客私信设置中解除拉黑'
                  : selectedConversation.externalChatId
                    ? '输入消息，按 Enter 发送（Shift+Enter 换行）...'
                    : '该会话仅用于查看通知，无 Telegram 回复目标'
              "
              @keydown="onReplyKeydown"
            ></textarea>
            <button
              class="button"
              type="button"
              :disabled="!canReply || sending || !replyText.trim()"
              @click="sendReply"
            >
              {{ sending ? "发送中..." : "发送" }}
            </button>
          </footer>
        </template>

        <div v-else class="msg-empty-pane">
          <p class="notice">请在左侧选择一个会话查看消息历史或发送回复。</p>
        </div>
      </div>
    </section>
  </div>
</template>
