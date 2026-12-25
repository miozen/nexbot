<script setup lang="ts">
import { onMounted, ref } from "vue";
import type { BotRole, BotSummary } from "@shared/api";
import { apiRequest } from "../api/client";

interface SwitchLog {
  id: string;
  fromBotId: string | null;
  toBotId: string;
  result: string;
  note: string | null;
  createdAt: string;
}

interface PrecheckItem {
  key: string;
  label: string;
  severity: "blocking" | "warning" | "info";
  passed: boolean;
  detail: string;
}

interface PrecheckData {
  canSwitch: boolean;
  targetBot: BotSummary;
  currentBot: BotSummary | null;
  pendingJobsOnCurrentBot: number;
  unknownJobsOnCurrentBot: number;
  affectedPrivateTopicRoutes?: Array<{
    id: string;
    routeKey: string;
    serviceKey: string;
    targetTopicId: string;
  }>;
  checks: PrecheckItem[];
}

const emit = defineEmits<{
  notify: [kind: "ok" | "warn" | "err", message: string];
  changed: [];
}>();

const bots = ref<BotSummary[]>([]);
const switchLogs = ref<SwitchLog[]>([]);
const loading = ref(true);

// Register / Edit bot form
const showAddModal = ref(false);
const editingBot = ref<BotSummary | null>(null);
const formBotKey = ref("main");
const formDisplayName = ref("");
const formRole = ref<BotRole>("primary");
const formToken = ref("");
const formActivate = ref(true);
const busy = ref(false);

function openAddBotModal(): void {
  editingBot.value = null;
  const hasPrimary = bots.value.some((b) => b.botKey === "main");
  formRole.value = hasPrimary ? "backup" : "primary";
  formBotKey.value = hasPrimary ? `backup${bots.value.length > 1 ? bots.value.length : ""}` : "main";
  formDisplayName.value = hasPrimary ? "备用机器人" : "主用机器人";
  formToken.value = "";
  formActivate.value = !hasPrimary;
  showAddModal.value = true;
}

function openEditBotModal(bot: BotSummary): void {
  editingBot.value = bot;
  formBotKey.value = bot.botKey;
  formDisplayName.value = bot.displayName;
  formRole.value = bot.role;
  formToken.value = "";
  formActivate.value = bot.status === "active";
  showAddModal.value = true;
}

function onRoleChange(): void {
  if (formRole.value === "primary" && !bots.value.some((b) => b.botKey === "main")) {
    formBotKey.value = "main";
  } else if (formRole.value === "backup" && !bots.value.some((b) => b.botKey === "backup")) {
    formBotKey.value = "backup";
  }
}

function botStatusLabel(status: string): string {
  if (status === "active") return "主用生效";
  if (status === "standby") return "备用待命";
  if (status === "disabled") return "已停用";
  return "异常";
}

function botRoleLabel(role: string): string {
  if (role === "primary") return "主用节点";
  if (role === "backup") return "备用节点";
  return "扩展节点";
}

// Switch precheck modal
const precheckData = ref<PrecheckData | null>(null);
const switchNote = ref("");

async function load(): Promise<void> {
  loading.value = true;
  try {
    const res = await apiRequest<{ bots: BotSummary[]; switchLogs: SwitchLog[] }>("/api/v1/bots");
    bots.value = res.bots;
    switchLogs.value = res.switchLogs;
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "加载机器人列表失败");
  } finally {
    loading.value = false;
  }
}

