<script setup lang="ts">
import { onMounted, ref } from "vue";
import { apiRequest } from "../api/client";
import { formatLocalDateTime } from "../utils/format";

const emit = defineEmits<{
  notify: [kind: "ok" | "warn" | "err", message: string];
  themeChanged: [theme: "system" | "light" | "dark"];
  changed: [];
}>();

const timezone = ref("Asia/Shanghai");
const theme = ref<"system" | "light" | "dark">("system");
const maintenanceMode = ref(false);
const automationPaused = ref(false);
const inboundRetentionDays = ref(7);
const ephemeralMediaRetentionHours = ref(24);
const jobRetentionDays = ref(30);
const messageRetentionDays = ref(90);
const adminTgUserId = ref("");
const adminPrivateChatId = ref("");
const bindCodeResult = ref<{ code: string; expiresAt: string } | null>(null);

const currentPassword = ref("");
const newPassword = ref("");
const revokeAllSessions = ref(true);
const exportedJson = ref<string | null>(null);
const busy = ref(false);

async function load(): Promise<void> {
  try {
    const res = await apiRequest<{
      installation: {
        maintenanceMode: boolean;
        automationPaused: boolean;
        adminTgUserId: string | null;
        adminPrivateChatId: string | null;
      } | null;
      settings: {
        timezone: string;
        theme: "system" | "light" | "dark";
        inboundRetentionDays: number;
        ephemeralMediaRetentionHours: number;
        jobRetentionDays: number;
        messageRetentionDays: number;
      };
    }>("/api/v1/settings");

    timezone.value = res.settings.timezone;
    theme.value = res.settings.theme;
    inboundRetentionDays.value = res.settings.inboundRetentionDays;
    ephemeralMediaRetentionHours.value = res.settings.ephemeralMediaRetentionHours;
    jobRetentionDays.value = res.settings.jobRetentionDays;
    messageRetentionDays.value = res.settings.messageRetentionDays ?? 90;

    if (res.installation) {
      maintenanceMode.value = res.installation.maintenanceMode;
      automationPaused.value = res.installation.automationPaused;
      adminTgUserId.value = res.installation.adminTgUserId ?? "";
      adminPrivateChatId.value = res.installation.adminPrivateChatId ?? "";
    }
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "加载系统设置失败");
  }
}

async function saveSettings(): Promise<void> {
  busy.value = true;
  try {
    await apiRequest("/api/v1/settings", {
      method: "PATCH",
      body: {
        timezone: timezone.value,
        theme: theme.value,
        maintenanceMode: maintenanceMode.value,
        automationPaused: automationPaused.value,
        inboundRetentionDays: Number(inboundRetentionDays.value) || 7,
        ephemeralMediaRetentionHours: Number(ephemeralMediaRetentionHours.value) || 24,
        jobRetentionDays: Number(jobRetentionDays.value) || 30,
        messageRetentionDays: Number(messageRetentionDays.value) || 90,
        adminTgUserId: adminTgUserId.value || null,
        adminPrivateChatId: adminPrivateChatId.value || null,
      },
    });
    emit("themeChanged", theme.value);
    emit("changed");
    emit("notify", "ok", "系统设置已保存。");
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "保存失败");
  } finally {
    busy.value = false;
  }
}

async function generateBindCode(): Promise<void> {
  busy.value = true;
  try {
    bindCodeResult.value = await apiRequest<{ code: string; expiresAt: string }>(
      "/api/v1/settings/bind-code",
      { method: "POST" },
    );
    emit("notify", "ok", "已生成一次性 /bind 绑定码（10 分钟有效）。");
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "生成绑定码失败");
  } finally {
    busy.value = false;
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

async function changePassword(): Promise<void> {
  if (newPassword.value.length < 12) {
    emit("notify", "err", "新密码长度至少需要 12 位。");
    return;
  }
  busy.value = true;
  try {
    await apiRequest("/api/v1/auth/password", {
      method: "POST",
      body: {
        currentPassword: currentPassword.value,
        newPassword: newPassword.value,
        revokeAllSessions: revokeAllSessions.value,
      },
    });
    currentPassword.value = "";
    newPassword.value = "";
    emit("notify", "ok", "管理员密码已更新。");
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "修改密码失败");
  } finally {
    busy.value = false;
  }
}

