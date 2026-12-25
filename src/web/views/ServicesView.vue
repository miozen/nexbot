<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import {
  REPEATABLE_SUFFIX_PATTERN,
  type AllowedLocationKind,
  type AppPurposeTemplate,
} from "@shared/appCatalog";
import { apiRequest } from "../api/client";

interface ServiceItem {
  id: string;
  serviceKey: string;
  displayName: string;
  kind: "builtin" | "service_binding" | "http";
  bindingName: string | null;
  endpointUrl: string | null;
  allowedActions: string[];
  allowedRouteKeys: string[];
  isEnabled: boolean;
  bindingSummary?: {
    boundCount: number;
    requiredCount: number;
    missingRequired: number;
    status: "ready" | "incomplete" | "disabled";
  };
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

interface AppBindingItem {
  id: string;
  routeKey: string;
  serviceKey: string;
  direction: "inbound" | "outbound" | "bidirectional";
  targetChatId: string | null;
  targetTopicId: string | null;
  commandPatterns: string[];
  accessPolicy: "admin_only" | "bound_group" | "allowlist" | "public_contact";
  priority: number;
  isEnabled: boolean;
  matchedTemplateKey: string | null;
  isCustom: boolean;
  ready: boolean;
  callbackMissing: boolean;
}

interface AppBindingsPayload {
  service: {
    serviceKey: string;
    displayName: string;
    kind: "builtin" | "service_binding" | "http";
    endpointUrl: string | null;
    bindingName: string | null;
    isEnabled: boolean;
    allowedRouteKeys: string[];
    hasCallbackChannel: boolean;
  };
  templates: AppPurposeTemplate[];
  bindings: AppBindingItem[];
  summary: {
    boundCount: number;
    requiredCount: number;
    missingRequired: number;
    status: "ready" | "incomplete" | "disabled";
  };
}

const ACTION_OPTIONS: Array<{ value: string; label: string }> = [
  { value: "send", label: "发送消息" },
  { value: "edit", label: "编辑消息" },
  { value: "pin", label: "置顶消息" },
  { value: "media_read", label: "读取媒体" },
  { value: "media_write", label: "上传媒体" },
  { value: "callback_handle", label: "处理按钮回调" },
];

const emit = defineEmits<{
  notify: [kind: "ok" | "warn" | "err", message: string];
}>();

const services = ref<ServiceItem[]>([]);
const chatOptions = ref<ChatOption[]>([]);
const showModal = ref(false);
const editingService = ref<ServiceItem | null>(null);

// App binding workbench state
const activeAppKey = ref<string | null>(null);
const appBindings = ref<AppBindingsPayload | null>(null);
const loadingBindings = ref(false);
const slotSelections = ref<Record<string, string>>({});
const repeatableSuffix = ref<Record<string, string>>({});
const repeatableChatPick = ref<Record<string, string>>({});
const inlineTopicName = ref("");
const creatingTopic = ref(false);
const pendingTestConfirm = ref<{ routeKey: string; label: string; targetDesc: string } | null>(null);
const customRouteKey = ref("");
const customChatPick = ref("");
const customDirection = ref<"outbound" | "inbound" | "bidirectional">("outbound");

// NexBridge Memos config modal state
interface NexBridgeMemosConfigView {
  memosBaseUrl: string;
  memosTokenConfigured: boolean;
  memosTokenHint: string | null;
  source: "db" | "env" | "none";
  warning: string | null;
}
const showMemosModal = ref(false);
const loadingMemosConfig = ref(false);
const savingMemosConfig = ref(false);
const testingMemos = ref(false);
const memosConfig = ref<NexBridgeMemosConfigView | null>(null);
const memosBaseUrlInput = ref("");
const memosTokenInput = ref("");

const key = ref("");
const name = ref("");
const kind = ref<"http" | "service_binding" | "builtin">("http");
const endpoint = ref("");
const binding = ref("");
const showAdvancedAppOptions = ref(false);
const APP_PRESETS = [
  { key: "nexsub", name: "NexSub 订阅管理" },
  { key: "nexpos", name: "NexPOS 收银系统" },
  { key: "nexvia", name: "NexVia 路由系统" },
];

function applyAppPreset(preset: { key: string; name: string }): void {
  key.value = preset.key;
  name.value = preset.name;
}
const selectedActions = ref<string[]>([
  "send",
  "edit",
  "pin",
  "media_read",
  "media_write",
  "callback_handle",
]);
const routesText = ref("*");
const oneTimeSecrets = ref<{
  serviceKey?: string;
  apiToken: string;
  callbackSecret?: string;
} | null>(null);
const busy = ref(false);

const businessChats = computed(() =>
  chatOptions.value.filter((c) => c.source !== "visitor_contact"),
);

const fixedTemplates = computed(
  () => appBindings.value?.templates.filter((t) => !t.repeatable) ?? [],
);

const repeatableTemplates = computed(
  () => appBindings.value?.templates.filter((t) => t.repeatable) ?? [],
);

const customBindings = computed(
  () => appBindings.value?.bindings.filter((b) => b.isCustom) ?? [],
);

function kindLabel(k: ServiceItem["kind"]): string {
  if (k === "builtin") return "内置模块";
  if (k === "service_binding") return "Worker 直连";
  return "HTTP 回调";
}

function chatTypeLabel(chatType: string): string {
  if (chatType === "private_topic") return "私聊话题";
  if (chatType === "supergroup") return "超级群";
  if (chatType === "group") return "普通群";
  if (chatType === "channel") return "频道";
  if (chatType === "private") return "私聊";
  return chatType;
}

function formatActions(actions: string[]): string {
  if (!actions.length) return "无";
  const labelMap = new Map(ACTION_OPTIONS.map((o) => [o.value, o.label]));
  return actions.map((a) => labelMap.get(a) ?? a).join("、");
}

function summaryBadgeText(s: ServiceItem): string {
  if (!s.isEnabled) return "已停用";
  const sum = s.bindingSummary;
  if (!sum) return "启用";
  if (sum.status === "ready") return `已就绪 (${sum.boundCount})`;
  if (sum.missingRequired > 0) return `还差 ${sum.missingRequired} 项必填`;
  return "待绑定位置";
}

function summaryBadgeClass(s: ServiceItem): string {
  if (!s.isEnabled) return "badge-err";
  const sum = s.bindingSummary;
  if (!sum || sum.status === "ready") return "badge-ok";
  return "badge-warn";
}

function filteredChatsFor(allowed?: AllowedLocationKind[]): ChatOption[] {
  if (!allowed || allowed.length === 0) return businessChats.value;
  return businessChats.value.filter((c) =>
    allowed.includes(c.chat_type as AllowedLocationKind),
  );
}

function chatDisplayName(c: ChatOption): string {
  return `[${chatTypeLabel(c.chat_type)}] ${c.topic_title || c.title || c.chat_id}`;
}

function bindingByRouteKey(routeKey: string): AppBindingItem | undefined {
  return appBindings.value?.bindings.find((b) => b.routeKey === routeKey);
}

function bindingsForRepeatable(prefix: string): AppBindingItem[] {
  return (
    appBindings.value?.bindings.filter((b) => b.matchedTemplateKey === prefix) ?? []
  );
}

function toggleAction(actionValue: string): void {
  if (selectedActions.value.includes(actionValue)) {
    selectedActions.value = selectedActions.value.filter((a) => a !== actionValue);
  } else {
    selectedActions.value = [...selectedActions.value, actionValue];
  }
}

function openCreateModal(): void {
  editingService.value = null;
  key.value = "";
  name.value = "";
  kind.value = "http";
  endpoint.value = "";
  binding.value = "";
  selectedActions.value = [
    "send",
    "edit",
    "pin",
    "media_read",
    "media_write",
    "callback_handle",
  ];
  routesText.value = "*";
  showAdvancedAppOptions.value = false;
  showModal.value = true;
}

function openEditModal(svc: ServiceItem): void {
  editingService.value = svc;
  key.value = svc.serviceKey;
  name.value = svc.displayName;
  kind.value = svc.kind;
  endpoint.value = svc.endpointUrl ?? "";
  binding.value = svc.bindingName ?? "";
  selectedActions.value = [...svc.allowedActions];
  routesText.value = svc.allowedRouteKeys.join(", ");
  showAdvancedAppOptions.value = false;
  showModal.value = true;
}

async function load(): Promise<void> {
  try {
    const [sRes, cRes] = await Promise.all([
      apiRequest<{ services: ServiceItem[] }>("/api/v1/services"),
      apiRequest<{ chats: ChatOption[] }>("/api/v1/chats"),
    ]);
    services.value = sRes.services;
    chatOptions.value = cRes.chats;
    if (activeAppKey.value) {
      await loadAppBindings(activeAppKey.value);
    }
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "加载应用列表失败");
  }
}

