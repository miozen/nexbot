<script setup lang="ts">
import { onMounted, ref } from "vue";
import type { ApiResponse, HealthStatusData } from "@shared/api";

const loading = ref(true);
const health = ref<HealthStatusData | null>(null);
const errorMessage = ref<string | null>(null);

async function loadHealth(): Promise<void> {
  loading.value = true;
  errorMessage.value = null;
  try {
    const resp = await fetch("/api/v1/health", {
      headers: { Accept: "application/json" },
    });
    const parsed = (await resp.json()) as ApiResponse<HealthStatusData>;
    if (parsed.ok) {
      health.value = parsed.data;
    } else {
      errorMessage.value = parsed.error.message;
    }
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : "连接 NexBot 服务失败";
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  void loadHealth();
});
</script>

<template>
  <main class="page">
    <section class="card stack">
      <header class="card-header">
        <div class="brand-lockup">
          <img class="brand-logo" src="/favicon.svg" alt="NexBot" />
          <div>
            <h1 class="title">NexBot</h1>
            <p class="subtitle">统一 Telegram 消息网关 · NB-02 基础运行时就绪视图</p>
          </div>
        </div>
        <button class="button" type="button" :disabled="loading" @click="loadHealth">
          {{ loading ? "检测中..." : "刷新状态" }}
        </button>
      </header>

      <div v-if="errorMessage" class="error-box">{{ errorMessage }}</div>

      <dl v-if="health" class="grid">
        <div class="item">
          <dt>运行状态</dt>
          <dd>
            <span class="badge" :class="health.status === 'ok' ? 'badge-ok' : 'badge-degraded'">
              {{ health.status }}
            </span>
          </dd>
        </div>
        <div class="item">
          <dt>环境 / 版本</dt>
          <dd>{{ health.environment }} · {{ health.appVersion }}</dd>
        </div>
        <div class="item">
          <dt>数据库 / Schema</dt>
          <dd>
            {{ health.checks.database }} / {{ health.checks.schema }} ({{
              health.checks.schemaVersion ?? "未初始化"
            }}
            / {{ health.checks.expectedSchemaVersion }})
          </dd>
        </div>
        <div class="item">
          <dt>当前主用机器人</dt>
          <dd>{{ health.checks.activeBotId ?? "未配置" }}</dd>
        </div>
      </dl>

      <p class="notice">
        当前为 NB-02 基础前端入口框架；完整九菜单管理后台将于 NB-04 基于 NexSub UI 基线交付。
      </p>
    </section>
  </main>
</template>
