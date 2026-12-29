<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { apiRequest } from "../api/client";
import ServiceConfigModal from "./services/ServiceConfigModal.vue";
import {
  ACTION_OPTIONS,
  kindLabel,
  type ChatOption,
  type ServiceItem,
} from "./services/types";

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

// Unified Config Modal target
const configuringService = ref<ServiceItem | null>(null);

// Secondary confirmation modals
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
      configuringService.value = refreshed ?? null;
    }
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "加载应用列表失败");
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
    configuringService.value = null;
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
      configuringService.value = null;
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
                    @click="configuringService = s"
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

    <ServiceConfigModal
      v-if="configuringService"
      :service="configuringService"
      :business-chats="businessChats"
      @notify="(k, m) => emit('notify', k, m)"
      @close="configuringService = null"
      @saved="load"
      @request-rotate="(svc) => (pendingRotateService = svc)"
    />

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
            <input v-model="endpoint" placeholder="例如 https://业务域名/api/v1/nexbot（仅发通知可留空）" />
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