async function loadAppBindings(serviceKey: string): Promise<void> {
  activeAppKey.value = serviceKey;
  loadingBindings.value = true;
  try {
    const payload = await apiRequest<AppBindingsPayload>(
      `/api/v1/apps/${encodeURIComponent(serviceKey)}/bindings`,
    );
    appBindings.value = payload;
    const nextSel: Record<string, string> = {};
    for (const b of payload.bindings) {
      const hit = businessChats.value.find(
        (c) =>
          c.chat_id === b.targetChatId &&
          (c.topic_id ?? null) === (b.targetTopicId ?? null),
      );
      if (hit) {
        nextSel[b.routeKey] = hit.id;
      }
    }
    slotSelections.value = nextSel;
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "加载应用用途失败");
  } finally {
    loadingBindings.value = false;
  }
}

async function saveBinding(
  routeKey: string,
  chatOptionId: string,
  extra?: { direction?: "outbound" | "inbound" | "bidirectional" },
): Promise<void> {
  if (!activeAppKey.value) return;
  const hit = businessChats.value.find((c) => c.id === chatOptionId);
  if (!hit) {
    emit("notify", "warn", "请先选择一个收发位置。");
    return;
  }
  busy.value = true;
  try {
    const res = await apiRequest<{ addedToAllowedRouteKeys: boolean }>(
      `/api/v1/apps/${encodeURIComponent(activeAppKey.value)}/bindings/${encodeURIComponent(routeKey)}`,
      {
        method: "PUT",
        body: {
          targetChatId: hit.chat_id,
          targetTopicId: hit.topic_id ?? null,
          ...(extra?.direction ? { direction: extra.direction } : {}),
        },
      },
    );
    emit(
      "notify",
      "ok",
      res.addedToAllowedRouteKeys
        ? "已保存位置绑定，并自动将其加入该应用的允许范围。"
        : "已保存位置绑定。",
    );
    await load();
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "保存绑定失败");
  } finally {
    busy.value = false;
  }
}

