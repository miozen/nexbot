<script setup lang="ts">
import { onMounted, ref } from "vue";
import type { BotSummary } from "@shared/api";
import { apiRequest } from "../api/client";

interface OverviewData {
  activeBot: BotSummary | null;
  flags: {
    maintenanceMode: boolean;
    automationPaused: boolean;
    contactEnabled: boolean;
    adminBound: boolean;
  };
  kpi: {
    inboundToday: number;
    outboundToday: number;
    unknownJobs: number;
    deadJobs: number;
    inFlightJobs: number;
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
        <p class="subtitle">NexBot 网关运行状态、任务健康与近期审计</p>
      </div>
      <div class="actions-row">
        <button class="button button-ghost" type="button" @click="emit('navigate', 'bots')">
          机器人切换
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
        自动化调度已暂停，Cron 不会自动派发出站任务。
      </div>
      <div v-if="!data.flags.adminBound" class="warn-box">
        尚未绑定管理员 Telegram 身份，请前往「系统设置」生成一次性 /bind 绑定码。
      </div>

      <section class="kpi-grid">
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
            {{ data.lastCron ? (data.lastCron.status === "succeeded" ? "正常" : data.lastCron.status) : "暂无记录" }}
          </div>
          <div class="kpi-sub">
            {{
              data.lastCron
                ? `${data.lastCron.started_at.slice(0, 19).replace("T", " ")} UTC`
                : "每 5 分钟自动触发"
            }}
          </div>
        </article>
      </section>

      <section class="card stack">
        <div class="card-header">
          <h3 class="section-title">近期审计记录</h3>
          <span class="badge" :class="data.flags.contactEnabled ? 'badge-ok' : 'badge-muted'">
            访客私信：{{ data.flags.contactEnabled ? "已开放" : "已关闭" }}
          </span>
        </div>

        <p v-if="data.recentAudits.length === 0" class="notice">暂无审计记录。</p>
        <div v-else class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>时间 (UTC)</th>
                <th>操作者</th>
                <th>动作</th>
                <th>摘要</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="a in data.recentAudits" :key="a.id">
                <td>{{ a.created_at.slice(0, 19).replace("T", " ") }}</td>
                <td><code>{{ a.actor }}</code></td>
                <td><code>{{ a.action }}</code></td>
                <td>{{ a.summary }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </template>
  </div>
</template>
