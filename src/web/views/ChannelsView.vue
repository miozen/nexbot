<script setup lang="ts">
import { onMounted, ref, watch } from "vue";
import { apiRequest } from "../api/client";
import BotsView from "./BotsView.vue";
import ChatsView from "./ChatsView.vue";

type ChannelTab = "bots" | "chats" | "email";

const props = defineProps<{
  initialTab?: ChannelTab;
}>();

const emit = defineEmits<{
  notify: [kind: "ok" | "warn" | "err", message: string];
  changed: [];
}>();

const activeTab = ref<ChannelTab>(props.initialTab ?? "bots");

watch(
  () => props.initialTab,
  (next) => {
    if (next) activeTab.value = next;
  },
);

const emailBindingAvailable = ref(false);
const emailEnabled = ref(false);
const emailFrom = ref("");
const emailTo = ref("");
const failureAlertEmailEnabled = ref(false);
const unrepliedRemindEnabled = ref(false);
const unrepliedRemindMinutes = ref(15);
const emailBusy = ref(false);
const testBusy = ref(false);

async function loadEmailSettings(): Promise<void> {
  try {
    const res = await apiRequest<{
      emailBindingAvailable: boolean;
      settings: {
        emailEnabled: boolean;
        emailFrom: string;
        emailTo: string;
        failureAlertEmailEnabled: boolean;
        unrepliedRemindEnabled: boolean;
        unrepliedRemindMinutes: number;
      };
    }>("/api/v1/settings");
    emailBindingAvailable.value = Boolean(res.emailBindingAvailable);
    emailEnabled.value = res.settings.emailEnabled;
    emailFrom.value = res.settings.emailFrom;
    emailTo.value = res.settings.emailTo;
    failureAlertEmailEnabled.value = res.settings.failureAlertEmailEnabled;
    unrepliedRemindEnabled.value = res.settings.unrepliedRemindEnabled;
    unrepliedRemindMinutes.value = res.settings.unrepliedRemindMinutes;
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "加载 Email 配置失败");
  }
}

async function saveEmailSettings(): Promise<void> {
  emailBusy.value = true;
  try {
    await apiRequest("/api/v1/settings", {
      method: "PATCH",
      body: {
        emailEnabled: emailEnabled.value,
        emailFrom: emailFrom.value.trim(),
        emailTo: emailTo.value.trim(),
        failureAlertEmailEnabled: failureAlertEmailEnabled.value,
        unrepliedRemindEnabled: unrepliedRemindEnabled.value,
        unrepliedRemindMinutes: Math.max(1, Number(unrepliedRemindMinutes.value) || 15),
      },
    });
    emit("notify", "ok", "Email 渠道与未回复提醒配置已保存。");
    await loadEmailSettings();
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "保存 Email 配置失败");
  } finally {
    emailBusy.value = false;
  }
}

async function sendTestEmail(): Promise<void> {
  testBusy.value = true;
  try {
    await apiRequest("/api/v1/settings/test-email", {
      method: "POST",
      body: {
        emailFrom: emailFrom.value.trim(),
        emailTo: emailTo.value.trim(),
      },
    });
    emit("notify", "ok", "测试邮件已提交发送，请查收收件箱。");
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "测试邮件发送失败");
  } finally {
    testBusy.value = false;
  }
}

onMounted(() => {
  void loadEmailSettings();
});
</script>

<template>
  <div class="stack page-flex-fill">
    <div class="subtab-bar">
      <button
        type="button"
        class="tab-pill"
        :class="{ active: activeTab === 'bots' }"
        @click="activeTab = 'bots'"
      >
        Telegram 机器人
      </button>
      <button
        type="button"
        class="tab-pill"
        :class="{ active: activeTab === 'chats' }"
        @click="activeTab = 'chats'"
      >
        收发位置（话题与清理）
      </button>
      <button
        type="button"
        class="tab-pill"
        :class="{ active: activeTab === 'email' }"
        @click="activeTab = 'email'"
      >
        Email 发送与提醒
      </button>
    </div>

    <div v-if="activeTab === 'bots'" class="page-flex-scroll">
      <BotsView
        @notify="(k, m) => emit('notify', k, m)"
        @changed="emit('changed')"
      />
    </div>

    <ChatsView
      v-else-if="activeTab === 'chats'"
      @notify="(k, m) => emit('notify', k, m)"
    />

    <div v-else class="stack page-flex-scroll">
      <header class="card-header">
        <div>
          <h2 class="title">Email 发送与超时未回复提醒</h2>
          <p class="subtitle">
            使用 Cloudflare 原生 <code>SEND_EMAIL</code> 能力，仅向本人已在 Cloudflare Email Routing 验证的邮箱发信
          </p>
        </div>
        <span
          class="badge"
          :class="emailBindingAvailable ? 'badge-ok' : 'badge-warn'"
        >
          {{ emailBindingAvailable ? "SEND_EMAIL 已绑定" : "SEND_EMAIL 未绑定" }}
        </span>
      </header>

      <section class="card stack">
        <form class="stack" @submit.prevent="saveEmailSettings">
          <label class="checkbox-row">
            <input v-model="emailEnabled" type="checkbox" />
            <span>启用 Email 发送渠道（未配置 Cloudflare Email Routing 时保持关闭，不影响现有功能）</span>
          </label>

          <div class="form-grid">
            <label class="field">
              <span>发件人邮箱（已启用 Cloudflare Email Routing 的自有域名地址）</span>
              <input
                v-model="emailFrom"
                type="email"
                placeholder="nexbot@yourdomain.com"
              />
            </label>
            <label class="field">
              <span>收件人邮箱（本人已在 Cloudflare 验证的 Destination Address）</span>
              <input
                v-model="emailTo"
                type="email"
                placeholder="you@example.com"
              />
            </label>
          </div>

          <hr class="divider" />

          <h3 class="section-title">私信超时未回复提醒 & 异常兜底</h3>

          <label class="checkbox-row">
            <input v-model="unrepliedRemindEnabled" type="checkbox" />
            <span>开启 Telegram 私信超时未回复提醒（默认关闭；同一轮未回复只发一次，多会话合并为一封）</span>
          </label>

          <div class="form-grid">
            <label class="field">
              <span>超时等待时间（分钟，默认 15）</span>
              <input
                v-model.number="unrepliedRemindMinutes"
                type="number"
                min="1"
                max="1440"
              />
            </label>
          </div>

          <label class="checkbox-row">
            <input v-model="failureAlertEmailEnabled" type="checkbox" />
            <span>投递失败 / unknown 告警同时通过 Email 兜底通知</span>
          </label>

          <div class="btn-row">
            <button class="button" type="submit" :disabled="emailBusy">
              {{ emailBusy ? "保存中..." : "保存配置" }}
            </button>
            <button
              class="button button-ghost"
              type="button"
              :disabled="testBusy || !emailFrom.trim() || !emailTo.trim()"
              @click="sendTestEmail"
            >
              {{ testBusy ? "发送中..." : "发送测试邮件" }}
            </button>
          </div>
        </form>
      </section>
    </div>
  </div>
</template>