async function addRepeatableBinding(tpl: AppPurposeTemplate): Promise<void> {
  const suffix = (repeatableSuffix.value[tpl.routeKey] ?? "").trim().toLowerCase();
  if (!REPEATABLE_SUFFIX_PATTERN.test(suffix)) {
    emit("notify", "err", "标识格式无效，请使用小写字母、数字、下划线或短横线。");
    return;
  }
  const chatId = repeatableChatPick.value[tpl.routeKey] ?? "";
  if (!chatId) {
    emit("notify", "warn", "请先选择对应的群组或话题。");
    return;
  }
  await saveBinding(`${tpl.routeKey}${suffix}`, chatId);
  repeatableSuffix.value[tpl.routeKey] = "";
  repeatableChatPick.value[tpl.routeKey] = "";
}

async function addCustomBinding(): Promise<void> {
  const rk = customRouteKey.value.trim();
  if (!rk) {
    emit("notify", "warn", "请填写用途标识。");
    return;
  }
  await saveBinding(rk, customChatPick.value, { direction: customDirection.value });
  customRouteKey.value = "";
  customChatPick.value = "";
}

async function removeBinding(routeKey: string): Promise<void> {
  if (!activeAppKey.value) return;
  busy.value = true;
  try {
    await apiRequest(
      `/api/v1/apps/${encodeURIComponent(activeAppKey.value)}/bindings/${encodeURIComponent(routeKey)}`,
      { method: "DELETE" },
    );
    emit("notify", "ok", "已解除该用途绑定。");
    await load();
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "解除绑定失败");
  } finally {
    busy.value = false;
  }
}

function requestTestBinding(routeKey: string, label: string): void {
  const b = bindingByRouteKey(routeKey);
  if (!b) {
    emit("notify", "warn", "请先选择位置并点击「保存」后再测试。");
    return;
  }
  if (b.direction === "inbound") {
    void executeTestBinding(routeKey);
    return;
  }
  const chat = businessChats.value.find(
    (c) => c.chat_id === b.targetChatId && (c.topic_id ?? null) === (b.targetTopicId ?? null),
  );
  const isGroupOrChannel =
    chat &&
    (chat.chat_type === "group" ||
      chat.chat_type === "supergroup" ||
      chat.chat_type === "channel");
  if (isGroupOrChannel) {
    pendingTestConfirm.value = {
      routeKey,
      label,
      targetDesc: chatDisplayName(chat),
    };
    return;
  }
  void executeTestBinding(routeKey);
}

async function executeTestBinding(routeKey: string): Promise<void> {
  if (!activeAppKey.value) return;
  pendingTestConfirm.value = null;
  busy.value = true;
  try {
    const res = await apiRequest<{ mode: string; message: string }>(
      `/api/v1/apps/${encodeURIComponent(activeAppKey.value)}/bindings/${encodeURIComponent(routeKey)}/test`,
      { method: "POST" },
    );
    emit("notify", "ok", res.message);
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "测试失败");
  } finally {
    busy.value = false;
  }
}

async function quickCreateTopic(): Promise<void> {
  if (!inlineTopicName.value.trim()) return;
  creatingTopic.value = true;
  try {
    await apiRequest("/api/v1/chats/topics", {
      method: "POST",
      body: { name: inlineTopicName.value.trim() },
    });
    inlineTopicName.value = "";
    emit("notify", "ok", "已创建私聊业务话题，现在可直接从下拉框选中。");
    await load();
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "创建话题失败");
  } finally {
    creatingTopic.value = false;
  }
}

