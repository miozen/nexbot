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

const emit = defineEmits<{
  notify: [kind: "ok" | "warn" | "err", message: string];
}>();

const routes = ref<RouteItem[]>([]);
const showModal = ref(false);
const routeKey = ref("");
const serviceKey = ref("");
const direction = ref<"inbound" | "outbound" | "bidirectional">("bidirectional");
const targetChatId = ref("");
const targetTopicId = ref("");
const commandsText = ref("");
const accessPolicy = ref<"admin_only" | "bound_group" | "allowlist" | "public_contact">("admin_only");
const allowlistText = ref("");
const priority = ref(100);
const busy = ref(false);

async function load(): Promise<void> {
  try {
    const res = await apiRequest<{ routes: RouteItem[] }>("/api/v1/routes");
    routes.value = res.routes;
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
        <p class="subtitle">逻辑路由键到服务、目标会话/话题及访问策略（默认拒绝未授权访问）</p>
      </div>
      <button class="button" type="button" @click="showModal = true">+ 新建路由</button>
    </header>

    <section class="card stack">
      <p v-if="routes.length === 0" class="notice">暂无消息路由。</p>
      <div v-else class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>优先级</th>
              <th>routeKey / 服务</th>
              <th>方向与目标</th>
              <th>命令</th>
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
                <span class="badge badge-muted">{{ r.direction }}</span><br />
                <code>{{ r.targetChatId ?? "-" }}</code>
                <span v-if="r.targetTopicId"> / <code>#{{ r.targetTopicId }}</code></span>
              </td>
              <td><code>{{ r.commandPatterns.join(", ") || "-" }}</code></td>
              <td><span class="badge badge-warn">{{ r.accessPolicy }}</span></td>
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
        <form class="stack" @submit.prevent="addRoute">
          <div class="form-grid">
            <label class="field">
              <span>routeKey</span>
              <input v-model="routeKey" required placeholder="例如 nexsub.car.family_4k" />
            </label>
            <label class="field">
              <span>归属 serviceKey</span>
              <input v-model="serviceKey" required placeholder="需已注册，如 nexsub" />
            </label>
          </div>
          <div class="form-grid">
            <label class="field">
              <span>方向</span>
              <select v-model="direction">
                <option value="bidirectional">bidirectional（双向）</option>
                <option value="outbound">outbound（仅出站）</option>
                <option value="inbound">inbound（仅入站）</option>
              </select>
            </label>
            <label class="field">
              <span>访问范围（access_policy）</span>
              <select v-model="accessPolicy">
                <option value="admin_only">admin_only（仅管理员）</option>
                <option value="bound_group">bound_group（绑定群组）</option>
                <option value="allowlist">allowlist（白名单）</option>
                <option value="public_contact">public_contact（公开联络）</option>
              </select>
            </label>
          </div>
          <div class="form-grid">
            <label class="field">
              <span>目标 Chat ID（可选）</span>
              <input v-model="targetChatId" placeholder="-100123456" />
            </label>
            <label class="field">
              <span>目标 Topic ID（可选）</span>
              <input v-model="targetTopicId" placeholder="42" />
            </label>
          </div>
          <div class="form-grid">
            <label class="field">
              <span>命令匹配（逗号分隔，不含 /）</span>
              <input v-model="commandsText" placeholder="register, help" />
            </label>
            <label class="field">
              <span>优先级（数字越小越优先）</span>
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