async function exportConfig(): Promise<void> {
  busy.value = true;
  try {
    const res = await apiRequest<Record<string, unknown>>("/api/v1/settings/export-config", {
      method: "POST",
    });
    exportedJson.value = JSON.stringify(res, null, 2);
    emit("notify", "ok", "已导出不含密钥的配置快照。");
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "导出失败");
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
        <h2 class="title">系统设置</h2>
        <p class="subtitle">管理员 Telegram 绑定、运行开关、外观主题、数据清理周期与密码管理</p>
      </div>
    </header>

    <section class="card stack">
      <div class="card-header">
        <h3 class="section-title">管理员 Telegram 身份绑定</h3>
        <span class="badge" :class="adminTgUserId ? 'badge-ok' : 'badge-warn'">
          {{ adminTgUserId ? `已绑定 (${adminTgUserId})` : "未绑定" }}
        </span>
      </div>
      <p class="notice">
        前提条件：请先在「机器人」完成登记并点击「注册 Webhook」，随后生成一次性绑定码并私聊主用机器人发送 <code>/bind 绑定码</code>。
      </p>
      <div class="row">
        <button class="button" type="button" :disabled="busy" @click="generateBindCode">
          生成一次性 /bind 绑定码
        </button>
        <button class="button button-ghost" type="button" :disabled="busy" @click="load">
          刷新绑定状态
        </button>
      </div>
      <div
        v-if="bindCodeResult"
        class="ok-box row"
        style="gap: 0.4rem; flex-wrap: wrap"
      >
        <span>请私聊机器人发送：</span>
        <code>/bind {{ bindCodeResult.code }}</code>
        <button
          class="button button-ghost button-sm"
          type="button"
          title="复制"
          aria-label="复制绑定命令"
          style="padding: 0.2rem 0.35rem"
          @click="copyBindCommand"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
          </svg>
        </button>
        <span class="notice">（有效期至 {{ formatLocalDateTime(bindCodeResult.expiresAt) }}）</span>
      </div>

      <form class="stack" @submit.prevent="saveSettings">
        <div class="form-grid">
          <label class="field">
            <span>管理员 Telegram User ID</span>
            <input v-model="adminTgUserId" placeholder="通过 /bind 自动写入或手工填写" />
          </label>
          <label class="field">
            <span>管理员私聊 Chat ID</span>
            <input v-model="adminPrivateChatId" placeholder="通常与 User ID 相同" />
          </label>
        </div>

        <h3 class="section-title" style="margin-top: 0.5rem">运行控制、外观与清理周期</h3>
        <div class="form-grid">
          <label class="field">
            <span>界面主题</span>
            <select v-model="theme">
              <option value="system">跟随系统</option>
              <option value="light">浅色模式</option>
              <option value="dark">深色模式</option>
            </select>
          </label>
          <label class="field">
            <span>时区</span>
            <input v-model="timezone" />
          </label>
          <label class="field">
            <span>入站记录保留天数</span>
            <input v-model.number="inboundRetentionDays" type="number" min="1" />
          </label>
          <label class="field">
            <span>消息中心普通消息保留天数（默认 90 天；已标长期保留及未完成投递除外）</span>
            <input v-model.number="messageRetentionDays" type="number" min="1" />
          </label>
          <label class="field">
            <span>临时媒体保留小时</span>
            <input v-model.number="ephemeralMediaRetentionHours" type="number" min="1" />
          </label>
          <label class="field">
            <span>已完成任务保留天数</span>
            <input v-model.number="jobRetentionDays" type="number" min="1" />
          </label>
        </div>

        <div class="row">
          <label class="checkbox-row">
            <input v-model="maintenanceMode" type="checkbox" />
            <span>只读维护模式（暂停 Webhook 与业务写入）</span>
          </label>
          <label class="checkbox-row">
            <input v-model="automationPaused" type="checkbox" />
            <span>暂停 Cron 自动化派发</span>
          </label>
        </div>

        <div>
          <button class="button" type="submit" :disabled="busy">保存</button>
        </div>
      </form>
    </section>

    <div class="form-grid">
      <section class="card stack">
        <h3 class="section-title">修改管理员密码</h3>
        <form class="stack" @submit.prevent="changePassword">
          <label class="field">
            <span>当前密码</span>
            <input v-model="currentPassword" type="password" required />
          </label>
          <label class="field">
            <span>新密码（≥12 位）</span>
            <input v-model="newPassword" type="password" required />
          </label>
          <label class="checkbox-row">
            <input v-model="revokeAllSessions" type="checkbox" />
            <span>修改后注销其他设备的登录会话</span>
          </label>
          <div>
            <button class="button" type="submit" :disabled="busy">保存</button>
          </div>
        </form>
      </section>

      <section class="card stack">
        <h3 class="section-title">非敏感配置快照导出</h3>
        <p class="notice">
          导出系统设置、机器人元信息、应用权限、消息去向与模板配置；绝不包含机器人密钥、应用令牌或登录会话。
        </p>
        <div>
          <button class="button button-ghost" type="button" :disabled="busy" @click="exportConfig">
            生成配置快照
          </button>
        </div>
        <textarea v-if="exportedJson" :value="exportedJson" rows="7" readonly></textarea>
      </section>
    </div>
  </div>
</template>
