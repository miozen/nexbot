<script setup lang="ts">
import { onMounted, ref } from "vue";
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
}

const emit = defineEmits<{
  notify: [kind: "ok" | "warn" | "err", message: string];
}>();

const routes = ref<RouteItem[]>([]);
const serviceOptions = ref<ServiceOption[]>([]);
const chatOptions = ref<ChatOption[]>([]);
const showModal = ref(false);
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

function directionLabel(d: RouteItem["direction"]): string {
  if (d === "bidirectional") return "双向收发";
  if (d === "outbound") return "仅出站推送";
  return "仅入站接收";
}

function policyLabel(p: RouteItem["accessPolicy"]): string {
  if (p === "admin_only") return "仅管理员";
  if (p === "bound_group") return "已绑定群组";
  if (p === "allowlist") return "指定白名单";
  return "公开联络";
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
  const hit = chatOptions.value.find((c) => c.id === selectedChatOptionId.value);
  if (!hit) return;
  targetChatId.value = hit.chat_id;
  targetTopicId.value = hit.topic_id ?? "";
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
    emit("notify", "err", err instanceof Error ? err.message : "加载路由失败");
  }
}

async function addRoute(): Promise<void> {
  busy.value = true;
  try {
    await apiRequest("/api/v1/routes", {
      method: "POST",
      body: {
        routeKey: routeKey.value,
        serviceKey: serviceKey.value,
        direction: direction.value,
        targetChatId: targetChatId.value || null,
        targetTopicId: targetTopicId.value || null,
        commandPatterns: commandsText.value
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean),
        accessPolicy: accessPolicy.value,
        allowlistTgIds: allowlistText.value
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean),
        priority: Number(priority.value) || 100,
      },
    });
    showModal.value = false;
    selectedChatOptionId.value = "";
    routeKey.value = "";
    targetChatId.value = "";
    targetTopicId.value = "";
    commandsText.value = "";
    allowlistText.value = "";
    emit("notify", "ok", "已创建消息路由。");
    await load();
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "创建路由失败");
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
    emit("notify", "ok", "已删除路由。");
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
        <h2 class="title">消息路由</h2>
        <p class="subtitle">将 Telegram 会话/话题与具体业务模块绑定，控制谁可以发消息、消息发往哪里</p>
      </div>
      <button class="button" type="button" @click="showModal = true">+ 新建路由</button>
    </header>

    <section class="card stack">
      <p v-if="routes.length === 0" class="notice">
        暂无路由规则。点击右上角「新建路由」，可使用内置场景预设一键填入 NexBridge 或 NexSub 规则。
      </p>
      <div v-else class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>优先级</th>
              <th>路由标识 / 归属服务</th>
              <th>流向与目标会话</th>
              <th>触发命令</th>
              <th>访问策略</th>
              <th>状态</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in routes" :key="r.id">
              <td>{{ r.priority }}</td>
              <td>
                <code>{{ r.routeKey }}</code><br />
                <span class="notice">{{ r.serviceKey }}</span>
              </td>
              <td>
                <span class="badge badge-muted">{{ directionLabel(r.direction) }}</span><br />
                <code>{{ r.targetChatId ?? "-" }}</code>
                <span v-if="r.targetTopicId"> / <code>#{{ r.targetTopicId }}</code></span>
              </td>
              <td><code>{{ r.commandPatterns.join(", ") || "-" }}</code></td>
              <td><span class="badge badge-warn">{{ policyLabel(r.accessPolicy) }}</span></td>
              <td>
                <span class="badge" :class="r.isEnabled ? 'badge-ok' : 'badge-err'">
                  {{ r.isEnabled ? "启用" : "停用" }}
                </span>
              </td>
              <td>
                <div class="actions-row">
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
        <h3 class="section-title">新建消息路由</h3>

        <div class="card-subtle stack" style="gap: 0.4rem">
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

        <form class="stack" @submit.prevent="addRoute">
          <div class="form-grid">
            <label class="field">
              <span>逻辑路由键（Route Key）</span>
              <input v-model="routeKey" required placeholder="例如 nexbridge.inbox" />
            </label>
            <label class="field">
              <span>归属业务服务</span>
              <select v-model="serviceKey" required>
                <option v-for="s in serviceOptions" :key="s.serviceKey" :value="s.serviceKey">
                  {{ s.displayName }} ({{ s.serviceKey }})
                </option>
              </select>
            </label>
          </div>

          <label v-if="chatOptions.length > 0" class="field">
            <span>从「会话与话题」直接选择目标（自动填入下方 ID）</span>
            <select v-model="selectedChatOptionId" @change="onPickChatOption">
              <option value="">-- 选择已发现或已登记的会话/话题 --</option>
              <option v-for="c in chatOptions" :key="c.id" :value="c.id">
                [{{ c.chat_type }}] {{ c.topic_title || c.title || c.chat_id }} ({{ c.chat_id }}{{ c.topic_id ? ` / #${c.topic_id}` : "" }})
              </option>
            </select>
          </label>

          <div class="form-grid">
            <label class="field">
              <span>目标 Chat ID</span>
              <input v-model="targetChatId" placeholder="例如 -100123456 或管理员私聊 ID" />
            </label>
            <label class="field">
              <span>目标话题 Topic ID（可选）</span>
              <input v-model="targetTopicId" placeholder="私聊话题或超级群话题编号，留空表示整个会话" />
            </label>
          </div>

          <div class="form-grid">
            <label class="field">
              <span>消息流向</span>
              <select v-model="direction">
                <option value="bidirectional">双向收发（Telegram ↔ 业务）</option>
                <option value="outbound">仅出站推送（业务 → Telegram）</option>
                <option value="inbound">仅入站接收（Telegram → 业务）</option>
              </select>
            </label>
            <label class="field">
              <span>访问策略</span>
              <select v-model="accessPolicy">
                <option value="admin_only">仅管理员（推荐用于私人业务）</option>
                <option value="bound_group">已绑定群组成员</option>
                <option value="allowlist">指定白名单用户</option>
                <option value="public_contact">公开联络</option>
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
            <span>白名单 Telegram User ID（逗号分隔）</span>
            <input v-model="allowlistText" placeholder="10001, 10002" />
          </label>
          <div class="actions-row">
            <button class="button" type="submit" :disabled="busy">确认创建</button>
            <button class="button button-ghost" type="button" @click="showModal = false">
              取消
            </button>
          </div>
        </form>
      </div>
    </div>
  </div>
</template>
