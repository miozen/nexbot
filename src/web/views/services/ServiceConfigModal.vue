<script setup lang="ts">
import { computed, ref, watch } from "vue";
import {
  type AllowedLocationKind,
  type AppPurposeTemplate,
} from "@shared/appCatalog";
import { apiRequest } from "../../api/client";
import NexBridgeMemosPanel from "./NexBridgeMemosPanel.vue";
import {
  ACTION_OPTIONS,
  chatTypeLabel,
  kindLabel,
  type ChatOption,
  type ServiceItem,
} from "./types";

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

interface DraftBindingRow {
  routeKey: string;
  chatOptionId: string;
  direction?: "outbound" | "inbound" | "bidirectional";
  templatePrefix?: string;
  isCustom?: boolean;
  persisted: boolean;
}

const props = defineProps<{
  service: ServiceItem;
  businessChats: ChatOption[];
}>();

const emit = defineEmits<{
  notify: [kind: "ok" | "warn" | "err", message: string];
  close: [];
  saved: [];
  requestRotate: [svc: ServiceItem];
}>();

const configTab = ref<"purposes" | "basic" | "security" | "memos">("purposes");
const appBindings = ref<AppBindingsPayload | null>(null);
const loadingBindings = ref(false);
const busy = ref(false);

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

// Edit basic fields inside Tab 2
const editName = ref("");
const editKind = ref<"http" | "service_binding" | "builtin">("http");
const editEndpoint = ref("");
const editBinding = ref("");
const editActions = ref<string[]>([]);
const editRoutesText = ref("*");
const showEditAdvanced = ref(false);

// Group/channel test confirmation dialog
const pendingTestConfirm = ref<{
  routeKey: string;
  label: string;
  targetDesc: string;
} | null>(null);

const fixedTemplates = computed(
  () => appBindings.value?.templates.filter((t) => !t.repeatable) ?? [],
);

const repeatableTemplates = computed(
  () => appBindings.value?.templates.filter((t) => t.repeatable) ?? [],
);

function filteredChatsFor(allowed?: AllowedLocationKind[]): ChatOption[] {
  if (!allowed || allowed.length === 0) return props.businessChats;
  return props.businessChats.filter((c) =>
    allowed.includes(c.chat_type as AllowedLocationKind),
  );
}

function chatDisplayName(c: ChatOption): string {
  return `[${chatTypeLabel(c.chat_type)}] ${c.topic_title || c.title || c.chat_id}`;
}

function chatLabelByOptionId(optionId: string, fallback: string): string {
  const hit = props.businessChats.find((c) => c.id === optionId);
  if (hit) return hit.topic_title || hit.title || hit.chat_id;
  return fallback;
}

function bindingByRouteKey(routeKey: string): AppBindingItem | undefined {
  return appBindings.value?.bindings.find((b) => b.routeKey === routeKey);
}

function draftRowsForRepeatable(prefix: string): DraftBindingRow[] {
  return draftRepeatableRows.value.filter((r) => r.templatePrefix === prefix);
}

