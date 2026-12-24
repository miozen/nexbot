<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { apiRequest } from "../api/client";

interface ChatRow {
  id: string;
  bot_id: string;
  chat_id: string;
  topic_id: string | null;
  chat_type: string;
  title: string;
  topic_title: string;
  bot_can_send: number;
  bot_can_pin: number;
  is_active: number;
  last_seen_at: string;
}

const emit = defineEmits<{
  notify: [kind: "ok" | "warn" | "err", message: string];
}>();

const chats = ref<ChatRow[]>([]);
const activeTab = ref<"all" | "private_topic" | "group" | "channel">("all");
const newTopicName = ref("");
const manualChatId = ref("");
const manualTitle = ref("");
const manualType = ref<"channel" | "supergroup" | "group">("channel");
const busy = ref(false);

const filteredChats = computed(() => {
  if (activeTab.value === "all") return chats.value;
  if (activeTab.value === "group") {
    return chats.value.filter(
      (c) => c.chat_type === "group" || c.chat_type === "supergroup",
    );
  }
  return chats.value.filter((c) => c.chat_type === activeTab.value);
});

async function load(): Promise<void> {
  try {
    const res = await apiRequest<{ chats: ChatRow[] }>("/api/v1/chats");
    chats.value = res.chats;
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "加载会话目标失败");
  }
}

async function createTopic(): Promise<void> {
  if (!newTopicName.value.trim()) return;
  busy.value = true;
  try {
    await apiRequest("/api/v1/chats/topics", {
      method: "POST",
      body: { name: newTopicName.value.trim() },
    });
    newTopicName.value = "";
    emit("notify", "ok", "已在管理员私聊创建业务话题。");
    await load();
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "创建话题失败");
  } finally {
    busy.value = false;
  }
}

async function registerManualChat(): Promise<void> {
  if (!manualChatId.value.trim()) return;
  busy.value = true;
  try {
    await apiRequest("/api/v1/chats", {
      method: "POST",
      body: {
        chatId: manualChatId.value.trim(),
        title: manualTitle.value.trim(),
        chatType: manualType.value,
      },
    });
    manualChatId.value = "";
    manualTitle.value = "";
    emit("notify", "ok", "已登记会话目标。");
    await load();
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "登记失败");
  } finally {
    busy.value = false;
  }
}

async function removeChat(id: string): Promise<void> {
  try {
    await apiRequest(`/api/v1/chats/${id}`, { method: "DELETE" });
    emit("notify", "ok", "已移除会话记录。");
    await load();
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "删除失败");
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
        <h2 class="title">会话与话题</h2>
        <p class="subtitle">管理私聊业务话题、群组/超级群与频道目标</p>
      </div>
      <button class="button button-ghost" type="button" @click="load">刷新</button>
    </header>

    <div class="form-grid">
      <section class="card stack">
        <h3 class="section-title">新建管理员私聊业务话题</h3>
        <form class="row" @submit.prevent="createTopic">
          <input
            v-model="newTopicName"
            style="flex: 1; padding: 0.45rem 0.6rem; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); color: var(--text)"
            placeholder="例如 NexBridge 内容同步"
          />
          <button class="button" type="submit" :disabled="busy">创建话题</button>
        </form>
      </section>

      <section class="card stack">
        <h3 class="section-title">手动登记频道 / 群组</h3>
        <form class="row" @submit.prevent="registerManualChat">
          <input
            v-model="manualChatId"
            style="width: 150px; padding: 0.45rem 0.6rem; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); color: var(--text)"
            placeholder="-100123456"
          />
          <input
            v-model="manualTitle"
            style="flex: 1; padding: 0.45rem 0.6rem; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); color: var(--text)"
            placeholder="名称"
          />
          <select
            v-model="manualType"
            style="padding: 0.45rem 0.6rem; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); color: var(--text)"
          >
            <option value="channel">频道</option>
            <option value="supergroup">超级群</option>
            <option value="group">普通群</option>
          </select>
          <button class="button" type="submit" :disabled="busy">登记</button>
        </form>
      </section>
    </div>

    <section class="card stack">
      <div class="tabs">
        <button class="tab" :class="{ active: activeTab === 'all' }" type="button" @click="activeTab = 'all'">
          全部 ({{ chats.length }})
        </button>
        <button class="tab" :class="{ active: activeTab === 'private_topic' }" type="button" @click="activeTab = 'private_topic'">
          私聊话题
        </button>
        <button class="tab" :class="{ active: activeTab === 'group' }" type="button" @click="activeTab = 'group'">
          群组 / 超级群
        </button>
        <button class="tab" :class="{ active: activeTab === 'channel' }" type="button" @click="activeTab = 'channel'">
          频道
        </button>
      </div>

      <p v-if="filteredChats.length === 0" class="notice">暂无会话记录。</p>
      <div v-else class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>类型</th>
              <th>标题 / 话题</th>
              <th>Chat ID / Topic ID</th>
              <th>权限</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="c in filteredChats" :key="c.id">
              <td><span class="badge badge-muted">{{ c.chat_type }}</span></td>
              <td>{{ c.topic_title || c.title || "-" }}</td>
              <td>
                <code>{{ c.chat_id }}</code>
                <span v-if="c.topic_id"> / <code>#{{ c.topic_id }}</code></span>
              </td>
              <td>
                <span class="badge" :class="c.bot_can_send ? 'badge-ok' : 'badge-err'">
                  {{ c.bot_can_send ? "可发" : "禁发" }}
                </span>
              </td>
              <td>
                <button class="button button-danger button-sm" type="button" @click="removeChat(c.id)">
                  删除
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  </div>
</template>