async function submitBot(): Promise<void> {
  busy.value = true;
  try {
    if (editingBot.value) {
      const keyChanged = formBotKey.value.trim().toLowerCase() !== editingBot.value.botKey;
      await apiRequest(`/api/v1/bots/${editingBot.value.id}`, {
        method: "PATCH",
        body: {
          botKey: formBotKey.value,
          displayName: formDisplayName.value,
          role: formRole.value,
          ...(formToken.value.trim() ? { botToken: formToken.value.trim() } : {}),
        },
      });
      showAddModal.value = false;
      editingBot.value = null;
      formToken.value = "";
      emit(
        "notify",
        keyChanged ? "warn" : "ok",
        keyChanged
          ? "机器人配置已更新。由于修改了路径标识，请点击「注册 Webhook」重新注册。"
          : "机器人配置已更新。",
      );
      await load();
      emit("changed");
      return;
    }

    await apiRequest("/api/v1/bots", {
      method: "POST",
      body: {
        botKey: formBotKey.value,
        displayName: formDisplayName.value,
        role: formRole.value,
        botToken: formToken.value,
        activate: formActivate.value,
      },
    });
    showAddModal.value = false;
    formBotKey.value = "";
    formDisplayName.value = "";
    formToken.value = "";
    emit("notify", "ok", "机器人已加密登记，请执行连通检测并注册 Webhook。");
    await load();
    emit("changed");
  } catch (err) {
    emit(
      "notify",
      "err",
      err instanceof Error ? err.message : editingBot.value ? "更新失败" : "登记失败",
    );
  } finally {
    busy.value = false;
  }
}

async function probeBot(bot: BotSummary, registerWebhook: boolean): Promise<void> {
  busy.value = true;
  try {
    await apiRequest(`/api/v1/bots/${bot.id}/probe`, {
      method: "POST",
      body: {
        registerWebhook,
        publicOrigin: window.location.origin,
      },
    });
    emit(
      "notify",
      "ok",
      registerWebhook ? `已探测 ${bot.displayName} 并注册 Webhook。` : `已更新 ${bot.displayName} 状态。`,
    );
    await load();
    emit("changed");
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "探测失败");
  } finally {
    busy.value = false;
  }
}

async function toggleDisabled(bot: BotSummary): Promise<void> {
  busy.value = true;
  try {
    const nextStatus = bot.status === "disabled" ? "standby" : "disabled";
    await apiRequest(`/api/v1/bots/${bot.id}/status`, {
      method: "POST",
      body: { status: nextStatus },
    });
    emit("notify", "ok", `已将 ${bot.displayName} 置为 ${nextStatus}`);
    await load();
    emit("changed");
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "更新状态失败");
  } finally {
    busy.value = false;
  }
}

async function openSwitchPrecheck(bot: BotSummary): Promise<void> {
  busy.value = true;
  try {
    precheckData.value = await apiRequest<PrecheckData>(
      `/api/v1/bots/${bot.id}/switch/precheck`,
      { method: "POST" },
    );
    switchNote.value = "";
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "执行切换预检失败");
  } finally {
    busy.value = false;
  }
}

