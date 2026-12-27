<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import type { BotSummary } from "@shared/api";
import { apiRequest } from "../api/client";
import {
  auditActionLabel,
  auditActorLabel,
  cronStatusLabel,
  formatLocalDateTime,
} from "../utils/format";

interface OverviewData {
  activeBot: BotSummary | null;
  flags: {
    maintenanceMode: boolean;
    automationPaused: boolean;
    contactEnabled: boolean;
    adminBound: boolean;
    emailEnabled?: boolean;
    emailBindingAvailable?: boolean;
    unrepliedRemindEnabled?: boolean;
  };
  setup?: {
    hasActiveBot: boolean;
    webhookVerified: boolean;
    adminBound: boolean;
    businessChatCount: number;
    enabledRouteCount: number;
  };
  kpi: {
    inboundToday: number;
    outboundToday: number;
    unknownJobs: number;
    deadJobs: number;
    inFlightJobs: number;
    unrepliedConversations?: number;
    totalMessages?: number;
  };
  lastCron: {
    id: string;
    status: string;
    started_at: string;
    jobs_sent: number;
    jobs_unknown: number;
    jobs_dead: number;
  } | null;
  recentAudits: Array<{
    id: string;
    actor: string;
    action: string;
    summary: string;
    created_at: string;
  }>;
}

const emit = defineEmits<{
  navigate: [menu: string];
  notify: [kind: "ok" | "warn" | "err", message: string];
}>();

const loading = ref(true);
const data = ref<OverviewData | null>(null);
const bindCodeLoading = ref(false);
const bindCodeResult = ref<{ code: string; expiresAt: string } | null>(null);

async function generateInlineBindCode(): Promise<void> {
  bindCodeLoading.value = true;
  try {
    bindCodeResult.value = await apiRequest<{ code: string; expiresAt: string }>(
      "/api/v1/settings/bind-code",
      { method: "POST" },
    );
    emit("notify", "ok", "已生成一次性 /bind 绑定码（10 分钟有效）。");
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "生成绑定码失败");
  } finally {
    bindCodeLoading.value = false;
  }
}

async function copyBindCommand(): Promise<void> {
  if (!bindCodeResult.value) return;
  const cmd = `/bind ${bindCodeResult.value.code}`;
  try {
    await navigator.clipboard.writeText(cmd);
    emit("notify", "ok", `已复制「${cmd}」，请粘贴发送给机器人。`);
  } catch {
    emit("notify", "warn", `浏览器限制自动复制，请手动复制：${cmd}`);
  }
}

const setupSteps = computed(() => {
  const s = data.value?.setup;
  const botReady = Boolean(s?.hasActiveBot && s?.webhookVerified);
  const adminReady = Boolean(s?.adminBound ?? data.value?.flags.adminBound);
  const chatReady = (s?.businessChatCount ?? 0) > 0;
  const routeReady = (s?.enabledRouteCount ?? 0) > 0;
  return [
    {
      key: "bot",
      done: botReady,
      title: "1. 登记主用机器人并注册 Webhook",
      desc: botReady
        ? `已就绪（@${data.value?.activeBot?.tgUsername ?? data.value?.activeBot?.botKey}）`
        : s?.hasActiveBot
          ? "已登记机器人，还需点击「注册 Webhook」让 Telegram 推送消息。"
          : "粘贴 BotFather 提供的 Token 即可完成登记。",
      actionLabel: "前往机器人",
      target: "bots",
    },
    {
      key: "admin",
      done: adminReady,
      title: "2. 绑定管理员 Telegram 身份",
      desc: adminReady
        ? "已绑定管理员身份，可接收私信与管理话题。"
        : "在系统设置生成绑定码，私聊机器人发送 /bind 绑定码。",
      actionLabel: "前往绑定",
      target: "settings",
    },
    {
      key: "chat",
      done: chatReady,
      title: "3. 准备收发位置",
      desc: chatReady
        ? `已记录 ${s?.businessChatCount ?? 0} 个业务位置（私聊话题 / 群组 / 频道）。`
        : "新建私聊业务话题，或登记要推送通知的群组与频道。",
      actionLabel: "前往收发位置",
      target: "chats",
    },
    {
      key: "route",
      done: routeReady,
      title: "4. 配置应用用途并测试",
      desc: routeReady
        ? `已启用 ${s?.enabledRouteCount ?? 0} 条消息去向规则。`
        : "前往「应用」选择 NexBridge 或 NexSub，绑定收发位置并点击测试。",
      actionLabel: "前往应用配置",
      target: "services",
    },
  ];
});