function toggleEditAction(actionValue: string): void {
  if (editActions.value.includes(actionValue)) {
    editActions.value = editActions.value.filter((a) => a !== actionValue);
  } else {
    editActions.value = [...editActions.value, actionValue];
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
      const hit = props.businessChats.find(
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

function syncFromService(svc: ServiceItem): void {
  editName.value = svc.displayName;
  editKind.value = svc.kind;
  editEndpoint.value = svc.endpointUrl ?? "";
  editBinding.value = svc.bindingName ?? "";
  editActions.value = [...svc.allowedActions];
  editRoutesText.value = svc.allowedRouteKeys.join(", ");
  showEditAdvanced.value = false;
  void loadAppBindings(svc.serviceKey);
}

watch(
  () => props.service,
  (svc, prev) => {
    if (!prev || svc.serviceKey !== prev.serviceKey) {
      configTab.value = "purposes";
    }
    syncFromService(svc);
  },
  { immediate: true },
);

function clearFixedSlot(routeKey: string): void {
  slotSelections.value[routeKey] = "";
  if (bindingByRouteKey(routeKey) && !removedRouteKeys.value.includes(routeKey)) {
    removedRouteKeys.value = [...removedRouteKeys.value, routeKey];
  }
}

function stageRepeatableBinding(tpl: AppPurposeTemplate): void {
  const chatOptionId = repeatableChatPick.value[tpl.routeKey] ?? "";
  const hit = props.businessChats.find((c) => c.id === chatOptionId);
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
  if (!appBindings.value) return;
  const serviceKey = props.service.serviceKey;
  busy.value = true;

  try {
    let savedCount = 0;
    let deletedCount = 0;
    let addedScope = false;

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

    for (const tpl of fixedTemplates.value) {
      const optId = slotSelections.value[tpl.routeKey] || "";
      const initialId = initialSlotSelections.value[tpl.routeKey] || "";
      if (!optId) continue;
      if (optId === initialId && bindingByRouteKey(tpl.routeKey)) continue;
      const hit = props.businessChats.find((c) => c.id === optId);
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

    const allDynamicRows = [...draftRepeatableRows.value, ...draftCustomRows.value];
    for (const row of allDynamicRows) {
      const optId = slotSelections.value[row.routeKey] || row.chatOptionId;
      const initialId = initialSlotSelections.value[row.routeKey] || "";
      if (row.persisted && optId === initialId) continue;
      const hit = props.businessChats.find((c) => c.id === optId);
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
    emit("saved");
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
  const chat = props.businessChats.find(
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
  pendingTestConfirm.value = null;
  busy.value = true;
  try {
    const res = await apiRequest<{ mode: string; message: string }>(
      `/api/v1/apps/${encodeURIComponent(props.service.serviceKey)}/bindings/${encodeURIComponent(routeKey)}/test`,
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
    emit("saved");
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "创建话题失败");
  } finally {
    creatingTopic.value = false;
  }
}

async function saveBasicConfig(): Promise<void> {
  busy.value = true;
  const routeKeys = editRoutesText.value
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

  try {
    await apiRequest(`/api/v1/services/${props.service.serviceKey}`, {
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
    emit("saved");
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "保存失败");
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="modal-backdrop" @click.self="emit('close')">
    <div class="modal-dialog modal-dialog-wide stack">
      <div class="stack" style="gap: 0.25rem">
        <h3 class="section-title">{{ service.displayName }} · 应用配置</h3>
        <p class="notice">
          应用标识：<code>{{ service.serviceKey }}</code> · {{ kindLabel(service.kind) }}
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
          v-if="service.kind !== 'builtin'"
          class="tab"
          :class="{ active: configTab === 'security' }"
          type="button"
          @click="configTab = 'security'"
        >
          安全与凭据
        </button>
        <button
          v-if="service.serviceKey === 'nexbridge_builtin'"
          class="tab"
          :class="{ active: configTab === 'memos' }"
          type="button"
          @click="configTab = 'memos'"
        >
          Memos 接口
        </button>
      </div>

      <!-- Tab 1: Purposes & Location Bindings -->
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
          <button class="button button-ghost" type="button" @click="emit('close')">取消</button>
          <button class="button" type="button" :disabled="busy" @click="saveAllPurposes">保存</button>
        </div>
      </template>

      <!-- Tab 2: Basic Settings -->
      <template v-else-if="configTab === 'basic'">
        <form class="stack" @submit.prevent="saveBasicConfig">
          <label class="field">
            <span>应用名称</span>
            <input v-model="editName" required placeholder="例如 NexSub 订阅管理" />
          </label>

          <label v-if="editKind === 'http'" class="field">
            <span>应用回调地址（可选，统一格式 https://业务域名/api/v1/nexbot）</span>
            <input v-model="editEndpoint" placeholder="例如 https://业务域名/api/v1/nexbot（仅发通知可留空）" />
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
            <button class="button button-ghost" type="button" @click="emit('close')">取消</button>
            <button class="button" type="submit" :disabled="busy">保存</button>
          </div>
        </form>
      </template>

      <!-- Tab 3: Security & Credentials -->
      <template v-else-if="configTab === 'security'">
        <div class="card-subtle stack">
          <strong style="font-size: 0.9rem">接入凭据与令牌轮换</strong>
          <p class="notice">
            应用标识（<code>X-NexBot-Service</code>）：<code>{{ service.serviceKey }}</code>
          </p>
          <p class="notice">
            API Token 在创建时仅明文展示一次，后端仅存不可逆哈希。若外部应用密钥疑似泄露或需要重置，可点击下方按钮轮换新令牌。
          </p>
          <div>
            <button
              class="button button-warn"
              type="button"
              :disabled="busy"
              @click="emit('requestRotate', service)"
            >
              轮换接入令牌
            </button>
          </div>
        </div>

        <div class="modal-footer">
          <button class="button button-ghost" type="button" @click="emit('close')">关闭</button>
        </div>
      </template>

      <!-- Tab 4: NexBridge Memos Config (Built-in Module Extension Panel) -->
      <NexBridgeMemosPanel
        v-else-if="configTab === 'memos'"
        @notify="(k, m) => emit('notify', k, m)"
        @close="emit('close')"
      />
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
</template>