async function submitService(): Promise<void> {
  busy.value = true;
  const routeKeys = routesText.value
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

  try {
    if (editingService.value) {
      await apiRequest(`/api/v1/services/${editingService.value.serviceKey}`, {
        method: "PATCH",
        body: {
          displayName: name.value,
          endpointUrl: kind.value === "http" ? endpoint.value || null : null,
          bindingName: kind.value === "service_binding" ? binding.value || null : null,
          allowedActions: selectedActions.value,
          allowedRouteKeys: routeKeys,
        },
      });
      showModal.value = false;
      editingService.value = null;
      emit("notify", "ok", "应用配置已更新。");
      await load();
      return;
    }

    const res = await apiRequest<{
      service: { serviceKey: string };
      apiToken: string;
      callbackSecret: string;
    }>(
      "/api/v1/services",
      {
        method: "POST",
        body: {
          serviceKey: key.value.trim() || undefined,
          displayName: name.value,
          kind: kind.value,
          endpointUrl: endpoint.value || null,
          bindingName: binding.value || null,
          allowedActions: selectedActions.value,
          allowedRouteKeys: routeKeys,
        },
      },
    );
    showModal.value = false;
    oneTimeSecrets.value = {
      serviceKey: res.service.serviceKey,
      apiToken: res.apiToken,
      callbackSecret: res.callbackSecret,
    };
    emit("notify", "ok", "应用已接入，请立即复制一次性密钥。");
    await load();
  } catch (err) {
    emit(
      "notify",
      "err",
      err instanceof Error
        ? err.message
        : editingService.value
          ? "更新应用失败"
          : "接入应用失败",
    );
  } finally {
    busy.value = false;
  }
}

async function toggleEnable(svc: ServiceItem): Promise<void> {
  try {
    await apiRequest(`/api/v1/services/${svc.serviceKey}`, {
      method: "PATCH",
      body: { isEnabled: !svc.isEnabled },
    });
    emit("notify", "ok", `已${svc.isEnabled ? "停用" : "启用"}应用 ${svc.displayName}`);
    await load();
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "更新失败");
  }
}

async function rotateToken(svc: ServiceItem): Promise<void> {
  try {
    const res = await apiRequest<{ apiToken: string }>(
      `/api/v1/services/${svc.serviceKey}/rotate-token`,
      { method: "POST" },
    );
    oneTimeSecrets.value = { apiToken: res.apiToken };
    emit("notify", "warn", `已轮换 ${svc.displayName} 的接入令牌，旧令牌立即失效。`);
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "轮换失败");
  }
}

async function openMemosConfigModal(): Promise<void> {
  showMemosModal.value = true;
  loadingMemosConfig.value = true;
  memosTokenInput.value = "";
  try {
    const cfg = await apiRequest<NexBridgeMemosConfigView>(
      "/api/v1/modules/nexbridge/config",
    );
    memosConfig.value = cfg;
    memosBaseUrlInput.value = cfg.memosBaseUrl;
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "读取 Memos 配置失败");
  } finally {
    loadingMemosConfig.value = false;
  }
}

async function saveMemosConfig(clearToken = false): Promise<void> {
  savingMemosConfig.value = true;
  try {
    const cfg = await apiRequest<NexBridgeMemosConfigView>(
      "/api/v1/modules/nexbridge/config",
      {
        method: "PUT",
        body: {
          memosBaseUrl: memosBaseUrlInput.value.trim(),
          ...(memosTokenInput.value.trim() ? { memosToken: memosTokenInput.value.trim() } : {}),
          ...(clearToken ? { clearToken: true } : {}),
        },
      },
    );
    memosConfig.value = cfg;
    memosBaseUrlInput.value = cfg.memosBaseUrl;
    memosTokenInput.value = "";
    emit("notify", "ok", clearToken ? "已清除后台保存的 Memos Token" : "Memos 配置已加密保存");
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "保存 Memos 配置失败");
  } finally {
    savingMemosConfig.value = false;
  }
}

