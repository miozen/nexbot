<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { apiRequest } from "../api/client";

interface RouteItem {
  id: string;
  routeKey: string;
  serviceKey: string;
  direction: "inbound" | "outbound" | "bidirectional";
  targetChatId: string | null;
  targetTopicId: string | null;
  commandPatterns: string[];
  accessPolicy: "admin_only" | "bound_group" | "allowlist" | "public_contact";
  allowlistTgIds: string[];
  priority: number;
  isEnabled: boolean;
}

interface ServiceOption {
  serviceKey: string;
  displayName: string;
}

interface ChatOption {
  id: string;
  chat_id: string;
  topic_id: string | null;
  chat_type: string;
  title: string;
  topic_title: string;
  source?: "business" | "visitor_contact";
}

const emit = defineEmits<{
  notify: [kind: "ok" | "warn" | "err", message: string];
}>();

const routes = ref<RouteItem[]>([]);
const serviceOptions = ref<ServiceOption[]>([]);
const chatOptions = ref<ChatOption[]>([]);
const showModal = ref(false);
const editingRoute = ref<RouteItem | null>(null);

const selectedChatOptionId = ref("");
const routeKey = ref("");
const serviceKey = ref("nexbridge_builtin");
const direction = ref<"inbound" | "outbound" | "bidirectional">("bidirectional");
const targetChatId = ref("");
const targetTopicId = ref("");
const commandsText = ref("");
const accessPolicy = ref<"admin_only" | "bound_group" | "allowlist" | "public_contact">("admin_only");
const allowlistText = ref("");
const priority = ref(100);
const busy = ref(false);

const businessChatOptions = computed(() =>
  chatOptions.value.filter((c) => c.source !== "visitor_contact"),
);

function chatTypeLabel(chatType: string): string {
  if (chatType === "private_topic") return "私聊话题";
  if (chatType === "supergroup") return "超级群";
  if (chatType === "group") return "普通群";
  if (chatType === "channel") return "频道";
  if (chatType === "private") return "私聊";
  return chatType;
}

function directionLabel(d: RouteItem["direction"]): string {
  if (d === "bidirectional") return "双向收发";
  if (d === "outbound") return "应用发通知";
  return "接收消息给应用";
}

function policyLabel(p: RouteItem["accessPolicy"]): string {
  if (p === "admin_only") return "仅管理员";
  if (p === "bound_group") return "已绑定群组";
  if (p === "allowlist") return "指定白名单";
  return "公开访客";
}

function resolveServiceName(key: string): string {
  return serviceOptions.value.find((s) => s.serviceKey === key)?.displayName ?? key;
}

function resolveLocationName(chatId: string | null, topicId: string | null): string {
  if (!chatId) return "";
  const exact = chatOptions.value.find(
    (c) => c.chat_id === chatId && (c.topic_id ?? null) === (topicId ?? null),
  );
  if (exact) {
    return exact.topic_title || exact.title || chatId;
  }
  const byChat = chatOptions.value.find((c) => c.chat_id === chatId);
  if (byChat?.title) {
    return topicId ? `${byChat.title} / #${topicId}` : byChat.title;
  }
  return "";
}

function applyPreset(
  preset: "nb_inbox" | "nb_pub" | "nb_prv" | "nexsub_dm",
): void {
  if (preset === "nb_inbox") {
    routeKey.value = "nexbridge.inbox";
    serviceKey.value = "nexbridge_builtin";
    direction.value = "inbound";
    accessPolicy.value = "admin_only";
    commandsText.value = "";
  } else if (preset === "nb_pub") {
    routeKey.value = "nexbridge.channel.public";
    serviceKey.value = "nexbridge_builtin";
    direction.value = "outbound";
    accessPolicy.value = "admin_only";
    commandsText.value = "";
  } else if (preset === "nb_prv") {
    routeKey.value = "nexbridge.channel.private";
    serviceKey.value = "nexbridge_builtin";
    direction.value = "outbound";
    accessPolicy.value = "admin_only";
    commandsText.value = "";
  } else if (preset === "nexsub_dm") {
    routeKey.value = "nexsub.admin.dm";
    serviceKey.value = "nexsub";
    direction.value = "outbound";
    accessPolicy.value = "admin_only";
    commandsText.value = "";
  }
}

