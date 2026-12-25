<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import {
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

interface NexBridgeMemosConfigView {
  memosBaseUrl: string;
  memosTokenConfigured: boolean;
  memosTokenHint: string | null;
  source: "db" | "env" | "none";
  warning: string | null;
}

interface DraftBindingRow {
  routeKey: string;
  chatOptionId: string;
  direction?: "outbound" | "inbound" | "bidirectional";
  templatePrefix?: string;
  isCustom?: boolean;
  persisted: boolean;
}

const ACTION_OPTIONS: Array<{ value: string; label: string }> = [
  { value: "send", label: "发送消息" },
  { value: "edit", label: "编辑消息" },
  { value: "pin", label: "置顶消息" },
  { value: "media_read", label: "读取媒体" },
  { value: "media_write", label: "上传媒体" },
  { value: "callback_handle", label: "处理按钮回调" },
];

const APP_PRESETS = [
  { key: "nexsub", name: "NexSub 订阅管理" },
  { key: "nexpos", name: "NexPOS 收银系统" },
  { key: "nexvia", name: "NexVia 路由系统" },
];

const emit = defineEmits<{
  notify: [kind: "ok" | "warn" | "err", message: string];
}>();

const services = ref<ServiceItem[]>([]);
const chatOptions = ref<ChatOption[]>([]);

// Create new app modal
const showCreateModal = ref(false);
const key = ref("");
const name = ref("");
const kind = ref<"http" | "service_binding" | "builtin">("http");
const endpoint = ref("");
const binding = ref("");
const showAdvancedAppOptions = ref(false);
const selectedActions = ref<string[]>([
  "send",
  "edit",
  "pin",
  "media_read",
  "media_write",
  "callback_handle",
]);
const routesText = ref("*");

// Unified Config Modal (Tabs: purposes | basic | security | memos)
const configuringService = ref<ServiceItem | null>(null);
const configTab = ref<"purposes" | "basic" | "security" | "memos">("purposes");
const appBindings = ref<AppBindingsPayload | null>(null);
const loadingBindings = ref(false);

// Draft state for batch-saving purposes in Tab 1
const slotSelections = ref<Record<string, string>>({});
const initialSlotSelections = ref<Record<string, string>>({});
const draftRepeatableRows = ref<DraftBindingRow[]>([]);
const draftCustomRows = ref<DraftBindingRow[]>([]);
const removedRouteKeys = ref<string[]>([]);

const repeatableChatPick = ref<Record<string, string>>({});
const inlineTopicName = ref("");
const creatingTopic = ref(false);
const customRouteKey = ref("");
const customChatPick = ref("");
const customDirection = ref<"outbound" | "inbound" | "bidirectional">("outbound");

// Edit basic fields inside Config Modal Tab 2
const editName = ref("");
const editKind = ref<"http" | "service_binding" | "builtin">("http");
const editEndpoint = ref("");
const editBinding = ref("");
const editActions = ref<string[]>([]);
const editRoutesText = ref("*");
const showEditAdvanced = ref(false);

// NexBridge Memos config tab state
const loadingMemosConfig = ref(false);
const savingMemosConfig = ref(false);
const testingMemos = ref(false);
const memosConfig = ref<NexBridgeMemosConfigView | null>(null);
const memosBaseUrlInput = ref("");
const memosTokenInput = ref("");

// Secondary confirmation modals
const pendingTestConfirm = ref<{ routeKey: string; label: string; targetDesc: string } | null>(null);
const pendingDeleteService = ref<ServiceItem | null>(null);
const pendingRotateService = ref<ServiceItem | null>(null);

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

function kindLabel(k: ServiceItem["kind"]): string {
  if (k === "builtin") return "内置模块";
  if (k === "service_binding") return "Worker 直连";
  return "HTTP 接口";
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

function chatLabelByOptionId(optionId: string, fallback: string): string {
  const hit = businessChats.value.find((c) => c.id === optionId);
  if (hit) return hit.topic_title || hit.title || hit.chat_id;
  return fallback;
}

function bindingByRouteKey(routeKey: string): AppBindingItem | undefined {
  return appBindings.value?.bindings.find((b) => b.routeKey === routeKey);
}

function draftRowsForRepeatable(prefix: string): DraftBindingRow[] {
  return draftRepeatableRows.value.filter((r) => r.templatePrefix === prefix);
}

function applyAppPreset(preset: { key: string; name: string }): void {
  key.value = preset.key;
  name.value = preset.name;
}

function toggleCreateAction(actionValue: string): void {
  if (selectedActions.value.includes(actionValue)) {
    selectedActions.value = selectedActions.value.filter((a) => a !== actionValue);
  } else {
    selectedActions.value = [...selectedActions.value, actionValue];
  }
}

function toggleEditAction(actionValue: string): void {
  if (editActions.value.includes(actionValue)) {
    editActions.value = editActions.value.filter((a) => a !== actionValue);
  } else {
    editActions.value = [...editActions.value, actionValue];
  }
}

function openCreateModal(): void {
  key.value = "";
  name.value = "";
  kind.value = "http";
  endpoint.value = "";
  binding.value = "";
  showAdvancedAppOptions.value = false;
  selectedActions.value = [
    "send",
    "edit",
    "pin",
    "media_read",
    "media_write",
    "callback_handle",
  ];
  routesText.value = "*";
  showCreateModal.value = true;
}

function closeConfigModal(): void {
  configuringService.value = null;
  appBindings.value = null;
  memosConfig.value = null;
}

async function openConfigModal(svc: ServiceItem): Promise<void> {
  configuringService.value = svc;
  configTab.value = "purposes";
  editName.value = svc.displayName;
  editKind.value = svc.kind;
  editEndpoint.value = svc.endpointUrl ?? "";
  editBinding.value = svc.bindingName ?? "";
  editActions.value = [...svc.allowedActions];
  editRoutesText.value = svc.allowedRouteKeys.join(", ");
  showEditAdvanced.value = false;

  await loadAppBindings(svc.serviceKey);
  if (svc.serviceKey === "nexbridge_builtin") {
    void loadMemosConfig();
  }
}

async function load(): Promise<void> {
  try {
    const [sRes, cRes] = await Promise.all([
      apiRequest<{ services: ServiceItem[] }>("/api/v1/services"),
      apiRequest<{ chats: ChatOption[] }>("/api/v1/chats"),
    ]);
    services.value = sRes.services;
    chatOptions.value = cRes.chats;
    if (configuringService.value) {
      const refreshed = sRes.services.find(
        (s) => s.serviceKey === configuringService.value?.serviceKey,
      );
      if (refreshed) {
        configuringService.value = refreshed;
        await loadAppBindings(refreshed.serviceKey);
      } else {
        closeConfigModal();
      }
    }
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "加载应用列表失败");
  }
}

async function loadAppBindings(serviceKey: string): Promise<void> {
  loadingBindings.value = true;
  try {
    const payload = await apiRequest<AppBindingsPayload>(
      `/api/v1/apps/${encodeURIComponent(serviceKey)}/bindings`,
    );
    appBindings.value = payload;

    const nextSel: Record<string, string> = {};
    const repRows: DraftBindingRow[] = [];
    const custRows: DraftBindingRow[] = [];

    for (const b of payload.bindings) {
      const hit = businessChats.value.find(
        (c) =>
          c.chat_id === b.targetChatId &&
          (c.topic_id ?? null) === (b.targetTopicId ?? null),
      );
      const optionId = hit?.id ?? "";
      nextSel[b.routeKey] = optionId;

      if (b.isCustom) {
        custRows.push({
          routeKey: b.routeKey,
          chatOptionId: optionId,
          direction: b.direction,
          isCustom: true,
          persisted: true,
        });
      } else {
        const matchedTpl = payload.templates.find(
          (t) => t.repeatable && t.routeKey === b.matchedTemplateKey,
        );
        if (matchedTpl) {
          repRows.push({
            routeKey: b.routeKey,
            chatOptionId: optionId,
            templatePrefix: matchedTpl.routeKey,
            persisted: true,
          });
        }
      }
    }

    slotSelections.value = { ...nextSel };
    initialSlotSelections.value = { ...nextSel };
    draftRepeatableRows.value = repRows;
    draftCustomRows.value = custRows;
    removedRouteKeys.value = [];
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "加载应用用途失败");
  } finally {
    loadingBindings.value = false;
  }
}

