<script setup lang="ts">
import { ref } from "vue";
import { apiRequest, setCsrfToken } from "../api/client";

export interface AuthStatusPayload {
  database: string;
  schema: string;
  schemaVersion: number | null;
  expectedSchemaVersion: number;
  initialized: boolean;
  authenticated: boolean;
  csrfToken: string | null;
  maintenanceMode: boolean;
  automationPaused: boolean;
  activeBotId: string | null;
  activeBotName: string | null;
  activeBotUsername: string | null;
  adminTgUserId: string | null;
  adminPrivateChatId: string | null;
  theme: "system" | "light" | "dark";
}

const props = defineProps<{
  status: AuthStatusPayload;
}>();

const emit = defineEmits<{
  authenticated: [];
  refresh: [];
}>();

const mode = ref<"login" | "setup" | "recover">(
  props.status.initialized ? "login" : "setup",
);
const password = ref("");
const confirmPassword = ref("");
const bootstrapSecret = ref("");
const recoverySecret = ref("");
const rememberMe = ref(false);
const submitting = ref(false);
const errorText = ref<string | null>(null);

async function handleSubmit(): Promise<void> {
  errorText.value = null;

  if (mode.value === "setup" || mode.value === "recover") {
    if (password.value.length < 12) {
      errorText.value = "管理员密码长度至少需要 12 位。";
      return;
    }
    if (password.value !== confirmPassword.value) {
      errorText.value = "两次输入的密码不一致。";
      return;
    }
  }

  submitting.value = true;
  try {
    if (mode.value === "setup") {
      const res = await apiRequest<{ csrfToken: string }>("/api/v1/auth/setup", {
        method: "POST",
        skipAuthRedirect: true,
        body: {
          bootstrapSecret: bootstrapSecret.value,
          password: password.value,
          rememberMe: rememberMe.value,
        },
      });
      setCsrfToken(res.csrfToken);
    } else if (mode.value === "recover") {
      const res = await apiRequest<{ csrfToken: string }>("/api/v1/auth/recover", {
        method: "POST",
        skipAuthRedirect: true,
        body: {
          recoverySecret: recoverySecret.value,
          newPassword: password.value,
        },
      });
      setCsrfToken(res.csrfToken);
    } else {
      const res = await apiRequest<{ csrfToken: string }>("/api/v1/auth/login", {
        method: "POST",
        skipAuthRedirect: true,
        body: {
          password: password.value,
          rememberMe: rememberMe.value,
        },
      });
      setCsrfToken(res.csrfToken);
    }
    emit("authenticated");
  } catch (err) {
    errorText.value = err instanceof Error ? err.message : "认证失败";
  } finally {
    submitting.value = false;
  }
}

const schemaReady =
  props.status.database === "connected" &&
  (props.status.schema === "compatible" || props.status.schema === "maintenance");
</script>

<template>
  <main class="auth-wrap">
    <section class="card stack">
      <div class="brand-lockup">
        <img class="brand-logo" src="/favicon.svg" alt="NexBot" />
        <div>
          <h1 class="title">NexBot</h1>
          <p class="subtitle">统一 Telegram 消息网关 · 管理后台</p>
        </div>
      </div>

      <template v-if="!schemaReady">
        <div class="error-box">
          数据库或 Schema 未就绪：{{ status.database }} / {{ status.schema }}（当前
          {{ status.schemaVersion ?? "未初始化" }}，期望 {{ status.expectedSchemaVersion }}）。
          请先在 Cloudflare D1 控制台完成迁移后重试。
        </div>
        <button class="button" type="button" @click="emit('refresh')">
          重新检测环境
        </button>
      </template>

      <template v-else>
        <div v-if="status.maintenanceMode" class="warn-box">
          当前处于只读维护模式，登录后可在「系统设置」关闭。
        </div>
        <div v-if="errorText" class="error-box">{{ errorText }}</div>

        <form class="stack" @submit.prevent="handleSubmit">
          <template v-if="mode === 'setup'">
            <p class="notice">
              首次部署初始化：请输入 Cloudflare Secrets 中的 <code>ADMIN_BOOTSTRAP_SECRET</code> 并设置管理员密码（≥12 位）。
            </p>
            <label class="field">
              <span>初始化密钥（ADMIN_BOOTSTRAP_SECRET）</span>
              <input
                v-model="bootstrapSecret"
                type="password"
                autocomplete="off"
                required
                placeholder="输入部署侧初始化密钥"
              />
            </label>
          </template>

          <template v-else-if="mode === 'recover'">
            <p class="notice">
              密码恢复：请输入部署侧配置的一次性 <code>ADMIN_RECOVERY_SECRET</code> 并设置新密码（≥12 位）。
            </p>
            <label class="field">
              <span>恢复密钥（ADMIN_RECOVERY_SECRET）</span>
              <input
                v-model="recoverySecret"
                type="password"
                autocomplete="off"
                required
                placeholder="输入部署侧恢复密钥"
              />
            </label>
          </template>

          <label class="field">
            <span>{{ mode === "login" ? "管理员密码" : "设置新密码（≥12 位）" }}</span>
            <input
              v-model="password"
              type="password"
              :autocomplete="mode === 'login' ? 'current-password' : 'new-password'"
              required
              placeholder="输入管理员密码"
            />
          </label>

          <label v-if="mode !== 'login'" class="field">
            <span>确认密码</span>
            <input
              v-model="confirmPassword"
              type="password"
              autocomplete="new-password"
              required
              placeholder="再次输入密码"
            />
          </label>

          <label v-if="mode !== 'recover'" class="checkbox-row">
            <input v-model="rememberMe" type="checkbox" />
            <span>记住当前设备（30 天有效；未勾选则 30 分钟无操作自动登出）</span>
          </label>

          <button class="button" type="submit" :disabled="submitting">
            {{
              submitting
                ? "处理中..."
                : mode === "setup"
                  ? "完成初始化并进入后台"
                  : mode === "recover"
                    ? "重置密码并登录"
                    : "登录管理后台"
            }}
          </button>
        </form>

        <div v-if="status.initialized" class="auth-links">
          <button
            v-if="mode === 'login'"
            class="link-btn"
            type="button"
            @click="mode = 'recover'"
          >
            忘记密码？使用部署侧恢复凭据
          </button>
          <button
            v-else
            class="link-btn"
            type="button"
            @click="mode = 'login'"
          >
            返回密码登录
          </button>
        </div>
      </template>
    </section>
  </main>
</template>