const completedSetupCount = computed(
  () => setupSteps.value.filter((step) => step.done).length,
);

const allSetupDone = computed(
  () => completedSetupCount.value === setupSteps.value.length,
);

async function load(): Promise<void> {
  loading.value = true;
  try {
    data.value = await apiRequest<OverviewData>("/api/v1/overview");
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "加载概览失败");
  } finally {
    loading.value = false;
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
        <h2 class="title">概览</h2>
        <p class="subtitle">NexBot 网关运行状态、上手配置进度与近期审计</p>
      </div>
      <div class="actions-row">
        <button class="button button-ghost" type="button" @click="emit('navigate', 'routes')">
          配置消息去向
        </button>
        <button class="button button-ghost" type="button" @click="emit('navigate', 'jobs')">
          处理异常任务
        </button>
        <button class="button" type="button" :disabled="loading" @click="load">
          {{ loading ? "刷新中..." : "刷新" }}
        </button>
      </div>
    </header>

    <template v-if="data">
      <div v-if="data.flags.maintenanceMode" class="warn-box">
        系统处于只读维护模式，Webhook 与外部派发已暂停。
      </div>
      <div v-if="data.flags.automationPaused" class="warn-box">
        自动化调度已暂停，定时任务不会自动派发出站消息。
      </div>

      <!-- UX-03: Onboarding checklist (expanded when incomplete, compact when all done) -->
      <section v-if="!allSetupDone" class="card stack">
        <div class="card-header">
          <div>
            <h3 class="section-title">上手配置清单（已完成 {{ completedSetupCount }} / {{ setupSteps.length }}）</h3>
            <p class="notice">按顺序完成以下 4 步，即可让 NexBot 正常收发消息并对接应用。</p>
          </div>
          <span class="badge badge-warn">待完成</span>
        </div>

        <div class="scenario-grid">
          <div
            v-for="step in setupSteps"
            :key="step.key"
            class="card-subtle stack"
            style="justify-content: space-between; gap: 0.5rem"
          >
            <div class="stack" style="gap: 0.25rem">
              <div class="row" style="justify-content: space-between">
                <strong style="font-size: 0.86rem">{{ step.title }}</strong>
                <span class="badge" :class="step.done ? 'badge-ok' : 'badge-muted'">
                  {{ step.done ? "已完成" : "待配置" }}
                </span>
              </div>
              <p class="notice">{{ step.desc }}</p>
              <div
                v-if="step.key === 'admin' && bindCodeResult && !step.done"
                class="ok-box row"
                style="gap: 0.35rem; font-size: 0.78rem; padding: 0.45rem 0.6rem; flex-wrap: wrap"
              >
                <span>私聊机器人发送：</span>
                <code>/bind {{ bindCodeResult.code }}</code>
                <button
                  class="button button-ghost button-sm"
                  type="button"
                  title="复制"
                  aria-label="复制绑定命令"
                  style="padding: 0.18rem 0.32rem"
                  @click="copyBindCommand"
                >
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                  </svg>
                </button>
              </div>
            </div>
            <div class="actions-row">
              <button
                v-if="step.key === 'admin' && !step.done"
                class="button button-sm"
                type="button"
                :disabled="bindCodeLoading"
                @click="generateInlineBindCode"
              >
                {{ bindCodeLoading ? "生成中..." : "一键生成绑定码" }}
              </button>
              <button
                class="button button-sm"
                :class="step.done || step.key === 'admin' ? 'button-ghost' : ''"
                type="button"
                @click="emit('navigate', step.target)"
              >
                {{ step.actionLabel }}
              </button>
            </div>
          </div>
        </div>
      </section>

      <section class="kpi-grid">
        <article class="kpi-card">
          <div class="kpi-label">消息中心 / 待回复私信</div>
          <div class="kpi-value">
            {{ data.kpi.unrepliedConversations ?? 0 }}
            <span style="font-size: 0.85rem; font-weight: 500; color: var(--muted)">
              / 共 {{ data.kpi.totalMessages ?? 0 }} 条
            </span>
          </div>
          <div class="kpi-sub">
            <button
              class="link-btn"
              type="button"
              @click="emit('navigate', 'messages')"
            >
              前往消息中心 →
            </button>
          </div>
        </article>
        <article class="kpi-card">
          <div class="kpi-label">Email 渠道状态</div>
          <div class="kpi-value">
            {{ data.flags.emailEnabled ? "已启用" : "未启用" }}
          </div>
          <div class="kpi-sub">
            {{ data.flags.emailBindingAvailable ? "SEND_EMAIL 已绑定" : "SEND_EMAIL 未绑定" }}
            ·
            <button
              class="link-btn"
              type="button"
              @click="emit('navigate', 'email')"
            >
              配置
            </button>
          </div>
        </article>
        <article class="kpi-card">
          <div class="kpi-label">当前主用机器人</div>
          <div class="kpi-value">
            {{ data.activeBot ? data.activeBot.displayName : "未配置" }}
          </div>
          <div class="kpi-sub">
            {{
              data.activeBot
                ? `@${data.activeBot.tgUsername ?? data.activeBot.botKey} · ${
                  data.activeBot.hasTopicsEnabled ? "已开私聊话题" : "普通模式"
                }`
                : "前往「机器人」登记并启用"
            }}
          </div>
        </article>

        <article class="kpi-card">
          <div class="kpi-label">今日入站 / 出站任务</div>
          <div class="kpi-value">
            {{ data.kpi.inboundToday }} / {{ data.kpi.outboundToday }}
          </div>
          <div class="kpi-sub">在途待发/重试：{{ data.kpi.inFlightJobs }}</div>
        </article>

        <article class="kpi-card">
          <div class="kpi-label">待人工核对 / 发送失败</div>
          <div class="kpi-value">
            {{ data.kpi.unknownJobs }} / {{ data.kpi.deadJobs }}
          </div>
          <div class="kpi-sub">
            <span
              class="badge"
              :class="
                data.kpi.unknownJobs > 0 || data.kpi.deadJobs > 0
                  ? 'badge-warn'
                  : 'badge-ok'
              "
            >
              {{
                data.kpi.unknownJobs > 0 || data.kpi.deadJobs > 0
                  ? "需人工核对"
                  : "状态健康"
              }}
            </span>
          </div>
        </article>

        <article class="kpi-card">
          <div class="kpi-label">最近定时调度</div>
          <div class="kpi-value">
            {{ data.lastCron ? cronStatusLabel(data.lastCron.status) : "暂无记录" }}
          </div>
          <div class="kpi-sub">
            {{
              data.lastCron
                ? formatLocalDateTime(data.lastCron.started_at)
                : "每 5 分钟自动触发"
            }}
          </div>
        </article>
      </section>

      <section class="card stack">
        <div class="card-header">
          <h3 class="section-title">近期操作记录</h3>
          <span class="badge" :class="data.flags.contactEnabled ? 'badge-ok' : 'badge-muted'">
            访客私信：{{ data.flags.contactEnabled ? "已开放" : "已关闭" }}
          </span>
        </div>

        <p v-if="data.recentAudits.length === 0" class="notice">暂无操作记录。</p>
        <div v-else class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>时间</th>
                <th>操作者</th>
                <th>操作类型</th>
                <th>详情摘要</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="a in data.recentAudits" :key="a.id">
                <td>{{ formatLocalDateTime(a.created_at) }}</td>
                <td>{{ auditActorLabel(a.actor) }}</td>
                <td><span class="badge badge-muted">{{ auditActionLabel(a.action) }}</span></td>
                <td>{{ a.summary }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </template>
  </div>
</template>
