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

type ScenarioKey =
  | "nb_inbox"
  | "nb_pub"
  | "nb_prv"
  | "nexsub_dm"
  | "group_notify"
  | "group_command"
  | "custom";

interface ScenarioDef {
  key: ScenarioKey;
  title: string;
  desc: string;
  defaultRouteKey: string;
  preferredService: string;
  direction: RouteItem["direction"];
  accessPolicy: RouteItem["accessPolicy"];
  defaultCommands: string;
  locationHint: string;
}

const SCENARIOS: ScenarioDef[] = [
  {
    key: "nb_inbox",
    title: "NexBridge 笔记收集箱",
    desc: "你在指定私聊话题发图文或想法，自动暂存并弹出标签按钮。",
    defaultRouteKey: "nexbridge.inbox",
    preferredService: "nexbridge_builtin",
    direction: "inbound",
    accessPolicy: "admin_only",
    defaultCommands: "",
    locationHint: "请选择管理员私聊中的业务话题（如「NexBridge 内容同步」）",
  },
  {
    key: "nb_pub",
    title: "NexBridge 公开同步频道",
    desc: "点击「公开同步」后，将整理好的图文发布到公开频道。",
    defaultRouteKey: "nexbridge.channel.public",
    preferredService: "nexbridge_builtin",
    direction: "outbound",
    accessPolicy: "admin_only",
    defaultCommands: "",
    locationHint: "请选择用于公开归档的 Telegram 频道",
  },
  {
    key: "nb_prv",
    title: "NexBridge 私有存档频道",
    desc: "点击「私有同步」后，仅发布到你个人的私有存档频道。",
    defaultRouteKey: "nexbridge.channel.private",
    preferredService: "nexbridge_builtin",
    direction: "outbound",
    accessPolicy: "admin_only",
    defaultCommands: "",
    locationHint: "请选择仅自己可见的私有频道",
  },
  {
    key: "nexsub_dm",
    title: "NexSub 管理员通知",
    desc: "账单到期、成员上车/下车等提醒推送给管理员本人。",
    defaultRouteKey: "nexsub.admin.dm",
    preferredService: "nexsub",
    direction: "outbound",
    accessPolicy: "admin_only",
    defaultCommands: "",
    locationHint: "请选择管理员私聊或专用通知话题",
  },
  {
    key: "group_notify",
    title: "群组通知（含按钮回传）",
    desc: "应用向合租群发送续费提醒等带按钮消息，成员点击按钮自动回传应用。",
    defaultRouteKey: "nexsub.group.notify",
    preferredService: "nexsub",
    direction: "outbound",
    accessPolicy: "bound_group",
    defaultCommands: "",
    locationHint: "请选择要接收通知的群组或超级群话题",
  },
  {
    key: "group_command",
    title: "群组命令交互",
    desc: "群成员发送指定 /命令 时，交给对应应用处理并回复。",
    defaultRouteKey: "app.group.command",
    preferredService: "nexsub",
    direction: "bidirectional",
    accessPolicy: "bound_group",
    defaultCommands: "status, help",
    locationHint: "请选择启用命令交互的群组或话题",
  },
];

const emit = defineEmits<{
  notify: [kind: "ok" | "warn" | "err", message: string];
}>();

const routes = ref<RouteItem[]>([]);
const serviceOptions = ref<ServiceOption[]>([]);
const chatOptions = ref<ChatOption[]>([]);
const showModal = ref(false);
const editingRoute = ref<RouteItem | null>(null);
const selectedScenario = ref<ScenarioKey>("nb_inbox");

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