async function testMemosConfig(): Promise<void> {
  testingMemos.value = true;
  try {
    const res = await apiRequest<{ ok: boolean; message: string }>(
      "/api/v1/modules/nexbridge/test-memos",
      {
        method: "POST",
        body: {
          memosBaseUrl: memosBaseUrlInput.value.trim(),
          ...(memosTokenInput.value.trim() ? { memosToken: memosTokenInput.value.trim() } : {}),
        },
      },
    );
    emit("notify", "ok", res.message);
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "Memos 连通测试失败");
  } finally {
    testingMemos.value = false;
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
        <h2 class="title">应用</h2>
        <p class="subtitle">在这里接入应用、直接为每个用途选择收发位置并一键测试连通性</p>
      </div>
      <button class="button" type="button" @click="openCreateModal">+ 接入应用</button>
    </header>

    <div v-if="oneTimeSecrets" class="ok-box stack">
      <strong>一次性接入凭据（仅展示一次，请复制到外部应用配置中）：</strong>
      <div v-if="oneTimeSecrets.serviceKey">
        应用标识（X-NexBot-Service）：<code>{{ oneTimeSecrets.serviceKey }}</code>
      </div>
      <div>应用令牌（API Token）：<code>{{ oneTimeSecrets.apiToken }}</code></div>
      <div v-if="oneTimeSecrets.callbackSecret">
        回调签名密钥（Callback Secret）：<code>{{ oneTimeSecrets.callbackSecret }}</code>
      </div>
      <div>
        <button class="button button-ghost button-sm" type="button" @click="oneTimeSecrets = null">
          我已保存，关闭提示
        </button>
      </div>
    </div>

    <section class="card stack">
      <p v-if="services.length === 0" class="notice">暂无已接入应用。</p>
      <div v-else class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>应用名称</th>
              <th>连接方式</th>
              <th>允许能力</th>
              <th>就绪状态</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="s in services" :key="s.id">
              <td>
                <strong>{{ s.displayName }}</strong>
              </td>
              <td>
                <span class="badge badge-muted">{{ kindLabel(s.kind) }}</span><br />
                <span class="notice">{{ s.bindingName || s.endpointUrl || "网关内置运行" }}</span>
              </td>
              <td>{{ formatActions(s.allowedActions) }}</td>
              <td>
                <span class="badge" :class="summaryBadgeClass(s)">
                  {{ summaryBadgeText(s) }}
                </span>
              </td>
              <td>
                <div class="actions-row">
                  <button
                    class="button button-sm"
                    type="button"
                    @click="loadAppBindings(s.serviceKey)"
                  >
                    配置用途
                  </button>
                  <button
                    v-if="s.serviceKey === 'nexbridge_builtin'"
                    class="button button-ghost button-sm"
                    type="button"
                    @click="openMemosConfigModal"
                  >
                    Memos 配置
                  </button>
                  <button class="button button-ghost button-sm" type="button" @click="openEditModal(s)">
                    编辑
                  </button>
                  <button
                    v-if="s.kind !== 'builtin'"
                    class="button button-ghost button-sm"
                    type="button"
                    @click="rotateToken(s)"
                  >
                    轮换令牌
                  </button>
                  <button class="button button-warn button-sm" type="button" @click="toggleEnable(s)">
                    {{ s.isEnabled ? "停用" : "启用" }}
                  </button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- UX-04: App Purpose Binding Modal -->
    <div
      v-if="appBindings"
      class="modal-backdrop"
      @click.self="activeAppKey = null; appBindings = null"
    >
      <div class="modal-dialog modal-dialog-wide stack">
        <div class="card-header">
          <div>
            <h3 class="section-title">
              {{ appBindings.service.displayName }} · 用途与收发位置配置
            </h3>
            <p class="notice">
              为每个用途选择对应的收发位置，点击「保存」后即可直接点击「测试」验证效果。
            </p>
          </div>
          <button
            class="button button-ghost button-sm"
            type="button"
            @click="activeAppKey = null; appBindings = null"
          >
            关闭
          </button>
        </div>

        <div v-if="loadingBindings" class="notice">正在加载用途配置...</div>

        <template v-else>
          <!-- Quick create private topic inline -->
          <div class="card-subtle row" style="justify-content: space-between; flex-wrap: wrap">
            <span class="notice">还没有专用私聊话题？可直接在这里新建，新建后会立刻出现在下方下拉框中：</span>
            <form class="row" @submit.prevent="quickCreateTopic">
              <input
                v-model="inlineTopicName"
                style="padding: 0.35rem 0.55rem; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); color: var(--text); font-size: 0.82rem"
                placeholder="输入话题名称"
              />
              <button class="button button-ghost button-sm" type="submit" :disabled="creatingTopic">
                + 新建私聊话题
              </button>
            </form>
          </div>

          <!-- Fixed Catalog Purposes -->
          <div v-if="fixedTemplates.length > 0" class="stack">
            <article v-for="tpl in fixedTemplates" :key="tpl.routeKey" class="list-item" style="flex-wrap: wrap">
              <div class="stack" style="gap: 0.25rem; flex: 1 1 200px; min-width: 0">
                <div class="row">
                  <strong>{{ tpl.label }}</strong>
                  <span class="badge badge-muted">{{ tpl.directionHint }}</span>
                  <span v-if="tpl.required" class="badge badge-warn">必填</span>
                  <span
                    class="badge"
                    :class="bindingByRouteKey(tpl.routeKey)?.ready ? 'badge-ok' : 'badge-muted'"
                  >
                    {{ bindingByRouteKey(tpl.routeKey)?.ready ? "已就绪" : "未绑定" }}
                  </span>
                </div>
                <p class="notice">{{ tpl.description }}</p>
              </div>

              <div class="row" style="flex-wrap: wrap">
                <select
                  v-model="slotSelections[tpl.routeKey]"
                  style="flex: 1 1 180px; min-width: 0; max-width: 100%; padding: 0.4rem 0.55rem; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); color: var(--text); font-size: 0.82rem"
                >
                  <option value="">-- 选择收发位置 --</option>
                  <option
                    v-for="c in filteredChatsFor(tpl.allowedLocations)"
                    :key="c.id"
                    :value="c.id"
                  >
                    {{ chatDisplayName(c) }}
                  </option>
                </select>
                <button
                  class="button button-sm"
                  type="button"
                  :disabled="busy || !slotSelections[tpl.routeKey]"
                  @click="saveBinding(tpl.routeKey, slotSelections[tpl.routeKey] || '')"
                >
                  保存
                </button>
                <button
                  v-if="bindingByRouteKey(tpl.routeKey)"
                  class="button button-ghost button-sm"
                  type="button"
                  :disabled="busy"
                  @click="requestTestBinding(tpl.routeKey, tpl.label)"
                >
                  测试
                </button>
                <button
                  v-if="bindingByRouteKey(tpl.routeKey)"
                  class="button button-danger button-sm"
                  type="button"
                  :disabled="busy"
                  @click="removeBinding(tpl.routeKey)"
                >
                  解绑
                </button>
              </div>
            </article>
          </div>

          <!-- Repeatable Catalog Purposes (e.g. NexSub Car Groups) -->
          <div v-for="tpl in repeatableTemplates" :key="tpl.routeKey" class="card-subtle stack">
            <div class="row">
              <strong>{{ tpl.label }}</strong>
              <span class="badge badge-muted">{{ tpl.directionHint }}</span>
              <span
                v-if="tpl.requiresCallbackEndpoint && !appBindings.service.hasCallbackChannel"
                class="badge badge-warn"
              >
                未配置回调地址，按钮点击暂无法回传
              </span>
            </div>
            <p class="notice">{{ tpl.description }}</p>

            <div
              v-for="b in bindingsForRepeatable(tpl.routeKey)"
              :key="b.id"
              class="list-item"
              style="background: var(--surface); flex-wrap: wrap"
            >
              <div class="row">
                <strong>{{ b.routeKey.slice(tpl.routeKey.length) }}</strong>
                <span class="badge" :class="b.ready ? 'badge-ok' : 'badge-warn'">
                  {{ b.callbackMissing ? "缺回调地址" : b.ready ? "已就绪" : "待绑定" }}
                </span>
              </div>
              <div class="row" style="flex-wrap: wrap">
                <select
                  v-model="slotSelections[b.routeKey]"
                  style="flex: 1 1 180px; min-width: 0; max-width: 100%; padding: 0.35rem 0.55rem; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); color: var(--text); font-size: 0.82rem"
                >
                  <option value="">-- 选择群组 --</option>
                  <option
                    v-for="c in filteredChatsFor(tpl.allowedLocations)"
                    :key="c.id"
                    :value="c.id"
                  >
                    {{ chatDisplayName(c) }}
                  </option>
                </select>
                <button
                  class="button button-sm"
                  type="button"
                  :disabled="busy || !slotSelections[b.routeKey]"
                  @click="saveBinding(b.routeKey, slotSelections[b.routeKey] || '')"
                >
                  保存
                </button>
                <button
                  class="button button-ghost button-sm"
                  type="button"
                  :disabled="busy"
                  @click="requestTestBinding(b.routeKey, `${tpl.label} (${b.routeKey.slice(tpl.routeKey.length)})`)"
                >
                  测试
                </button>
                <button
                  class="button button-danger button-sm"
                  type="button"
                  :disabled="busy"
                  @click="removeBinding(b.routeKey)"
                >
                  移除
                </button>
              </div>
            </div>

            <div class="row" style="flex-wrap: wrap">
              <input
                v-model="repeatableSuffix[tpl.routeKey]"
                style="flex: 1 1 170px; min-width: 0; max-width: 100%; padding: 0.4rem 0.55rem; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); color: var(--text); font-size: 0.82rem"
                :placeholder="tpl.suffixPlaceholder || '填写英文标识'"
              />
              <select
                v-model="repeatableChatPick[tpl.routeKey]"
                style="flex: 1 1 180px; min-width: 0; max-width: 100%; padding: 0.4rem 0.55rem; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); color: var(--text); font-size: 0.82rem"
              >
                <option value="">-- 选择群组或话题 --</option>
                <option
                  v-for="c in filteredChatsFor(tpl.allowedLocations)"
                  :key="c.id"
                  :value="c.id"
                >
                  {{ chatDisplayName(c) }}
                </option>
              </select>
              <button
                class="button button-sm"
                type="button"
                :disabled="busy"
                @click="addRepeatableBinding(tpl)"
              >
                + 添加
              </button>
            </div>
          </div>

          <!-- Custom / Third-party Purposes -->
          <div v-if="customBindings.length > 0 || appBindings.templates.length === 0" class="stack">
            <h4 class="section-title" style="font-size: 0.88rem">自定义用途</h4>
            <article
              v-for="b in customBindings"
              :key="b.id"
              class="list-item"
              style="flex-wrap: wrap"
            >
              <div class="row">
                <code>{{ b.routeKey }}</code>
                <span class="badge" :class="b.ready ? 'badge-ok' : 'badge-warn'">
                  {{ b.ready ? "已就绪" : "未就绪" }}
                </span>
              </div>
              <div class="row" style="flex-wrap: wrap">
                <select
                  v-model="slotSelections[b.routeKey]"
                  style="flex: 1 1 180px; min-width: 0; max-width: 100%; padding: 0.35rem 0.55rem; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); color: var(--text); font-size: 0.82rem"
                >
                  <option value="">-- 选择收发位置 --</option>
                  <option v-for="c in businessChats" :key="c.id" :value="c.id">
                    {{ chatDisplayName(c) }}
                  </option>
                </select>
                <button
                  class="button button-sm"
                  type="button"
                  :disabled="busy || !slotSelections[b.routeKey]"
                  @click="saveBinding(b.routeKey, slotSelections[b.routeKey] || '')"
                >
                  保存
                </button>
                <button
                  class="button button-ghost button-sm"
                  type="button"
                  :disabled="busy"
                  @click="requestTestBinding(b.routeKey, b.routeKey)"
                >
                  测试
                </button>
                <button
                  class="button button-danger button-sm"
                  type="button"
                  :disabled="busy"
                  @click="removeBinding(b.routeKey)"
                >
                  解绑
                </button>
              </div>
            </article>

            <div v-if="appBindings.templates.length === 0" class="row" style="flex-wrap: wrap">
              <input
                v-model="customRouteKey"
                style="flex: 1 1 160px; min-width: 0; max-width: 100%; padding: 0.4rem 0.55rem; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); color: var(--text); font-size: 0.82rem"
                placeholder="用途标识（如 app.notify）"
              />
              <select
                v-model="customDirection"
                style="padding: 0.4rem 0.55rem; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); color: var(--text); font-size: 0.82rem"
              >
                <option value="outbound">发送通知</option>
                <option value="inbound">接收消息</option>
                <option value="bidirectional">收发都要</option>
              </select>
              <select
                v-model="customChatPick"
                style="flex: 1 1 180px; min-width: 0; max-width: 100%; padding: 0.4rem 0.55rem; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); color: var(--text); font-size: 0.82rem"
              >
                <option value="">-- 选择收发位置 --</option>
                <option v-for="c in businessChats" :key="c.id" :value="c.id">
                  {{ chatDisplayName(c) }}
                </option>
              </select>
              <button class="button button-sm" type="button" :disabled="busy" @click="addCustomBinding">
                + 添加用途
              </button>
            </div>
          </div>
        </template>
      </div>
    </div>

    <!-- Secondary confirmation modal before sending test message to group/channel -->
    <div v-if="pendingTestConfirm" class="modal-backdrop" @click.self="pendingTestConfirm = null">
      <div class="modal-dialog stack">
        <h3 class="section-title">确认发送测试消息</h3>
        <p class="notice">
          即将向 <strong>{{ pendingTestConfirm.targetDesc }}</strong>（用途：{{ pendingTestConfirm.label }}）发送一条真实 Telegram 测试消息，群内成员或频道订阅者可见。确认继续吗？
        </p>
        <div class="actions-row">
          <button
            class="button"
            type="button"
            :disabled="busy"
            @click="executeTestBinding(pendingTestConfirm.routeKey)"
          >
            确认发送测试消息
          </button>
          <button class="button button-ghost" type="button" @click="pendingTestConfirm = null">
            取消
          </button>
        </div>
      </div>
    </div>

    <div v-if="showModal" class="modal-backdrop" @click.self="showModal = false">
      <div class="modal-dialog stack">
        <h3 class="section-title">{{ editingService ? "编辑应用配置" : "接入新应用" }}</h3>
        <form class="stack" @submit.prevent="submitService">
          <div v-if="!editingService" class="stack" style="gap: 0.35rem">
            <span class="notice">常用应用快捷选择（点一下自动填充，也可以直接在下方输入自定义名称）：</span>
            <div class="actions-row">
              <button
                v-for="p in APP_PRESETS"
                :key="p.key"
                type="button"
                class="button button-ghost button-sm"
                @click="applyAppPreset(p)"
              >
                {{ p.name }}
              </button>
            </div>
          </div>

          <label class="field">
            <span>应用名称</span>
            <input v-model="name" required placeholder="例如 NexSub 订阅管理 / NexPOS 收银系统 / NexVia 路由系统" />
          </label>

          <label v-if="kind === 'http'" class="field">
            <span>应用回调地址（可选）</span>
            <input v-model="endpoint" placeholder="仅发通知可留空；需要收按钮回调时填外部 HTTPS 地址" />
          </label>

          <div>
            <button
              type="button"
              class="button button-ghost button-sm"
              @click="showAdvancedAppOptions = !showAdvancedAppOptions"
            >
              {{ showAdvancedAppOptions ? "收起高级选项" : "展开高级选项（可选，默认已配好）" }}
            </button>
          </div>

          <div v-if="showAdvancedAppOptions" class="card-subtle stack">
            <div class="form-grid">
              <label class="field">
                <span>应用标识（留空自动生成）</span>
                <input
                  v-model="key"
                  :disabled="Boolean(editingService)"
                  placeholder="留空由系统自动生成，如 app_a1b2c3d4"
                />
              </label>
              <label class="field">
                <span>连接方式</span>
                <select v-model="kind" :disabled="Boolean(editingService)">
                  <option value="http">HTTP 接口（外部应用，推荐）</option>
                  <option value="service_binding">Cloudflare Worker 直连</option>
                  <option v-if="editingService?.kind === 'builtin'" value="builtin">
                    网关内置模块
                  </option>
                </select>
              </label>
            </div>
            <label v-if="kind === 'service_binding'" class="field">
              <span>Worker Binding 名称</span>
              <input v-model="binding" placeholder="例如 NEXSUB_SERVICE" />
            </label>

            <div class="field">
              <span>允许的能力范围（默认全开）</span>
              <div class="checkbox-grid">
                <label v-for="opt in ACTION_OPTIONS" :key="opt.value" class="checkbox-row">
                  <input
                    type="checkbox"
                    :checked="selectedActions.includes(opt.value)"
                    @change="toggleAction(opt.value)"
                  />
                  <span>{{ opt.label }}</span>
                </label>
              </div>
            </div>

            <label class="field">
              <span>允许使用的用途范围（默认 * 表示不限制）</span>
              <input v-model="routesText" placeholder="例如 * 或 nexsub.admin.dm" />
            </label>
          </div>

          <div class="actions-row">
            <button class="button" type="submit" :disabled="busy">
              {{ editingService ? "保存修改" : "创建并生成接入凭据" }}
            </button>
            <button class="button button-ghost" type="button" @click="showModal = false">
              取消
            </button>
          </div>
        </form>
      </div>
    </div>

    <!-- NexBridge Memos Config Modal -->
    <div v-if="showMemosModal" class="modal-backdrop" @click.self="showMemosModal = false">
      <div class="modal-dialog stack">
        <div class="stack" style="gap: 0.25rem">
          <h3 class="section-title">NexBridge · Memos 接口配置</h3>
          <p class="notice">
            Token 使用加密存储于 D1；未填写时自动回退 Worker 环境变量。
          </p>
        </div>

        <div v-if="loadingMemosConfig" class="notice">正在加载配置...</div>

        <form v-else class="stack" @submit.prevent="saveMemosConfig(false)">
          <div v-if="memosConfig" class="card-subtle stack" style="gap: 0.3rem">
            <div class="row">
              <span class="notice">当前来源：</span>
              <span
                class="badge"
                :class="memosConfig.source === 'none' ? 'badge-muted' : 'badge-ok'"
              >
                {{
                  memosConfig.source === "db"
                    ? "后台加密配置"
                    : memosConfig.source === "env"
                      ? "Worker 环境变量"
                      : "未配置"
                }}
              </span>
              <span v-if="memosConfig.memosTokenHint" class="notice">
                当前 Token：<code>{{ memosConfig.memosTokenHint }}</code>
              </span>
            </div>
            <div v-if="memosConfig.warning" class="warn-box">{{ memosConfig.warning }}</div>
          </div>

          <label class="field">
            <span>Memos 根地址（不要加 /api/v1）</span>
            <input
              v-model="memosBaseUrlInput"
              placeholder="例如 https://memos.example.com"
            />
          </label>

          <label class="field">
            <span>Memos Access Token（留空则保持当前 Token 不变）</span>
            <input
              v-model="memosTokenInput"
              type="password"
              autocomplete="off"
              placeholder="粘贴 Memos 后台生成的 Access Token（无需 Bearer 前缀）"
            />
          </label>

          <div class="actions-row">
            <button class="button" type="submit" :disabled="savingMemosConfig">
              {{ savingMemosConfig ? "保存中..." : "保存配置" }}
            </button>
            <button
              class="button button-ghost"
              type="button"
              :disabled="testingMemos"
              @click="testMemosConfig"
            >
              {{ testingMemos ? "测试中..." : "测试连通" }}
            </button>
            <button
              v-if="memosConfig?.source === 'db' && memosConfig?.memosTokenConfigured"
              class="button button-warn"
              type="button"
              :disabled="savingMemosConfig"
              @click="saveMemosConfig(true)"
            >
              清除后台 Token
            </button>
            <button
              class="button button-ghost"
              type="button"
              @click="showMemosModal = false"
            >
              关闭
            </button>
          </div>
        </form>
      </div>
    </div>
  </div>
</template>