function onPickChatOption(): void {
  const hit = businessChatOptions.value.find((c) => c.id === selectedChatOptionId.value);
  if (!hit) return;
  targetChatId.value = hit.chat_id;
  targetTopicId.value = hit.topic_id ?? "";
}

function openCreateModal(): void {
  editingRoute.value = null;
  selectedChatOptionId.value = "";
  routeKey.value = "";
  serviceKey.value = serviceOptions.value[0]?.serviceKey ?? "nexbridge_builtin";
  direction.value = "bidirectional";
  targetChatId.value = "";
  targetTopicId.value = "";
  commandsText.value = "";
  accessPolicy.value = "admin_only";
  allowlistText.value = "";
  priority.value = 100;
  showModal.value = true;
}

function openEditModal(r: RouteItem): void {
  editingRoute.value = r;
  routeKey.value = r.routeKey;
  serviceKey.value = r.serviceKey;
  direction.value = r.direction;
  targetChatId.value = r.targetChatId ?? "";
  targetTopicId.value = r.targetTopicId ?? "";
  commandsText.value = r.commandPatterns.join(", ");
  accessPolicy.value = r.accessPolicy;
  allowlistText.value = r.allowlistTgIds.join(", ");
  priority.value = r.priority;

  const matchedChat = businessChatOptions.value.find(
    (c) => c.chat_id === r.targetChatId && (c.topic_id ?? null) === (r.targetTopicId ?? null),
  );
  selectedChatOptionId.value = matchedChat?.id ?? "";
  showModal.value = true;
}

async function load(): Promise<void> {
  try {
    const [rRes, sRes, cRes] = await Promise.all([
      apiRequest<{ routes: RouteItem[] }>("/api/v1/routes"),
      apiRequest<{ services: ServiceOption[] }>("/api/v1/services"),
      apiRequest<{ chats: ChatOption[] }>("/api/v1/chats"),
    ]);
    routes.value = rRes.routes;
    serviceOptions.value = sRes.services;
    chatOptions.value = cRes.chats;
    if (sRes.services.length > 0 && !serviceKey.value) {
      serviceKey.value = sRes.services[0]?.serviceKey ?? "";
    }
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "加载消息去向失败");
  }
}

async function submitRoute(): Promise<void> {
  busy.value = true;
  const commands = commandsText.value
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  const allowlist = allowlistText.value
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

  try {
    if (editingRoute.value) {
      await apiRequest(`/api/v1/routes/${editingRoute.value.id}`, {
        method: "PATCH",
        body: {
          direction: direction.value,
          targetChatId: targetChatId.value || null,
          targetTopicId: targetTopicId.value || null,
          commandPatterns: commands,
          accessPolicy: accessPolicy.value,
          allowlistTgIds: allowlist,
          priority: Number(priority.value) || 100,
        },
      });
      showModal.value = false;
      editingRoute.value = null;
      emit("notify", "ok", "已更新消息去向。");
      await load();
      return;
    }

    await apiRequest("/api/v1/routes", {
      method: "POST",
      body: {
        routeKey: routeKey.value,
        serviceKey: serviceKey.value,
        direction: direction.value,
        targetChatId: targetChatId.value || null,
        targetTopicId: targetTopicId.value || null,
        commandPatterns: commands,
        accessPolicy: accessPolicy.value,
        allowlistTgIds: allowlist,
        priority: Number(priority.value) || 100,
      },
    });
    showModal.value = false;
    emit("notify", "ok", "已创建消息去向。");
    await load();
  } catch (err) {
    emit(
      "notify",
      "err",
      err instanceof Error
        ? err.message
        : editingRoute.value
          ? "更新消息去向失败"
          : "创建消息去向失败",
    );
  } finally {
    busy.value = false;
  }
}