const activeScenarioDef = computed(
  () => SCENARIOS.find((s) => s.key === selectedScenario.value) ?? null,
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
  if (d === "outbound") return "发送通知（含按钮回传）";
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

function describeRoutePlain(r: {
  serviceKey: string;
  direction: RouteItem["direction"];
  targetChatId: string | null;
  targetTopicId: string | null;
  commandPatterns: string[];
  accessPolicy: RouteItem["accessPolicy"];
}): string {
  const svcName = resolveServiceName(r.serviceKey);
  const locName =
    resolveLocationName(r.targetChatId, r.targetTopicId) ||
    (r.targetChatId
      ? `${r.targetChatId}${r.targetTopicId ? ` / #${r.targetTopicId}` : ""}`
      : "尚未选择位置");
  const cmds = r.commandPatterns.map((c) => `/${c}`).join("、");

  if (r.direction === "outbound") {
    return `「${svcName}」发送的通知（含按钮点击回传）将投递到「${locName}」。`;
  }
  if (r.direction === "inbound") {
    const cmdPart = cmds ? `发送 ${cmds} 命令时` : "发送消息时";
    return `当「${policyLabel(r.accessPolicy)}」在「${locName}」${cmdPart}，交给「${svcName}」处理。`;
  }
  const cmdPart = cmds ? `（命令：${cmds}）` : "";
  return `「${locName}」与「${svcName}」双向收发${cmdPart}，允许「${policyLabel(r.accessPolicy)}」触发。`;
}

const liveRulePreview = computed(() =>
  describeRoutePlain({
    serviceKey: serviceKey.value,
    direction: direction.value,
    targetChatId: targetChatId.value.trim() || null,
    targetTopicId: targetTopicId.value.trim() || null,
    commandPatterns: commandsText.value
      .split(",")
      .map((x) => x.trim().replace(/^\//, ""))
      .filter(Boolean),
    accessPolicy: accessPolicy.value,
  }),
);

function pickScenario(key: ScenarioKey): void {
  selectedScenario.value = key;
  const def = SCENARIOS.find((s) => s.key === key);
  if (!def) return;
  routeKey.value = def.defaultRouteKey;
  direction.value = def.direction;
  accessPolicy.value = def.accessPolicy;
  commandsText.value = def.defaultCommands;
  if (serviceOptions.value.some((s) => s.serviceKey === def.preferredService)) {
    serviceKey.value = def.preferredService;
  } else if (serviceOptions.value.length > 0) {
    serviceKey.value = serviceOptions.value[0]?.serviceKey ?? def.preferredService;
  }
}

function openWizardWithScenario(key: ScenarioKey): void {
  editingRoute.value = null;
  selectedChatOptionId.value = "";
  targetChatId.value = "";
  targetTopicId.value = "";
  allowlistText.value = "";
  priority.value = 100;
  pickScenario(key);
  showModal.value = true;
}

function openCreateModal(): void {
  openWizardWithScenario("nb_inbox");
}

function onPickChatOption(): void {
  const hit = businessChatOptions.value.find((c) => c.id === selectedChatOptionId.value);
  if (!hit) return;
  targetChatId.value = hit.chat_id;
  targetTopicId.value = hit.topic_id ?? "";
}

function openEditModal(r: RouteItem): void {
  editingRoute.value = r;
  selectedScenario.value = "custom";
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
    .map((x) => x.trim().replace(/^\//, ""))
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
  <div class="stack page-flex-fill">
    <header class="card-header">
      <div>
        <h2 class="title">消息去向</h2>
        <p class="subtitle">先选一个使用场景，再选要绑定的收发位置，即可完成应用与 Telegram 的连接</p>
      </div>
      <button class="button" type="button" @click="openCreateModal">+ 新建消息去向</button>
    </header>

    <!-- UX-03: Quick Scenario Cards -->
    <section class="card stack">
      <div class="card-header">
        <div>
          <h3 class="section-title">常用场景一键配置</h3>
          <p class="notice">不确定参数怎么填？直接点选下方场景，系统会自动填好方向、权限与默认标识，您只需选好收发位置。</p>
        </div>
      </div>
      <div class="scenario-grid">
        <button
          v-for="sc in SCENARIOS"
          :key="sc.key"
          type="button"
          class="scenario-card"
          @click="openWizardWithScenario(sc.key)"
        >
          <span class="scenario-title">{{ sc.title }}</span>
          <span class="scenario-desc">{{ sc.desc }}</span>
        </button>
      </div>
    </section>

    <section class="card stack card-flex-fill">
      <div class="card-header">
        <h3 class="section-title">已配置的消息去向（{{ routes.length }}）</h3>
      </div>

      <p v-if="routes.length === 0" class="notice">
        暂无消息去向规则。点击上方任意场景卡片即可快速开始配置。
      </p>
      <div v-else class="table-wrap table-scroll-fill">
        <table class="data-table">
          <thead>
            <tr>
              <th>归属应用与去向说明</th>
              <th>收发位置</th>
              <th>方向与权限</th>
              <th>状态</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in routes" :key="r.id">
              <td>
                <strong>{{ resolveServiceName(r.serviceKey) }}</strong>
                <code style="margin-left: 0.4rem">{{ r.routeKey }}</code>
                <div class="notice" style="margin-top: 0.25rem">
                  {{ describeRoutePlain(r) }}
                </div>
              </td>
              <td>
                <span
                  v-if="(r.direction === 'outbound' || r.direction === 'bidirectional') && !r.targetChatId"
                  class="badge badge-warn"
                >
                  待重新绑定位置
                </span>
                <template v-else>
                  <strong>{{ resolveLocationName(r.targetChatId, r.targetTopicId) || "手动编号" }}</strong>
                  <div class="notice">
                    <code>{{ r.targetChatId ?? "任意位置" }}</code>
                    <span v-if="r.targetTopicId"> / <code>#{{ r.targetTopicId }}</code></span>
                  </div>
                </template>
              </td>
              <td>
                <div class="stack" style="gap: 0.25rem">
                  <span class="badge badge-muted">{{ directionLabel(r.direction) }}</span>
                  <span class="badge badge-warn">{{ policyLabel(r.accessPolicy) }}</span>
                  <span v-if="r.commandPatterns.length > 0" class="notice">
                    命令：<code>{{ r.commandPatterns.map((c) => `/${c}`).join(", ") }}</code>
                  </span>
                </div>
              </td>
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

    <!-- UX-03: Scenario-First Create / Edit Modal -->
    <div v-if="showModal" class="modal-backdrop" @click.self="showModal = false">
      <div class="modal-dialog stack">
        <h3 class="section-title">{{ editingRoute ? "编辑消息去向" : "配置消息去向" }}</h3>

        <form class="stack" @submit.prevent="submitRoute">
          <div v-if="!editingRoute" class="field">
            <span>① 选择使用场景</span>
            <select
              :value="selectedScenario"
              @change="pickScenario(($event.target as HTMLSelectElement).value as ScenarioKey)"
            >
              <option v-for="sc in SCENARIOS" :key="sc.key" :value="sc.key">
                {{ sc.title }}
              </option>
              <option value="custom">自定义高级规则</option>
            </select>
            <span v-if="activeScenarioDef" class="notice">{{ activeScenarioDef.desc }}</span>
          </div>

          <label class="field">
            <span>{{ editingRoute ? "归属应用" : "② 归属应用" }}</span>
            <select v-model="serviceKey" required :disabled="Boolean(editingRoute)">
              <option v-for="s in serviceOptions" :key="s.serviceKey" :value="s.serviceKey">
                {{ s.displayName }}
              </option>
            </select>
          </label>

          <label class="field">
            <span>{{ editingRoute ? "绑定收发位置" : "③ 选择收发位置（已自动过滤访客私信话题）" }}</span>
            <select v-model="selectedChatOptionId" @change="onPickChatOption">
              <option value="">-- 请选择已登记或自动发现的业务位置 --</option>
              <option v-for="c in businessChatOptions" :key="c.id" :value="c.id">
                [{{ chatTypeLabel(c.chat_type) }}] {{ c.topic_title || c.title || c.chat_id }}
              </option>
            </select>
            <span v-if="activeScenarioDef" class="notice">{{ activeScenarioDef.locationHint }}</span>
            <span v-else-if="businessChatOptions.length === 0" class="notice">
              暂无业务位置，请先前往「收发位置」创建私聊话题或登记群组/频道，或在下方高级参数中手填编号。
            </span>
          </label>

          <label
            v-if="selectedScenario === 'group_command' || direction === 'bidirectional' || commandsText.length > 0"
            class="field"
          >
            <span>触发命令（多个用逗号分隔，无需加 /）</span>
            <input v-model="commandsText" placeholder="例如 status, help" />
          </label>

          <div class="rule-preview">
            <strong>规则效果预览：</strong>{{ liveRulePreview }}
          </div>

          <!-- Technical fields tucked into collapsible advanced details -->
          <details class="advanced-details" :open="selectedScenario === 'custom' || !selectedChatOptionId && Boolean(targetChatId)">
            <summary>高级参数（去向标识、手填编号、方向权限与优先级，一般无需修改）</summary>
            <div class="stack">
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
                  <span>匹配优先级（数字越小越优先）</span>
                  <input v-model.number="priority" type="number" />
                </label>
              </div>

              <div class="form-grid">
                <label class="field">
                  <span>目标会话编号（Chat ID）</span>
                  <input v-model="targetChatId" placeholder="例如 -100123456" />
                </label>
                <label class="field">
                  <span>目标话题编号（Topic ID，可选）</span>
                  <input v-model="targetTopicId" placeholder="留空表示整个会话" />
                </label>
              </div>

              <div class="form-grid">
                <label class="field">
                  <span>消息方向</span>
                  <select v-model="direction">
                    <option value="outbound">发送通知（含按钮回传）</option>
                    <option value="inbound">接收消息给应用</option>
                    <option value="bidirectional">双向收发</option>
                  </select>
                </label>
                <label class="field">
                  <span>谁可使用</span>
                  <select v-model="accessPolicy">
                    <option value="admin_only">仅管理员</option>
                    <option value="bound_group">已绑定群组成员</option>
                    <option value="allowlist">指定白名单用户</option>
                    <option value="public_contact">公开访客</option>
                  </select>
                </label>
              </div>

              <label v-if="accessPolicy === 'allowlist'" class="field">
                <span>白名单 Telegram 用户编号（逗号分隔）</span>
                <input v-model="allowlistText" placeholder="10001, 10002" />
              </label>
            </div>
          </details>

          <div class="modal-footer">
            <button class="button button-ghost" type="button" @click="showModal = false">
              取消
            </button>
            <button class="button" type="submit" :disabled="busy">
              {{ editingRoute ? "保存" : "创建" }}
            </button>
          </div>
        </form>
      </div>
    </div>
  </div>
</template>