async function loadMemosConfig(): Promise<void> {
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

function clearFixedSlot(routeKey: string): void {
  slotSelections.value[routeKey] = "";
  if (bindingByRouteKey(routeKey) && !removedRouteKeys.value.includes(routeKey)) {
    removedRouteKeys.value = [...removedRouteKeys.value, routeKey];
  }
}

function stageRepeatableBinding(tpl: AppPurposeTemplate): void {
  const chatOptionId = repeatableChatPick.value[tpl.routeKey] ?? "";
  const hit = businessChats.value.find((c) => c.id === chatOptionId);
  if (!hit) {
    emit("notify", "warn", "请先选择要添加的群组或话题。");
    return;
  }
  const cleanChat = hit.chat_id.replace(/[^0-9a-z]/gi, "");
  const cleanTopic = hit.topic_id ? `_t${hit.topic_id.replace(/[^0-9a-z]/gi, "")}` : "";
  const autoSuffix = `c${cleanChat}${cleanTopic}`.slice(0, 32).toLowerCase();
  const routeKey = `${tpl.routeKey}${autoSuffix}`;

  if (draftRepeatableRows.value.some((r) => r.routeKey === routeKey)) {
    emit("notify", "warn", "该群组已在列表中。");
    return;
  }

  removedRouteKeys.value = removedRouteKeys.value.filter((k) => k !== routeKey);
  draftRepeatableRows.value = [
    ...draftRepeatableRows.value,
    {
      routeKey,
      chatOptionId,
      templatePrefix: tpl.routeKey,
      persisted: Boolean(bindingByRouteKey(routeKey)),
    },
  ];
  slotSelections.value[routeKey] = chatOptionId;
  repeatableChatPick.value[tpl.routeKey] = "";
}

function removeRepeatableDraft(routeKey: string): void {
  draftRepeatableRows.value = draftRepeatableRows.value.filter((r) => r.routeKey !== routeKey);
  if (bindingByRouteKey(routeKey) && !removedRouteKeys.value.includes(routeKey)) {
    removedRouteKeys.value = [...removedRouteKeys.value, routeKey];
  }
}

function stageCustomBinding(): void {
  const rk = customRouteKey.value.trim();
  if (!rk) {
    emit("notify", "warn", "请填写用途标识。");
    return;
  }
  if (!customChatPick.value) {
    emit("notify", "warn", "请先选择一个收发位置。");
    return;
  }
  if (draftCustomRows.value.some((r) => r.routeKey === rk)) {
    emit("notify", "warn", "该用途标识已在列表中。");
    return;
  }
  removedRouteKeys.value = removedRouteKeys.value.filter((k) => k !== rk);
  draftCustomRows.value = [
    ...draftCustomRows.value,
    {
      routeKey: rk,
      chatOptionId: customChatPick.value,
      direction: customDirection.value,
      isCustom: true,
      persisted: Boolean(bindingByRouteKey(rk)),
    },
  ];
  slotSelections.value[rk] = customChatPick.value;
  customRouteKey.value = "";
  customChatPick.value = "";
}

function removeCustomDraft(routeKey: string): void {
  draftCustomRows.value = draftCustomRows.value.filter((r) => r.routeKey !== routeKey);
  if (bindingByRouteKey(routeKey) && !removedRouteKeys.value.includes(routeKey)) {
    removedRouteKeys.value = [...removedRouteKeys.value, routeKey];
  }
}

async function saveAllPurposes(): Promise<void> {
  if (!configuringService.value || !appBindings.value) return;
  const serviceKey = configuringService.value.serviceKey;
  busy.value = true;

  try {
    let savedCount = 0;
    let deletedCount = 0;
    let addedScope = false;

    // 1. Delete removed bindings
    for (const rk of removedRouteKeys.value) {
      const stillSelectedFixed =
        fixedTemplates.value.some((t) => t.routeKey === rk) &&
        Boolean(slotSelections.value[rk]);
      if (stillSelectedFixed) continue;
      await apiRequest(
        `/api/v1/apps/${encodeURIComponent(serviceKey)}/bindings/${encodeURIComponent(rk)}`,
        { method: "DELETE" },
      );
      deletedCount += 1;
    }

    // 2. Save fixed templates that have a selected location and changed (or are new)
    for (const tpl of fixedTemplates.value) {
      const optId = slotSelections.value[tpl.routeKey] || "";
      const initialId = initialSlotSelections.value[tpl.routeKey] || "";
      if (!optId) continue;
      if (optId === initialId && bindingByRouteKey(tpl.routeKey)) continue;
      const hit = businessChats.value.find((c) => c.id === optId);
      if (!hit) continue;
      const res = await apiRequest<{ addedToAllowedRouteKeys: boolean }>(
        `/api/v1/apps/${encodeURIComponent(serviceKey)}/bindings/${encodeURIComponent(tpl.routeKey)}`,
        {
          method: "PUT",
          body: {
            targetChatId: hit.chat_id,
            targetTopicId: hit.topic_id ?? null,
          },
        },
      );
      if (res.addedToAllowedRouteKeys) addedScope = true;
      savedCount += 1;
    }

    // 3. Save repeatable & custom draft rows that are new or changed
    const allDynamicRows = [...draftRepeatableRows.value, ...draftCustomRows.value];
    for (const row of allDynamicRows) {
      const optId = slotSelections.value[row.routeKey] || row.chatOptionId;
      const initialId = initialSlotSelections.value[row.routeKey] || "";
      if (row.persisted && optId === initialId) continue;
      const hit = businessChats.value.find((c) => c.id === optId);
      if (!hit) continue;
      const res = await apiRequest<{ addedToAllowedRouteKeys: boolean }>(
        `/api/v1/apps/${encodeURIComponent(serviceKey)}/bindings/${encodeURIComponent(row.routeKey)}`,
        {
          method: "PUT",
          body: {
            targetChatId: hit.chat_id,
            targetTopicId: hit.topic_id ?? null,
            ...(row.direction ? { direction: row.direction } : {}),
          },
        },
      );
      if (res.addedToAllowedRouteKeys) addedScope = true;
      savedCount += 1;
    }

    if (savedCount === 0 && deletedCount === 0) {
      emit("notify", "ok", "当前没有需要保存的更改。");
    } else {
      emit(
        "notify",
        "ok",
        addedScope
          ? "已保存用途配置，并自动更新了应用允许范围。"
          : "已保存用途配置。",
      );
    }
    await load();
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "保存用途配置失败");
  } finally {
    busy.value = false;
  }
}