async function confirmSwitch(isRollback: boolean): Promise<void> {
  if (!precheckData.value) return;
  busy.value = true;
  try {
    await apiRequest(`/api/v1/bots/${precheckData.value.targetBot.id}/switch/execute`, {
      method: "POST",
      body: { isRollback, note: switchNote.value || undefined },
    });
    emit("notify", "ok", isRollback ? "已回滚主用机器人。" : "全局手动切换主用机器人成功。");
    precheckData.value = null;
    await load();
    emit("changed");
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "切换失败");
  } finally {
    busy.value = false;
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
        <h2 class="title">机器人</h2>
        <p class="subtitle">管理主备 Telegram 机器人、连接探测与全局手动切换</p>
      </div>
      <div class="actions-row">
        <button class="button" type="button" @click="openAddBotModal">
          + 登记机器人
        </button>
      </div>
    </header>

    <section class="card stack">
      <p v-if="loading" class="notice">加载中...</p>
      <p v-else-if="bots.length === 0" class="notice">尚未登记机器人，请点击右上角「登记机器人」。</p>
      <div v-else class="stack">
        <article v-for="bot in bots" :key="bot.id" class="list-item">
          <div class="stack" style="gap: 0.25rem">
            <div class="row">
              <strong>{{ bot.displayName }}</strong>
              <span
                class="badge"
                :class="
                  bot.status === 'active'
                    ? 'badge-ok'
                    : bot.status === 'standby'
                      ? 'badge-warn'
                      : 'badge-err'
                "
              >
                {{ botStatusLabel(bot.status) }}
              </span>
              <span class="badge badge-muted">{{ botRoleLabel(bot.role) }}</span>
              <span v-if="bot.hasTopicsEnabled" class="badge badge-ok">私聊话题就绪</span>
            </div>
            <p class="notice">
              @{{ bot.tgUsername ?? "未探测" }} · 凭据摘要：<code>{{ bot.botTokenHint ?? "****" }}</code> ·
              Webhook 通道：{{ bot.webhookUrl ? "已注册" : "未注册（请点击右侧「注册 Webhook」）" }}
            </p>
          </div>

          <div class="actions-row">
            <button
              class="button button-ghost button-sm"
              type="button"
              :disabled="busy"
              @click="openEditBotModal(bot)"
            >
              编辑
            </button>
            <button
              class="button button-ghost button-sm"
              type="button"
              :disabled="busy"
              @click="probeBot(bot, false)"
            >
              连通探测
            </button>
            <button
              class="button button-ghost button-sm"
              type="button"
              :disabled="busy"
              @click="probeBot(bot, true)"
            >
              注册 Webhook
            </button>
            <button
              v-if="bot.status === 'standby'"
              class="button button-sm"
              type="button"
              :disabled="busy"
              @click="openSwitchPrecheck(bot)"
            >
              切换为主用
            </button>
            <button
              v-if="bot.status !== 'active'"
              class="button button-danger button-sm"
              type="button"
              :disabled="busy"
              @click="toggleDisabled(bot)"
            >
              {{ bot.status === "disabled" ? "恢复备用" : "停用" }}
            </button>
          </div>
        </article>
      </div>
    </section>

    <section v-if="switchLogs.length > 0" class="card stack">
      <h3 class="section-title">主备切换历史</h3>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>时间 (UTC)</th>
              <th>原 Bot</th>
              <th>目标 Bot</th>
              <th>结果</th>
              <th>备注</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="log in switchLogs" :key="log.id">
              <td>{{ log.createdAt.slice(0, 19).replace("T", " ") }}</td>
              <td><code>{{ log.fromBotId ?? "none" }}</code></td>
              <td><code>{{ log.toBotId }}</code></td>
              <td>
                <span
                  class="badge"
                  :class="log.result === 'failed' ? 'badge-err' : 'badge-ok'"
                >
                  {{ log.result }}
                </span>
              </td>
              <td>{{ log.note ?? "-" }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- Add / Edit Bot Modal -->
    <div v-if="showAddModal" class="modal-backdrop" @click.self="showAddModal = false">
      <div class="modal-dialog stack">
        <h3 class="section-title">{{ editingBot ? "编辑机器人" : "登记机器人" }}</h3>
        <p class="notice">
          {{
            editingBot
              ? "可修改名称、角色、Webhook 路径标识，或粘贴新 Token 进行替换（留空则保持原 Token 不变）。"
              : "只需填写从 @BotFather 获取的 Bot Token 与易读名称，其余参数已自动填好。"
          }}
        </p>
        <form class="stack" @submit.prevent="submitBot">
          <label class="field">
            <span>机器人名称</span>
            <input v-model="formDisplayName" required placeholder="例如 主用机器人 或 备用机器人" />
          </label>
          <label class="field">
            <span>
              {{
                editingBot
                  ? "替换 Telegram Bot Token（可选，留空保持原 Token 不变）"
                  : "Telegram Bot Token（加密存储，不会回显明文）"
              }}
            </span>
            <input
              v-model="formToken"
              type="password"
              :required="!editingBot"
              :placeholder="editingBot ? '留空表示不修改 Token' : '123456789:AA...'"
            />
          </label>
          <label v-if="!editingBot" class="checkbox-row">
            <input v-model="formActivate" type="checkbox" />
            <span>登记后立即设为主用机器人</span>
          </label>

          <details class="advanced-details" :open="Boolean(editingBot)">
            <summary>高级参数（机器人角色与 Webhook 路径标识，默认已自动填好）</summary>
            <div class="form-grid">
              <label class="field">
                <span>节点角色</span>
                <select v-model="formRole" @change="onRoleChange">
                  <option value="primary">主用节点（Primary）</option>
                  <option value="backup">备用节点（Backup）</option>
                  <option value="other">扩展节点（Other）</option>
                </select>
              </label>
              <label class="field">
                <span>Webhook 路径标识（Bot Key）</span>
                <input v-model="formBotKey" required placeholder="例如 main 或 backup" />
              </label>
            </div>
          </details>

          <div class="actions-row">
            <button class="button" type="submit" :disabled="busy">
              {{ editingBot ? "保存修改" : "确认登记" }}
            </button>
            <button class="button button-ghost" type="button" @click="showAddModal = false">
              取消
            </button>
          </div>
        </form>
      </div>
    </div>

    <!-- 5-Item Precheck & Manual Switch Modal -->
    <div v-if="precheckData" class="modal-backdrop" @click.self="precheckData = null">
      <div class="modal-dialog stack">
        <h3 class="section-title">
          全局手动切换预检 → {{ precheckData.targetBot.displayName }}
        </h3>
        <p class="notice">
          旧主用：<strong>{{ precheckData.currentBot?.displayName ?? "无" }}</strong>
          <span v-if="precheckData.currentBot?.tgUsername"> (@{{ precheckData.currentBot.tgUsername }})</span>
          → 新主用：<strong>{{ precheckData.targetBot.displayName }}</strong>
          <span v-if="precheckData.targetBot.tgUsername"> (@{{ precheckData.targetBot.tgUsername }})</span>
        </p>

        <div class="stack">
          <div v-for="c in precheckData.checks" :key="c.key" class="card-subtle stack" style="gap: 0.25rem">
            <div class="row">
              <span
                class="badge"
                :class="
                  c.passed
                    ? 'badge-ok'
                    : c.severity === 'blocking'
                      ? 'badge-err'
                      : 'badge-warn'
                "
              >
                {{ c.passed ? "通过" : c.severity === "blocking" ? "阻断" : "告警" }}
              </span>
              <strong>{{ c.label }}</strong>
            </div>
            <p class="notice">{{ c.detail }}</p>
          </div>
        </div>

        <div
          v-if="precheckData.affectedPrivateTopicRoutes && precheckData.affectedPrivateTopicRoutes.length > 0"
          class="warn-box stack"
          style="gap: 0.25rem"
        >
          <strong>切换后需重新绑定以下私聊话题消息去向：</strong>
          <div
            v-for="item in precheckData.affectedPrivateTopicRoutes"
            :key="item.id"
            class="notice"
          >
            <code>{{ item.routeKey }}</code>（原话题 #{{ item.targetTopicId }}，切换时将自动清空以防投递到失效话题）
          </div>
        </div>

        <label class="field">
          <span>切换备注（可选）</span>
          <input v-model="switchNote" placeholder="例如 主机器人限流，人工切至备用" />
        </label>

        <div class="actions-row">
          <button
            class="button"
            type="button"
            :disabled="busy || !precheckData.canSwitch"
            @click="confirmSwitch(false)"
          >
            确认执行切换
          </button>
          <button
            class="button button-warn"
            type="button"
            :disabled="busy || !precheckData.canSwitch"
            @click="confirmSwitch(true)"
          >
            作为回滚切回
          </button>
          <button class="button button-ghost" type="button" @click="precheckData = null">
            取消
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
