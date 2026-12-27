<script setup lang="ts">
import { onMounted, ref } from "vue";
import { apiRequest } from "../../api/client";

interface NexBridgeMemosConfigView {
  memosBaseUrl: string;
  memosTokenConfigured: boolean;
  memosTokenHint: string | null;
  source: "db" | "env" | "none";
  warning: string | null;
}

const emit = defineEmits<{
  notify: [kind: "ok" | "warn" | "err", message: string];
  close: [];
}>();

const loadingMemosConfig = ref(false);
const savingMemosConfig = ref(false);
const testingMemos = ref(false);
const memosConfig = ref<NexBridgeMemosConfigView | null>(null);
const memosBaseUrlInput = ref("");
const memosTokenInput = ref("");

async function loadMemosConfig(): Promise<void> {
  loadingMemosConfig.value = true;
  memosTokenInput.value = "";
  try {
    const cfg = await apiRequest<NexBridgeMemosConfigView>(
      "/api/v1/modules/nexbridge/config",
    );
    memosConfig.value = cfg;
    memosBaseUrlInput.value = cfg.memosBaseUrl;
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "读取 Memos 配置失败");
  } finally {
    loadingMemosConfig.value = false;
  }
}

async function saveMemosConfig(clearToken = false): Promise<void> {
  savingMemosConfig.value = true;
  try {
    const cfg = await apiRequest<NexBridgeMemosConfigView>(
      "/api/v1/modules/nexbridge/config",
      {
        method: "PUT",
        body: {
          memosBaseUrl: memosBaseUrlInput.value.trim(),
          ...(memosTokenInput.value.trim() ? { memosToken: memosTokenInput.value.trim() } : {}),
          ...(clearToken ? { clearToken: true } : {}),
        },
      },
    );
    memosConfig.value = cfg;
    memosBaseUrlInput.value = cfg.memosBaseUrl;
    memosTokenInput.value = "";
    emit("notify", "ok", clearToken ? "已清除后台保存的 Memos Token" : "Memos 配置已加密保存");
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "保存 Memos 配置失败");
  } finally {
    savingMemosConfig.value = false;
  }
}

async function testMemosConfig(): Promise<void> {
  testingMemos.value = true;
  try {
    const res = await apiRequest<{ ok: boolean; message: string }>(
      "/api/v1/modules/nexbridge/test-memos",
      {
        method: "POST",
        body: {
          memosBaseUrl: memosBaseUrlInput.value.trim(),
          ...(memosTokenInput.value.trim() ? { memosToken: memosTokenInput.value.trim() } : {}),
        },
      },
    );
    emit("notify", "ok", res.message);
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "Memos 连通测试失败");
  } finally {
    testingMemos.value = false;
  }
}

onMounted(() => {
  void loadMemosConfig();
});
</script>

<template>
  <div v-if="loadingMemosConfig" class="notice">正在加载 Memos 配置...</div>
  <form v-else class="stack" @submit.prevent="saveMemosConfig(false)">
    <p class="notice">
      Token 使用加密存储于 D1；未填写时自动回退 Worker 环境变量。
    </p>
    <div v-if="memosConfig" class="card-subtle stack" style="gap: 0.3rem">
      <div class="row">
        <span class="notice">当前来源：</span>
        <span
          class="badge"
          :class="memosConfig.source === 'none' ? 'badge-muted' : 'badge-ok'"
        >
          {{
            memosConfig.source === "db"
              ? "后台加密配置"
              : memosConfig.source === "env"
                ? "Worker 环境变量"
                : "未配置"
          }}
        </span>
        <span v-if="memosConfig.memosTokenHint" class="notice">
          当前 Token：<code>{{ memosConfig.memosTokenHint }}</code>
        </span>
      </div>
      <div v-if="memosConfig.warning" class="warn-box">{{ memosConfig.warning }}</div>
    </div>

    <label class="field">
      <span>Memos 根地址（不要加 /api/v1）</span>
      <input v-model="memosBaseUrlInput" placeholder="例如 https://memos.example.com" />
    </label>

    <label class="field">
      <span>Memos Access Token（留空则保持当前 Token 不变）</span>
      <input
        v-model="memosTokenInput"
        type="password"
        autocomplete="off"
        placeholder="粘贴 Memos 后台生成的 Access Token（无需 Bearer 前缀）"
      />
    </label>

    <div class="modal-footer">
      <button
        v-if="memosConfig?.source === 'db' && memosConfig?.memosTokenConfigured"
        class="button button-warn"
        type="button"
        style="margin-right: auto"
        :disabled="savingMemosConfig"
        @click="saveMemosConfig(true)"
      >
        清除后台 Token
      </button>
      <button
        class="button button-ghost"
        type="button"
        :disabled="testingMemos"
        @click="testMemosConfig"
      >
        {{ testingMemos ? "测试中..." : "测试连通" }}
      </button>
      <button class="button button-ghost" type="button" @click="emit('close')">
        取消
      </button>
      <button class="button" type="submit" :disabled="savingMemosConfig">
        {{ savingMemosConfig ? "保存中..." : "保存" }}
      </button>
    </div>
  </form>
</template>
