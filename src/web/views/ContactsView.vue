<script setup lang="ts">
import { onMounted, ref } from "vue";
import { apiRequest } from "../api/client";
import { formatLocalDateTime } from "../utils/format";

interface ContactItem {
  id: string;
  bot_id: string;
  visitor_tg_user_id: string;
  visitor_username: string | null;
  visitor_display_name: string;
  admin_topic_id: string | null;
  is_blocked: number;
  blocked_reason: string | null;
  last_active_at: string;
}

const emit = defineEmits<{
  notify: [kind: "ok" | "warn" | "err", message: string];
}>();

const contactEnabled = ref(true);
const perMin = ref(6);
const perHour = ref(30);
const contacts = ref<ContactItem[]>([]);
const busy = ref(false);

async function load(): Promise<void> {
  try {
    const res = await apiRequest<{
      settings: {
        contactEnabled: boolean;
        contactRateLimitPerMin: number;
        contactRateLimitPerHour: number;
      };
      contacts: ContactItem[];
    }>("/api/v1/contacts");
    contactEnabled.value = res.settings.contactEnabled;
    perMin.value = res.settings.contactRateLimitPerMin;
    perHour.value = res.settings.contactRateLimitPerHour;
    contacts.value = res.contacts;
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "加载访客私信失败");
  }
}

async function saveSettings(): Promise<void> {
  busy.value = true;
  try {
    await apiRequest("/api/v1/contacts/settings", {
      method: "PATCH",
      body: {
        contactEnabled: contactEnabled.value,
        contactRateLimitPerMin: Number(perMin.value) || 6,
        contactRateLimitPerHour: Number(perHour.value) || 30,
      },
    });
    emit("notify", "ok", "已保存访客私信开关与限流配置。");
    await load();
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "保存失败");
  } finally {
    busy.value = false;
  }
}

async function toggleBlock(item: ContactItem): Promise<void> {
  busy.value = true;
  try {
    await apiRequest(`/api/v1/contacts/${item.id}/block`, {
      method: "POST",
      body: {
        blocked: item.is_blocked !== 1,
        reason: item.is_blocked !== 1 ? "管理员手动拉黑" : undefined,
      },
    });
    emit("notify", "ok", item.is_blocked === 1 ? "已解除拉黑。" : "已拉黑该访客。");
    await load();
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "操作失败");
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
        <h2 class="title">访客私信</h2>
        <p class="subtitle">管理访客与管理员之间的双向私信中转、限流与黑名单（不长期存储聊天正文）</p>
      </div>
      <button class="button button-ghost" type="button" @click="load">刷新</button>
    </header>

    <section class="card stack">
      <h3 class="section-title">全局开关与限流阈值</h3>
      <form class="stack" @submit.prevent="saveSettings">
        <label class="checkbox-row">
          <input v-model="contactEnabled" type="checkbox" />
          <span>开启访客私信（取消勾选并保存即全局关闭，拒收所有非管理员私聊）</span>
        </label>
        <div class="form-grid">
          <label class="field">
            <span>单访客每分钟上限</span>
            <input v-model.number="perMin" type="number" min="1" />
          </label>
          <label class="field">
            <span>单访客每小时上限</span>
            <input v-model.number="perHour" type="number" min="1" />
          </label>
        </div>
        <div>
          <button class="button" type="submit" :disabled="busy">保存配置</button>
        </div>
      </form>
    </section>

    <section class="card stack">
      <h3 class="section-title">访客会话列表（{{ contacts.length }}）</h3>
      <p v-if="contacts.length === 0" class="notice">暂无访客私信记录。</p>
      <div v-else class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>访客</th>
              <th>Telegram 编号</th>
              <th>对应回复位置</th>
              <th>最后活跃</th>
              <th>状态</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="c in contacts" :key="c.id">
              <td>
                <strong>{{ c.visitor_display_name || "未命名" }}</strong>
                <span v-if="c.visitor_username" class="notice"> (@{{ c.visitor_username }})</span>
              </td>
              <td><code>{{ c.visitor_tg_user_id }}</code></td>
              <td><code>{{ c.admin_topic_id ? `私聊话题 #${c.admin_topic_id}` : "普通私聊（引用回复即可回传）" }}</code></td>
              <td>{{ formatLocalDateTime(c.last_active_at) }}</td>
              <td>
                <span class="badge" :class="c.is_blocked ? 'badge-err' : 'badge-ok'">
                  {{ c.is_blocked ? "已拉黑" : "正常" }}
                </span>
              </td>
              <td>
                <button
                  class="button button-sm"
                  :class="c.is_blocked ? 'button-ghost' : 'button-danger'"
                  type="button"
                  :disabled="busy"
                  @click="toggleBlock(c)"
                >
                  {{ c.is_blocked ? "解除拉黑" : "拉黑" }}
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  </div>
</template>