async function toggleRoute(r: RouteItem): Promise<void> {
  try {
    await apiRequest(`/api/v1/routes/${r.id}`, {
      method: "PATCH",
      body: { isEnabled: !r.isEnabled },
    });
    await load();
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "更新失败");
  }
}

async function removeRoute(id: string): Promise<void> {
  try {
    await apiRequest(`/api/v1/routes/${id}`, { method: "DELETE" });
    emit("notify", "ok", "已删除消息去向。");
    await load();
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "删除失败");
  }
}

onMounted(() => {
  void load();
});
</script>

<template>
  <div class="stack">
    <header class="card-header">
      <div>
        <h2 class="title">消息去向</h2>
        <p class="subtitle">把「收发位置」与「应用」连起来：决定哪里的消息交给哪个应用，以及应用通知发往哪里</p>
      </div>
      <button class="button" type="button" @click="openCreateModal">+ 新建消息去向</button>
    </header>

    <section class="card stack">
      <p v-if="routes.length === 0" class="notice">
        暂无消息去向规则。点击右上角「新建消息去向」，可使用常用场景一键预设快速完成配置。
      </p>
      <div v-else class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>优先级</th>
              <th>归属应用与标识</th>
              <th>方向与收发位置</th>
              <th>触发命令</th>
              <th>谁可使用</th>
              <th>状态</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in routes" :key="r.id">
              <td>{{ r.priority }}</td>
              <td>
                <strong>{{ resolveServiceName(r.serviceKey) }}</strong><br />
                <code>{{ r.routeKey }}</code>
              </td>
              <td>
                <span class="badge badge-muted">{{ directionLabel(r.direction) }}</span>
                <span
                  v-if="(r.direction === 'outbound' || r.direction === 'bidirectional') && !r.targetChatId"
                  class="badge badge-warn"
                  style="margin-left: 0.35rem"
                >
                  待重新绑定位置
                </span>
                <div v-if="resolveLocationName(r.targetChatId, r.targetTopicId)" style="margin-top: 0.2rem">
                  <strong>{{ resolveLocationName(r.targetChatId, r.targetTopicId) }}</strong>
                </div>
                <div class="notice">
                  <code>{{ r.targetChatId ?? "未绑定位置" }}</code>
                  <span v-if="r.targetTopicId"> / <code>#{{ r.targetTopicId }}</code></span>
                </div>
              </td>
              <td><code>{{ r.commandPatterns.map((c) => `/${c}`).join(", ") || "全部消息" }}</code></td>
              <td><span class="badge badge-warn">{{ policyLabel(r.accessPolicy) }}</span></td>
              <td>
                <span class="badge" :class="r.isEnabled ? 'badge-ok' : 'badge-err'">
                  {{ r.isEnabled ? "启用" : "停用" }}
                </span>
              </td>
              <td>
                <div class="actions-row">
                  <button class="button button-ghost button-sm" type="button" @click="openEditModal(r)">
                    编辑
                  </button>
                  <button class="button button-ghost button-sm" type="button" @click="toggleRoute(r)">
                    {{ r.isEnabled ? "停用" : "启用" }}
                  </button>
                  <button class="button button-danger button-sm" type="button" @click="removeRoute(r.id)">
                    删除
                  </button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <div v-if="showModal" class="modal-backdrop" @click.self="showModal = false">
      <div class="modal-dialog stack">
        <h3 class="section-title">{{ editingRoute ? "编辑消息去向" : "新建消息去向" }}</h3>

        <div v-if="!editingRoute" class="card-subtle stack" style="gap: 0.4rem">
          <strong style="font-size: 0.82rem">常用场景一键预设（点击自动填入推荐参数）：</strong>
          <div class="actions-row">
            <button class="button button-ghost button-sm" type="button" @click="applyPreset('nb_inbox')">
              NexBridge 暂存入口
            </button>
            <button class="button button-ghost button-sm" type="button" @click="applyPreset('nb_pub')">
              NexBridge 公开频道
            </button>
            <button class="button button-ghost button-sm" type="button" @click="applyPreset('nb_prv')">
              NexBridge 私有频道
            </button>
            <button class="button button-ghost button-sm" type="button" @click="applyPreset('nexsub_dm')">
              NexSub 管理员通知
            </button>
          </div>
        </div>

        <form class="stack" @submit.prevent="submitRoute">
          <div class="form-grid">
            <label class="field">
              <span>去向标识（供应用调用）</span>
              <input
                v-model="routeKey"
                required
                :disabled="Boolean(editingRoute)"
                placeholder="例如 nexbridge.inbox"
              />
            </label>
            <label class="field">
              <span>归属应用</span>
              <select v-model="serviceKey" required :disabled="Boolean(editingRoute)">
                <option v-for="s in serviceOptions" :key="s.serviceKey" :value="s.serviceKey">
                  {{ s.displayName }} ({{ s.serviceKey }})
                </option>
              </select>
            </label>
          </div>

          <label v-if="businessChatOptions.length > 0" class="field">
            <span>从「收发位置」直接选择（已自动过滤访客私信话题）</span>
            <select v-model="selectedChatOptionId" @change="onPickChatOption">
              <option value="">-- 选择已登记或自动发现的业务位置 --</option>
              <option v-for="c in businessChatOptions" :key="c.id" :value="c.id">
                [{{ chatTypeLabel(c.chat_type) }}] {{ c.topic_title || c.title || c.chat_id }} ({{ c.chat_id }}{{ c.topic_id ? ` / #${c.topic_id}` : "" }})
              </option>
            </select>
          </label>

          <div class="form-grid">
            <label class="field">
              <span>目标会话编号（Chat ID）</span>
              <input v-model="targetChatId" placeholder="例如 -100123456 或管理员私聊编号" />
            </label>
            <label class="field">
              <span>目标话题编号（Topic ID，可选）</span>
              <input v-model="targetTopicId" placeholder="私聊话题或超级群话题编号，留空表示整个会话" />
            </label>
          </div>

          <div class="form-grid">
            <label class="field">
              <span>消息方向</span>
              <select v-model="direction">
                <option value="bidirectional">双向收发（Telegram ↔ 应用）</option>
                <option value="outbound">应用发通知（应用 → Telegram）</option>
                <option value="inbound">接收消息给应用（Telegram → 应用）</option>
              </select>
            </label>
            <label class="field">
              <span>谁可使用</span>
              <select v-model="accessPolicy">
                <option value="admin_only">仅管理员（推荐用于私人应用）</option>
                <option value="bound_group">已绑定群组成员</option>
                <option value="allowlist">指定白名单用户</option>
                <option value="public_contact">公开访客</option>
              </select>
            </label>
          </div>

          <div class="form-grid">
            <label class="field">
              <span>触发命令（可选，逗号分隔，不含 /）</span>
              <input v-model="commandsText" placeholder="例如 register, help" />
            </label>
            <label class="field">
              <span>匹配优先级（数字越小越优先）</span>
              <input v-model.number="priority" type="number" />
            </label>
          </div>
          <label v-if="accessPolicy === 'allowlist'" class="field">
            <span>白名单 Telegram 用户编号（逗号分隔）</span>
            <input v-model="allowlistText" placeholder="10001, 10002" />
          </label>
          <div class="actions-row">
            <button class="button" type="submit" :disabled="busy">
              {{ editingRoute ? "保存修改" : "确认创建" }}
            </button>
            <button class="button button-ghost" type="button" @click="showModal = false">
              取消
            </button>
          </div>
        </form>
      </div>
    </div>
  </div>
</template>