function requestTestBinding(routeKey: string, label: string): void {
  const b = bindingByRouteKey(routeKey);
  if (!b) {
    emit("notify", "warn", "请先点击右下角「保存」后再测试。");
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
  if (!configuringService.value) return;
  pendingTestConfirm.value = null;
  busy.value = true;
  try {
    const res = await apiRequest<{ mode: string; message: string }>(
      `/api/v1/apps/${encodeURIComponent(configuringService.value.serviceKey)}/bindings/${encodeURIComponent(routeKey)}/test`,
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

async function createService(): Promise<void> {
  busy.value = true;
  const routeKeys = routesText.value
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

  try {
    const res = await apiRequest<{
      service: { serviceKey: string };
      apiToken: string;
      callbackSecret: string;
    }>("/api/v1/services", {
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
    });
    showCreateModal.value = false;
    oneTimeSecrets.value = {
      serviceKey: res.service.serviceKey,
      apiToken: res.apiToken,
      callbackSecret: res.callbackSecret,
    };
    emit("notify", "ok", "应用已接入，请立即复制一次性凭据。");
    await load();
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "接入应用失败");
  } finally {
    busy.value = false;
  }
}

async function saveBasicConfig(): Promise<void> {
  if (!configuringService.value) return;
  busy.value = true;
  const routeKeys = editRoutesText.value
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

  try {
    await apiRequest(`/api/v1/services/${configuringService.value.serviceKey}`, {
      method: "PATCH",
      body: {
        displayName: editName.value,
        endpointUrl: editKind.value === "http" ? editEndpoint.value || null : null,
        bindingName: editKind.value === "service_binding" ? editBinding.value || null : null,
        allowedActions: editActions.value,
        allowedRouteKeys: routeKeys,
      },
    });
    emit("notify", "ok", "已保存基本设置。");
    await load();
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "保存失败");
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

async function executeRotateToken(): Promise<void> {
  const svc = pendingRotateService.value;
  if (!svc) return;
  pendingRotateService.value = null;
  busy.value = true;
  try {
    const res = await apiRequest<{ apiToken: string }>(
      `/api/v1/services/${svc.serviceKey}/rotate-token`,
      { method: "POST" },
    );
    oneTimeSecrets.value = {
      serviceKey: svc.serviceKey,
      apiToken: res.apiToken,
    };
    closeConfigModal();
    emit("notify", "warn", `已轮换 ${svc.displayName} 的接入令牌，旧令牌立即失效，请复制上方新令牌。`);
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "轮换令牌失败");
  } finally {
    busy.value = false;
  }
}

async function executeDeleteService(): Promise<void> {
  const svc = pendingDeleteService.value;
  if (!svc) return;
  pendingDeleteService.value = null;
  busy.value = true;
  try {
    const res = await apiRequest<{ removedRoutesCount: number }>(
      `/api/v1/services/${encodeURIComponent(svc.serviceKey)}`,
      { method: "DELETE" },
    );
    if (configuringService.value?.serviceKey === svc.serviceKey) {
      closeConfigModal();
    }
    emit(
      "notify",
      "ok",
      `已删除应用「${svc.displayName}」${res.removedRoutesCount > 0 ? `并清理 ${res.removedRoutesCount} 条消息去向` : ""}。`,
    );
    await load();
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "删除应用失败");
  } finally {
    busy.value = false;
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

async function copyText(val: string, label: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(val);
    emit("notify", "ok", `已复制${label}`);
  } catch {
    emit("notify", "warn", `浏览器限制自动复制，请手动复制：${val}`);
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
        <p class="subtitle">在这里接入应用、统一配置收发位置与参数并一键测试连通性</p>
      </div>
      <button class="button" type="button" @click="openCreateModal">+ 接入应用</button>
    </header>

    <div v-if="oneTimeSecrets" class="ok-box stack">
      <strong>一次性接入凭据（仅展示一次，请复制到外部应用配置中）：</strong>
      <div v-if="oneTimeSecrets.serviceKey" class="row" style="gap: 0.35rem">
        <span>应用标识（X-NexBot-Service）：</span>
        <code>{{ oneTimeSecrets.serviceKey }}</code>
        <button
          class="button button-ghost button-sm"
          type="button"
          title="复制"
          aria-label="复制应用标识"
          style="padding: 0.18rem 0.32rem"
          @click="copyText(oneTimeSecrets.serviceKey!, '应用标识')"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
          </svg>
        </button>
      </div>
      <div class="row" style="gap: 0.35rem">
        <span>应用令牌（API Token）：</span>
        <code>{{ oneTimeSecrets.apiToken }}</code>
        <button
          class="button button-ghost button-sm"
          type="button"
          title="复制"
          aria-label="复制应用令牌"
          style="padding: 0.18rem 0.32rem"
          @click="copyText(oneTimeSecrets.apiToken, '应用令牌')"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
          </svg>
        </button>
      </div>
      <div v-if="oneTimeSecrets.callbackSecret" class="row" style="gap: 0.35rem">
        <span>回调签名密钥（Callback Secret）：</span>
        <code>{{ oneTimeSecrets.callbackSecret }}</code>
        <button
          class="button button-ghost button-sm"
          type="button"
          title="复制"
          aria-label="复制回调签名密钥"
          style="padding: 0.18rem 0.32rem"
          @click="copyText(oneTimeSecrets.callbackSecret!, '回调签名密钥')"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
          </svg>
        </button>
      </div>
      <div>
        <button class="button button-ghost button-sm" type="button" @click="oneTimeSecrets = null">
          关闭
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
                    @click="openConfigModal(s)"
                  >
                    配置
                  </button>
                  <button
                    class="button button-warn button-sm"
                    type="button"
                    @click="toggleEnable(s)"
                  >
                    {{ s.isEnabled ? "停用" : "启用" }}
                  </button>
                  <button
                    v-if="s.kind !== 'builtin'"
                    class="button button-danger button-sm"
                    type="button"
                    @click="pendingDeleteService = s"
                  >
                    删除
                  </button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- Unified Tabbed App Configuration Modal -->
    <div
      v-if="configuringService"
      class="modal-backdrop"
      @click.self="closeConfigModal"
    >
      <div class="modal-dialog modal-dialog-wide stack">
        <div class="stack" style="gap: 0.25rem">
          <h3 class="section-title">{{ configuringService.displayName }} · 应用配置</h3>
          <p class="notice">
            应用标识：<code>{{ configuringService.serviceKey }}</code> · {{ kindLabel(configuringService.kind) }}
          </p>
        </div>

        <div class="tabs">
          <button
            class="tab"
            :class="{ active: configTab === 'purposes' }"
            type="button"
            @click="configTab = 'purposes'"
          >
            用途与位置
          </button>
          <button
            class="tab"
            :class="{ active: configTab === 'basic' }"
            type="button"
            @click="configTab = 'basic'"
          >
            基本设置
          </button>
          <button
            v-if="configuringService.kind !== 'builtin'"
            class="tab"
            :class="{ active: configTab === 'security' }"
            type="button"
            @click="configTab = 'security'"
          >
            安全与凭据
          </button>
          <button
            v-if="configuringService.serviceKey === 'nexbridge_builtin'"
            class="tab"
            :class="{ active: configTab === 'memos' }"
            type="button"
            @click="configTab = 'memos'"
          >
            Memos 接口
          </button>
        </div>

        <!-- Tab 1: Purposes & Location Bindings (Batch Save at Footer) -->
        <template v-if="configTab === 'purposes'">
          <div v-if="loadingBindings || !appBindings" class="notice">正在加载用途配置...</div>
          <template v-else>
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

            <div v-if="fixedTemplates.length > 0" class="stack">
              <article v-for="tpl in fixedTemplates" :key="tpl.routeKey" class="list-item" style="flex-wrap: wrap">
                <div class="stack" style="gap: 0.25rem; flex: 1 1 200px; min-width: 0">
                  <div class="row">
                    <strong>{{ tpl.label }}</strong>
                    <span class="badge badge-muted">{{ tpl.directionHint }}</span>
                    <span v-if="tpl.required" class="badge badge-warn">必填</span>
                    <span
                      class="badge"
                      :class="
                        slotSelections[tpl.routeKey] && bindingByRouteKey(tpl.routeKey)?.ready
                          ? 'badge-ok'
                          : slotSelections[tpl.routeKey]
                            ? 'badge-warn'
                            : 'badge-muted'
                      "
                    >
                      {{
                        slotSelections[tpl.routeKey] && bindingByRouteKey(tpl.routeKey)?.ready
                          ? "已就绪"
                          : slotSelections[tpl.routeKey]
                            ? "待保存"
                            : "未绑定"
                      }}
                    </span>
                  </div>
                  <p class="notice">{{ tpl.description }}</p>
                </div>

                <div class="binding-controls">
                  <select
                    v-model="slotSelections[tpl.routeKey]"
                    class="binding-select"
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
                    v-if="bindingByRouteKey(tpl.routeKey)"
                    class="button button-ghost button-sm"
                    type="button"
                    :disabled="busy"
                    @click="requestTestBinding(tpl.routeKey, tpl.label)"
                  >
                    测试
                  </button>
                  <button
                    v-if="slotSelections[tpl.routeKey] || bindingByRouteKey(tpl.routeKey)"
                    class="button button-danger button-sm"
                    type="button"
                    :disabled="busy"
                    @click="clearFixedSlot(tpl.routeKey)"
                  >
                    移除
                  </button>
                </div>
              </article>
            </div>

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
                v-for="row in draftRowsForRepeatable(tpl.routeKey)"
                :key="row.routeKey"
                class="list-item"
                style="background: var(--surface); flex-wrap: wrap"
              >
                <div class="row" style="flex: 1 1 180px; min-width: 0">
                  <strong>{{ chatLabelByOptionId(slotSelections[row.routeKey] || row.chatOptionId, row.routeKey) }}</strong>
                  <span
                    class="badge"
                    :class="
                      !row.persisted
                        ? 'badge-warn'
                        : bindingByRouteKey(row.routeKey)?.ready
                          ? 'badge-ok'
                          : 'badge-warn'
                    "
                  >
                    {{
                      !row.persisted
                        ? "待保存"
                        : bindingByRouteKey(row.routeKey)?.callbackMissing
                          ? "缺回调地址"
                          : bindingByRouteKey(row.routeKey)?.ready
                            ? "已就绪"
                            : "待保存"
                    }}
                  </span>
                </div>
                <div class="binding-controls">
                  <select
                    v-model="slotSelections[row.routeKey]"
                    class="binding-select"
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
                    v-if="row.persisted"
                    class="button button-ghost button-sm"
                    type="button"
                    :disabled="busy"
                    @click="requestTestBinding(row.routeKey, chatLabelByOptionId(row.chatOptionId, row.routeKey))"
                  >
                    测试
                  </button>
                  <button
                    class="button button-danger button-sm"
                    type="button"
                    :disabled="busy"
                    @click="removeRepeatableDraft(row.routeKey)"
                  >
                    移除
                  </button>
                </div>
              </div>

              <div class="binding-controls">
                <select
                  v-model="repeatableChatPick[tpl.routeKey]"
                  class="binding-select"
                  style="flex: 1 1 200px; width: auto"
                >
                  <option value="">-- 选择已登记的群组或话题 --</option>
                  <option
                    v-for="c in filteredChatsFor(tpl.allowedLocations)"
                    :key="c.id"
                    :value="c.id"
                  >
                    {{ chatDisplayName(c) }}
                  </option>
                </select>
                <button
                  class="button button-ghost button-sm"
                  type="button"
                  :disabled="busy || !repeatableChatPick[tpl.routeKey]"
                  @click="stageRepeatableBinding(tpl)"
                >
                  + 添加
                </button>
              </div>
            </div>

            <div v-if="draftCustomRows.length > 0 || appBindings.templates.length === 0" class="stack">
              <h4 class="section-title" style="font-size: 0.88rem">自定义用途</h4>
              <article
                v-for="row in draftCustomRows"
                :key="row.routeKey"
                class="list-item"
                style="flex-wrap: wrap"
              >
                <div class="row" style="flex: 1 1 160px; min-width: 0">
                  <code>{{ row.routeKey }}</code>
                  <span
                    class="badge"
                    :class="
                      row.persisted && bindingByRouteKey(row.routeKey)?.ready
                        ? 'badge-ok'
                        : 'badge-warn'
                    "
                  >
                    {{ row.persisted && bindingByRouteKey(row.routeKey)?.ready ? "已就绪" : "待保存" }}
                  </span>
                </div>
                <div class="binding-controls">
                  <select
                    v-model="slotSelections[row.routeKey]"
                    class="binding-select"
                  >
                    <option value="">-- 选择收发位置 --</option>
                    <option v-for="c in businessChats" :key="c.id" :value="c.id">
                      {{ chatDisplayName(c) }}
                    </option>
                  </select>
                  <button
                    v-if="row.persisted"
                    class="button button-ghost button-sm"
                    type="button"
                    :disabled="busy"
                    @click="requestTestBinding(row.routeKey, row.routeKey)"
                  >
                    测试
                  </button>
                  <button
                    class="button button-danger button-sm"
                    type="button"
                    :disabled="busy"
                    @click="removeCustomDraft(row.routeKey)"
                  >
                    移除
                  </button>
                </div>
              </article>

              <div v-if="appBindings.templates.length === 0" class="row" style="flex-wrap: wrap">
                <input
                  v-model="customRouteKey"
                  style="flex: 1 1 150px; min-width: 0; max-width: 100%; padding: 0.38rem 0.55rem; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); color: var(--text); font-size: 0.82rem"
                  placeholder="用途标识（如 muse.news）"
                />
                <select
                  v-model="customDirection"
                  style="padding: 0.38rem 0.55rem; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); color: var(--text); font-size: 0.82rem"
                >
                  <option value="outbound">发送通知</option>
                  <option value="inbound">接收消息</option>
                  <option value="bidirectional">收发都要</option>
                </select>
                <select
                  v-model="customChatPick"
                  class="binding-select"
                  style="flex: 1 1 180px; width: auto"
                >
                  <option value="">-- 选择收发位置 --</option>
                  <option v-for="c in businessChats" :key="c.id" :value="c.id">
                    {{ chatDisplayName(c) }}
                  </option>
                </select>
                <button class="button button-ghost button-sm" type="button" :disabled="busy" @click="stageCustomBinding">
                  + 添加
                </button>
              </div>
            </div>
          </template>

          <div class="modal-footer">
            <button class="button button-ghost" type="button" @click="closeConfigModal">取消</button>
            <button class="button" type="button" :disabled="busy" @click="saveAllPurposes">保存</button>
          </div>
        </template>

        <!-- Tab 2: Basic Settings ONLY -->
        <template v-else-if="configTab === 'basic'">
          <form class="stack" @submit.prevent="saveBasicConfig">
            <label class="field">
              <span>应用名称</span>
              <input v-model="editName" required placeholder="例如 NexSub 订阅管理" />
            </label>

            <label v-if="editKind === 'http'" class="field">
              <span>应用回调地址（可选，末尾不要加 /inbound）</span>
              <input v-model="editEndpoint" placeholder="仅发通知可留空；需要收消息或按钮回调时填写" />
            </label>

            <label v-if="editKind === 'service_binding'" class="field">
              <span>Worker Binding 名称</span>
              <input v-model="editBinding" placeholder="例如 NEXSUB_SERVICE" />
            </label>

            <div>
              <button
                type="button"
                class="button button-ghost button-sm"
                @click="showEditAdvanced = !showEditAdvanced"
              >
                {{ showEditAdvanced ? "收起高级权限设置" : "展开高级权限设置（能力范围与用途白名单）" }}
              </button>
            </div>

            <div v-if="showEditAdvanced" class="card-subtle stack">
              <div class="field">
                <span>允许的能力范围</span>
                <div class="checkbox-grid">
                  <label v-for="opt in ACTION_OPTIONS" :key="opt.value" class="checkbox-row">
                    <input
                      type="checkbox"
                      :checked="editActions.includes(opt.value)"
                      @change="toggleEditAction(opt.value)"
                    />
                    <span>{{ opt.label }}</span>
                  </label>
                </div>
              </div>
              <label class="field">
                <span>允许使用的用途范围（逗号分隔，* 表示不限制）</span>
                <input v-model="editRoutesText" placeholder="例如 * 或 nexsub.admin.dm" />
              </label>
            </div>

            <div class="modal-footer">
              <button class="button button-ghost" type="button" @click="closeConfigModal">取消</button>
              <button class="button" type="submit" :disabled="busy">保存</button>
            </div>
          </form>
        </template>

        <!-- Tab 3: Security & Credentials (External Apps Only) -->
        <template v-else-if="configTab === 'security'">
          <div class="card-subtle stack">
            <strong style="font-size: 0.9rem">接入凭据与令牌轮换</strong>
            <p class="notice">
              应用标识（<code>X-NexBot-Service</code>）：<code>{{ configuringService.serviceKey }}</code>
            </p>
            <p class="notice">
              API Token 在创建时仅明文展示一次，后端仅存不可逆哈希。若外部应用密钥疑似泄露或需要重置，可点击下方按钮轮换新令牌。
            </p>
            <div>
              <button
                class="button button-warn"
                type="button"
                :disabled="busy"
                @click="pendingRotateService = configuringService"
              >
                轮换接入令牌
              </button>
            </div>
          </div>

          <div class="modal-footer">
            <button class="button button-ghost" type="button" @click="closeConfigModal">关闭</button>
          </div>
        </template>

        <!-- Tab 3/4: NexBridge Memos Config -->
        <template v-else-if="configTab === 'memos'">
          <div v-if="loadingMemosConfig" class="notice">正在加载 Memos 配置...</div>
          <form v-else class="stack" @submit.prevent="saveMemosConfig(false)">
            <p class="notice">
              Token 使用加密存储于 D1；未填写时自动回退 Worker 环境变量。
            </p>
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
              <input v-model="memosBaseUrlInput" placeholder="例如 https://memos.example.com" />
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

            <div class="modal-footer">
              <button
                v-if="memosConfig?.source === 'db' && memosConfig?.memosTokenConfigured"
                class="button button-warn"
                type="button"
                style="margin-right: auto"
                :disabled="savingMemosConfig"
                @click="saveMemosConfig(true)"
              >
                清除后台 Token
              </button>
              <button
                class="button button-ghost"
                type="button"
                :disabled="testingMemos"
                @click="testMemosConfig"
              >
                {{ testingMemos ? "测试中..." : "测试连通" }}
              </button>
              <button class="button button-ghost" type="button" @click="closeConfigModal">
                取消
              </button>
              <button class="button" type="submit" :disabled="savingMemosConfig">
                {{ savingMemosConfig ? "保存中..." : "保存" }}
              </button>
            </div>
          </form>
        </template>
      </div>
    </div>

    <!-- Create New App Modal -->
    <div v-if="showCreateModal" class="modal-backdrop" @click.self="showCreateModal = false">
      <div class="modal-dialog stack">
        <h3 class="section-title">接入新应用</h3>
        <form class="stack" @submit.prevent="createService">
          <div class="stack" style="gap: 0.35rem">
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
            <input v-model="name" required placeholder="例如 NexSub 订阅管理 / NexPOS 收银系统 / Muse 每日新闻" />
          </label>

          <label v-if="kind === 'http'" class="field">
            <span>应用回调地址（可选）</span>
            <input v-model="endpoint" placeholder="仅发通知可留空；需要收消息或按钮回调时填写（末尾不加 /inbound）" />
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
                <input v-model="key" placeholder="留空由系统自动生成，如 app_a1b2c3d4" />
              </label>
              <label class="field">
                <span>连接方式</span>
                <select v-model="kind">
                  <option value="http">HTTP 接口（外部应用，推荐）</option>
                  <option value="service_binding">Cloudflare Worker 直连</option>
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
                    @change="toggleCreateAction(opt.value)"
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

          <div class="modal-footer">
            <button class="button button-ghost" type="button" @click="showCreateModal = false">
              取消
            </button>
            <button class="button" type="submit" :disabled="busy">创建</button>
          </div>
        </form>
      </div>
    </div>

    <!-- Confirm: Send test message to group/channel -->
    <div v-if="pendingTestConfirm" class="modal-backdrop" @click.self="pendingTestConfirm = null">
      <div class="modal-dialog stack">
        <h3 class="section-title">确认发送测试消息</h3>
        <p class="notice">
          即将向 <strong>{{ pendingTestConfirm.targetDesc }}</strong>（用途：{{ pendingTestConfirm.label }}）发送一条真实 Telegram 测试消息，群内成员或频道订阅者可见。确认继续吗？
        </p>
        <div class="modal-footer">
          <button class="button button-ghost" type="button" @click="pendingTestConfirm = null">
            取消
          </button>
          <button
            class="button"
            type="button"
            :disabled="busy"
            @click="executeTestBinding(pendingTestConfirm.routeKey)"
          >
            确认发送
          </button>
        </div>
      </div>
    </div>

    <!-- Confirm: Rotate API Token -->
    <div v-if="pendingRotateService" class="modal-backdrop" @click.self="pendingRotateService = null">
      <div class="modal-dialog stack">
        <h3 class="section-title">确认轮换接入令牌</h3>
        <p class="notice">
          确定要轮换应用 <strong>{{ pendingRotateService.displayName }}</strong>（<code>{{ pendingRotateService.serviceKey }}</code>）的 API Token 吗？
        </p>
        <div class="warn-box">
          轮换后原令牌会<strong>立即失效</strong>，外部应用在更新为新令牌前将无法发送消息。
        </div>
        <div class="modal-footer">
          <button class="button button-ghost" type="button" @click="pendingRotateService = null">
            取消
          </button>
          <button class="button button-warn" type="button" :disabled="busy" @click="executeRotateToken">
            确认轮换
          </button>
        </div>
      </div>
    </div>

    <!-- Confirm: Delete App -->
    <div v-if="pendingDeleteService" class="modal-backdrop" @click.self="pendingDeleteService = null">
      <div class="modal-dialog stack">
        <h3 class="section-title">确认删除应用</h3>
        <p class="notice">
          确定要删除应用 <strong>{{ pendingDeleteService.displayName }}</strong>（<code>{{ pendingDeleteService.serviceKey }}</code>）吗？
        </p>
        <div class="warn-box">
          删除后该应用的接入令牌会立即失效，并会同步清除其名下所有消息去向与旧按钮令牌；历史任务记录将保留供追溯，之后也可随时重建同名应用。
        </div>
        <div class="modal-footer">
          <button class="button button-ghost" type="button" @click="pendingDeleteService = null">
            取消
          </button>
          <button class="button button-danger" type="button" :disabled="busy" @click="executeDeleteService">
            确认删除
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
