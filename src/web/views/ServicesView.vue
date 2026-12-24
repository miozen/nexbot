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

const emit = defineEmits<{
  notify: [kind: "ok" | "warn" | "err", message: string];
}>();

const services = ref<ServiceItem[]>([]);
const showModal = ref(false);
const key = ref("");
const name = ref("");
const kind = ref<"http" | "service_binding" | "builtin">("http");
const endpoint = ref("");
const binding = ref("");
const actionsText = ref("send,edit,pin,media_read,media_write,callback_handle");
const routesText = ref("*");
const oneTimeSecrets = ref<{ apiToken: string; callbackSecret?: string } | null>(null);
const busy = ref(false);

async function load(): Promise<void> {
  try {
    const res = await apiRequest<{ services: ServiceItem[] }>("/api/v1/services");
    services.value = res.services;
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "加载服务列表失败");
  }
}

async function createService(): Promise<void> {
  busy.value = true;
  try {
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
          allowedActions: actionsText.value
            .split(",")
            .map((x) => x.trim())
            .filter(Boolean),
          allowedRouteKeys: routesText.value
            .split(",")
            .map((x) => x.trim())
            .filter(Boolean),
        },
      },
    );
    showModal.value = false;
    oneTimeSecrets.value = {
      apiToken: res.apiToken,
      callbackSecret: res.callbackSecret,
    };
    key.value = "";
    name.value = "";
    endpoint.value = "";
    binding.value = "";
    emit("notify", "ok", "服务已注册，请立即复制一次性密钥。");
    await load();
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "注册服务失败");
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
    emit("notify", "ok", `已${svc.isEnabled ? "停用" : "启用"}服务 ${svc.displayName}`);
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
    emit("notify", "warn", `已轮换 ${svc.serviceKey} 令牌，旧令牌立即失效。`);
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
        <h2 class="title">服务接入</h2>
        <p class="subtitle">管理 NexSub / NexBridge / 第三方服务的接入令牌与作用域</p>
      </div>
      <button class="button" type="button" @click="showModal = true">+ 注册服务</button>
    </header>

    <div v-if="oneTimeSecrets" class="ok-box stack">
      <strong>一次性密钥（仅展示一次，关闭后无法再查看明文）：</strong>
      <div>API Token：<code>{{ oneTimeSecrets.apiToken }}</code></div>
      <div v-if="oneTimeSecrets.callbackSecret">
        Callback HMAC Secret：<code>{{ oneTimeSecrets.callbackSecret }}</code>
      </div>
      <div>
        <button class="button button-ghost button-sm" type="button" @click="oneTimeSecrets = null">
          我已保存，关闭提示
        </button>
      </div>
    </div>

    <section class="card stack">
      <p v-if="services.length === 0" class="notice">暂无已接入服务。</p>
      <div v-else class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>服务</th>
              <th>接入方式</th>
              <th>允许动作</th>
              <th>允许路由键</th>
              <th>状态</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="s in services" :key="s.id">
              <td>
                <strong>{{ s.displayName }}</strong><br />
                <code>{{ s.serviceKey }}</code>
              </td>
              <td>
                <span class="badge badge-muted">{{ s.kind }}</span><br />
                <span class="notice">{{ s.bindingName || s.endpointUrl || "-" }}</span>
              </td>
              <td><code>{{ s.allowedActions.join(", ") || "-" }}</code></td>
              <td><code>{{ s.allowedRouteKeys.join(", ") || "-" }}</code></td>
              <td>
                <span class="badge" :class="s.isEnabled ? 'badge-ok' : 'badge-err'">
                  {{ s.isEnabled ? "启用" : "停用" }}
                </span>
              </td>
              <td>
                <div class="actions-row">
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
        <h3 class="section-title">注册服务接入</h3>
        <form class="stack" @submit.prevent="createService">
          <div class="form-grid">
            <label class="field">
              <span>serviceKey</span>
              <input v-model="key" required placeholder="例如 nexsub" />
            </label>
            <label class="field">
              <span>显示名称</span>
              <input v-model="name" required placeholder="例如 NexSub 合租系统" />
            </label>
          </div>
          <div class="form-grid">
            <label class="field">
              <span>接入通道</span>
              <select v-model="kind">
                <option value="http">HTTP API</option>
                <option value="service_binding">Cloudflare Service Binding</option>
                <option value="builtin">内置模块</option>
              </select>
            </label>
            <label v-if="kind === 'service_binding'" class="field">
              <span>Binding 名称</span>
              <input v-model="binding" placeholder="例如 NEXSUB_SERVICE" />
            </label>
            <label v-else class="field">
              <span>入站回调 Endpoint URL（可选）</span>
              <input v-model="endpoint" placeholder="https://example.com" />
            </label>
          </div>
          <label class="field">
            <span>允许动作（逗号分隔）</span>
            <input v-model="actionsText" />
          </label>
          <label class="field">
            <span>允许逻辑路由键（逗号分隔，* 表示全部）</span>
            <input v-model="routesText" />
          </label>
          <div class="actions-row">
            <button class="button" type="submit" :disabled="busy">创建并签发令牌</button>
            <button class="button button-ghost" type="button" @click="showModal = false">
              取消
            </button>
          </div>
        </form>
      </div>
    </div>
  </div>
</template>
