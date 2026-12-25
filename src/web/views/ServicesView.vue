<script setup lang="ts">
import { onMounted, ref } from "vue";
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
const showModal = ref(false);
const editingService = ref<ServiceItem | null>(null);

const key = ref("");
const name = ref("");
const kind = ref<"http" | "service_binding" | "builtin">("http");
const endpoint = ref("");
const binding = ref("");
const selectedActions = ref<string[]>([
  "send",
  "edit",
  "pin",
  "media_read",
  "media_write",
  "callback_handle",
]);
const routesText = ref("*");
const oneTimeSecrets = ref<{ apiToken: string; callbackSecret?: string } | null>(null);
const busy = ref(false);

function kindLabel(k: ServiceItem["kind"]): string {
  if (k === "builtin") return "内置模块";
  if (k === "service_binding") return "Worker 直连";
  return "HTTP 回调";
}

function formatActions(actions: string[]): string {
  if (!actions.length) return "无";
  const labelMap = new Map(ACTION_OPTIONS.map((o) => [o.value, o.label]));
  return actions.map((a) => labelMap.get(a) ?? a).join("、");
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
  showModal.value = true;
}

async function load(): Promise<void> {
  try {
    const res = await apiRequest<{ services: ServiceItem[] }>("/api/v1/services");
    services.value = res.services;
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "加载应用列表失败");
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

    const res = await apiRequest<{ apiToken: string; callbackSecret: string }>(
      "/api/v1/services",
      {
        method: "POST",
        body: {
          serviceKey: key.value,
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

onMounted(() => {
  void load();
});
</script>

<template>
  <div class="stack">
    <header class="card-header">
      <div>
        <h2 class="title">应用</h2>
        <p class="subtitle">管理已接入的内置模块与外部应用（如 NexBridge、NexSub）及其调用权限与凭证</p>
      </div>
      <button class="button" type="button" @click="openCreateModal">+ 接入应用</button>
    </header>

    <div v-if="oneTimeSecrets" class="ok-box stack">
      <strong>一次性接入密钥（仅展示一次，关闭后无法再查看明文）：</strong>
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
              <th>允许的消息去向</th>
              <th>状态</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="s in services" :key="s.id">
              <td>
                <strong>{{ s.displayName }}</strong><br />
                <span class="notice">标识：<code>{{ s.serviceKey }}</code></span>
              </td>
              <td>
                <span class="badge badge-muted">{{ kindLabel(s.kind) }}</span><br />
                <span class="notice">{{ s.bindingName || s.endpointUrl || "网关内置运行" }}</span>
              </td>
              <td>{{ formatActions(s.allowedActions) }}</td>
              <td><code>{{ s.allowedRouteKeys.join(", ") || "全部 (*)" }}</code></td>
              <td>
                <span class="badge" :class="s.isEnabled ? 'badge-ok' : 'badge-err'">
                  {{ s.isEnabled ? "启用" : "停用" }}
                </span>
              </td>
              <td>
                <div class="actions-row">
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

    <div v-if="showModal" class="modal-backdrop" @click.self="showModal = false">
      <div class="modal-dialog stack">
        <h3 class="section-title">{{ editingService ? "编辑应用配置" : "接入新应用" }}</h3>
        <form class="stack" @submit.prevent="submitService">
          <div class="form-grid">
            <label class="field">
              <span>应用标识（英文键名）</span>
              <input
                v-model="key"
                required
                :disabled="Boolean(editingService)"
                placeholder="例如 nexsub"
              />
            </label>
            <label class="field">
              <span>显示名称</span>
              <input v-model="name" required placeholder="例如 NexSub 合租管理" />
            </label>
          </div>
          <div class="form-grid">
            <label class="field">
              <span>连接方式</span>
              <select v-model="kind" :disabled="Boolean(editingService)">
                <option value="http">HTTP 回调（外部服务）</option>
                <option value="service_binding">Cloudflare Worker 直连</option>
                <option value="builtin">网关内置模块</option>
              </select>
            </label>
            <label v-if="kind === 'service_binding'" class="field">
              <span>Worker Binding 名称</span>
              <input v-model="binding" placeholder="例如 NEXSUB_SERVICE" />
            </label>
            <label v-else-if="kind === 'http'" class="field">
              <span>应用回调地址（Endpoint URL，可选）</span>
              <input v-model="endpoint" placeholder="https://nexsub.example.com/api/v1/nexbot/inbound" />
            </label>
          </div>

          <div class="field">
            <span>允许的能力范围</span>
            <div class="row" style="flex-wrap: wrap; gap: 0.75rem; margin-top: 0.25rem">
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
            <span>允许使用的消息去向标识（逗号分隔，填 * 表示不限制）</span>
            <input v-model="routesText" placeholder="例如 * 或 nexsub.admin.dm, nexsub.group.*" />
          </label>
          <div class="actions-row">
            <button class="button" type="submit" :disabled="busy">
              {{ editingService ? "保存修改" : "创建并签发令牌" }}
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
