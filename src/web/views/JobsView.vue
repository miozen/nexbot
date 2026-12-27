<script setup lang="ts">
import { onMounted, ref } from "vue";
import { apiRequest } from "../api/client";
import {
  formatLocalDateTime,
  jobKindLabel,
  targetKeyLabel,
  targetStatusLabel,
} from "../utils/format";

interface JobTarget {
  id: string;
  targetKey: string;
  targetType: string;
  status: string;
  attempts: number;
  lastError: string | null;
}

interface JobItem {
  id: string;
  serviceKey: string;
  serviceDisplayName?: string;
  botId: string;
  botDisplayName?: string;
  jobKind: string;
  logicalMessageKey: string | null;
  status: string;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
  createdAt: string;
  targets: JobTarget[];
}

interface JobRunItem {
  id: string;
  run_kind: string;
  status: string;
  started_at: string;
  jobs_sent: number;
  jobs_retried: number;
  jobs_unknown: number;
  jobs_dead: number;
  error_summary: string;
}

const emit = defineEmits<{
  notify: [kind: "ok" | "warn" | "err", message: string];
}>();

const statusFilter = ref("all");
const jobsPanelTab = ref<"jobs" | "runs">("jobs");
const jobs = ref<JobItem[]>([]);
const jobRuns = ref<JobRunItem[]>([]);
const selectedForMigrate = ref<string[]>([]);
const busy = ref(false);

function jobStatusLabel(status: string): string {
  if (status === "all") return "全部";
  if (status === "unknown") return "待核对";
  if (status === "dead") return "发送失败";
  if (status === "partial") return "部分完成";
  if (status === "retry") return "等待重试";
  if (status === "pending") return "排队中";
  if (status === "sent") return "已发送";
  if (status === "cancelled") return "已取消";
  if (status === "leased") return "发送中";
  return status;
}

async function load(): Promise<void> {
  try {
    const qs = statusFilter.value !== "all" ? `?status=${statusFilter.value}` : "";
    const res = await apiRequest<{ jobs: JobItem[]; jobRuns: JobRunItem[] }>(
      `/api/v1/jobs${qs}`,
    );
    jobs.value = res.jobs;
    jobRuns.value = res.jobRuns;
    selectedForMigrate.value = [];
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "加载任务记录失败");
  }
}

async function resolveJob(
  jobId: string,
  nextStatus: "retry" | "sent" | "cancelled",
): Promise<void> {
  busy.value = true;
  try {
    await apiRequest(`/api/v1/jobs/${jobId}/resolve`, {
      method: "POST",
      body: { nextStatus, note: `后台人工操作 -> ${nextStatus}` },
    });
    emit("notify", "ok", `任务 ${jobId} 已更新为 ${nextStatus}`);
    await load();
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "操作失败");
  } finally {
    busy.value = false;
  }
}

async function migrateSelected(): Promise<void> {
  if (selectedForMigrate.value.length === 0) return;
  busy.value = true;
  try {
    const res = await apiRequest<{ migratedCount: number; skippedUnknownIds: string[] }>(
      "/api/v1/jobs/migrate-bot",
      {
        method: "POST",
        body: { jobIds: selectedForMigrate.value },
      },
    );
    emit(
      "notify",
      "ok",
      `已人工迁移 ${res.migratedCount} 条待发任务至当前主用机器人。`,
    );
    await load();
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "迁移失败");
  } finally {
    busy.value = false;
  }
}

async function runOutboxNow(): Promise<void> {
  busy.value = true;
  try {
    const res = await apiRequest<{ jobsSent: number; jobsRetried: number; jobsUnknown: number }>(
      "/api/v1/jobs/run-now",
      { method: "POST" },
    );
    emit(
      "notify",
      "ok",
      `手动调度完成：已发 ${res.jobsSent}、重试 ${res.jobsRetried}、unknown ${res.jobsUnknown}`,
    );
    await load();
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "手动派发失败");
  } finally {
    busy.value = false;
  }
}

function toggleSelect(id: string): void {
  if (selectedForMigrate.value.includes(id)) {
    selectedForMigrate.value = selectedForMigrate.value.filter((x) => x !== id);
  } else {
    selectedForMigrate.value = [...selectedForMigrate.value, id];
  }
}

onMounted(() => {
  void load();
});
</script>

<template>
  <div class="stack page-flex-fill">
    <header class="card-header">
      <div>
        <h2 class="title">投递记录</h2>
        <p class="subtitle">查看消息派发状态、人工核对发送结果、迁移旧机器人待发任务与定时调度记录</p>
      </div>
      <div class="actions-row">
        <button
          v-if="selectedForMigrate.length > 0"
          class="button button-warn"
          type="button"
          :disabled="busy"
          @click="migrateSelected"
        >
          迁移选中 ({{ selectedForMigrate.length }}) 至当前主 Bot
        </button>
        <button class="button button-ghost" type="button" :disabled="busy" @click="runOutboxNow">
          立即派发一次
        </button>
        <button class="button" type="button" @click="load">刷新</button>
      </div>
    </header>

    <div class="subtab-bar">
      <button
        type="button"
        class="tab-pill"
        :class="{ active: jobsPanelTab === 'jobs' }"
        @click="jobsPanelTab = 'jobs'"
      >
        投递任务（{{ jobs.length }}）
      </button>
      <button
        type="button"
        class="tab-pill"
        :class="{ active: jobsPanelTab === 'runs' }"
        @click="jobsPanelTab = 'runs'"
      >
        近期定时调度记录（{{ jobRuns.length }}）
      </button>
    </div>

    <section v-if="jobsPanelTab === 'jobs'" class="card stack card-flex-fill">
      <div class="tabs">
        <button
          v-for="st in ['all', 'unknown', 'dead', 'partial', 'retry', 'pending', 'sent']"
          :key="st"
          class="tab"
          :class="{ active: statusFilter === st }"
          type="button"
          @click="
            statusFilter = st;
            load();
          "
        >
          {{ jobStatusLabel(st) }}
        </button>
      </div>

      <p v-if="jobs.length === 0" class="notice">当前筛选下无任务记录。</p>
      <div v-else class="table-wrap table-scroll-fill">
        <table class="data-table">
          <thead>
            <tr>
              <th>选</th>
              <th>任务 / 归属应用 / 机器人</th>
              <th>状态 / 尝试次数</th>
              <th>目标投递明细</th>
              <th>人工处理</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="j in jobs" :key="j.id">
              <td>
                <input
                  v-if="j.status === 'pending' || j.status === 'retry'"
                  type="checkbox"
                  :checked="selectedForMigrate.includes(j.id)"
                  @change="toggleSelect(j.id)"
                />
              </td>
              <td>
                <strong>{{ j.serviceDisplayName || j.serviceKey }}</strong> · {{ jobKindLabel(j.jobKind) }}<br />
                <span class="notice">
                  机器人：{{ j.botDisplayName || j.botId }} · {{ formatLocalDateTime(j.createdAt) }}
                </span>
              </td>
              <td>
                <span
                  class="badge"
                  :class="
                    j.status === 'sent'
                      ? 'badge-ok'
                      : j.status === 'unknown' || j.status === 'partial' || j.status === 'retry'
                        ? 'badge-warn'
                        : j.status === 'dead'
                          ? 'badge-err'
                          : 'badge-muted'
                  "
                >
                  {{ jobStatusLabel(j.status) }}
                </span>
                <div class="notice">{{ j.attempts }}/{{ j.maxAttempts }}</div>
                <div v-if="j.lastError" class="notice">{{ j.lastError }}</div>
              </td>
              <td>
                <div v-for="t in j.targets" :key="t.id" class="notice">
                  {{ targetKeyLabel(t.targetKey) }}：<strong>{{ targetStatusLabel(t.status) }}</strong>
                  <span v-if="t.lastError">（{{ t.lastError }}）</span>
                </div>
              </td>
              <td>
                <span v-if="j.status === 'sent' || j.status === 'cancelled'" class="notice">-</span>
                <div v-else class="actions-row">
                  <button
                    v-if="j.status === 'unknown' || j.status === 'partial'"
                    class="button button-sm"
                    type="button"
                    :disabled="busy"
                    @click="resolveJob(j.id, 'sent')"
                  >
                    核销已达
                  </button>
                  <button
                    v-if="j.status === 'unknown' || j.status === 'dead' || j.status === 'partial'"
                    class="button button-warn button-sm"
                    type="button"
                    :disabled="busy"
                    @click="resolveJob(j.id, 'retry')"
                  >
                    人工重试
                  </button>
                  <button
                    class="button button-danger button-sm"
                    type="button"
                    :disabled="busy"
                    @click="resolveJob(j.id, 'cancelled')"
                  >
                    取消
                  </button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <section v-else class="card stack card-flex-fill">
      <h3 class="section-title">近期定时调度记录</h3>
      <p v-if="jobRuns.length === 0" class="notice">暂无定时调度运行记录。</p>
      <div v-else class="table-wrap table-scroll-fill">
        <table class="data-table">
          <thead>
            <tr>
              <th>开始时间</th>
              <th>类型</th>
              <th>状态</th>
              <th>已发 / 重试 / 待核对 / 失败</th>
              <th>备注</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in jobRuns" :key="r.id">
              <td>{{ r.started_at.slice(0, 19).replace("T", " ") }}</td>
              <td><code>{{ r.run_kind }}</code></td>
              <td>
                <span class="badge" :class="r.status === 'succeeded' ? 'badge-ok' : 'badge-warn'">
                  {{ r.status }}
                </span>
              </td>
              <td>{{ r.jobs_sent }} / {{ r.jobs_retried }} / {{ r.jobs_unknown }} / {{ r.jobs_dead }}</td>
              <td>{{ r.error_summary || "-" }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  </div>
</template>
