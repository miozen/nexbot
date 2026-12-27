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
  auto_delete_hours?: number | null;
  last_seen_at: string;
  source?: "business" | "visitor_contact";
  visitor_display_name?: string | null;
}

const emit = defineEmits<{
  notify: [kind: "ok" | "warn" | "err", message: string];
}>();

const chats = ref<ChatRow[]>([]);
const activeTab = ref<"all" | "private_topic" | "group" | "channel" | "visitor_contact">("all");
const newTopicName = ref("");
const manualChatId = ref("");
const manualTitle = ref("");
const manualType = ref<"channel" | "supergroup" | "group">("channel");
const busy = ref(false);

// Edit modal state
const editingChat = ref<ChatRow | null>(null);
const editChatId = ref("");
const editTopicId = ref("");
const editChatType = ref<"private" | "private_topic" | "group" | "supergroup" | "channel">("channel");
const editTitle = ref("");
const editTopicTitle = ref("");
const editAutoDeleteHours = ref<string>("");

function chatTypeLabel(chatType: string): string {
  if (chatType === "private_topic") return "私聊话题";
  if (chatType === "supergroup") return "超级群";
  if (chatType === "group") return "普通群";
  if (chatType === "channel") return "频道";
  if (chatType === "private") return "私聊";
  return chatType;
}

const visitorCount = computed(
  () => chats.value.filter((c) => c.source === "visitor_contact").length,
);

const filteredChats = computed(() => {
  if (activeTab.value === "all") return chats.value;
  if (activeTab.value === "visitor_contact") {
    return chats.value.filter((c) => c.source === "visitor_contact");
  }
  if (activeTab.value === "group") {
    return chats.value.filter(
      (c) => c.chat_type === "group" || c.chat_type === "supergroup",
    );
  }
  if (activeTab.value === "private_topic") {
    return chats.value.filter(
      (c) => c.chat_type === "private_topic" && c.source !== "visitor_contact",
    );
  }
  return chats.value.filter((c) => c.chat_type === activeTab.value);
});

async function load(): Promise<void> {
  try {
    const res = await apiRequest<{ chats: ChatRow[] }>("/api/v1/chats");
    chats.value = res.chats;
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "加载收发位置失败");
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
    emit("notify", "ok", "已登记收发位置。");
    await load();
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "登记失败");
  } finally {
    busy.value = false;
  }
}

function openEditModal(chat: ChatRow): void {
  editingChat.value = chat;
  editChatId.value = chat.chat_id;
  editTopicId.value = chat.topic_id ?? "";
  editChatType.value = (
    ["private", "private_topic", "group", "supergroup", "channel"].includes(chat.chat_type)
      ? chat.chat_type
      : "channel"
  ) as typeof editChatType.value;
  editTitle.value = chat.title || "";
  editTopicTitle.value = chat.topic_title || "";
  editAutoDeleteHours.value =
    chat.auto_delete_hours != null ? String(chat.auto_delete_hours) : "";
}

async function updateAutoDeleteHours(chat: ChatRow, rawValue: string): Promise<void> {
  const autoDeleteHours = rawValue === "" ? null : Number.parseInt(rawValue, 10);
  busy.value = true;
  try {
    await apiRequest(`/api/v1/chats/${chat.id}`, {
      method: "PATCH",
      body: { autoDeleteHours },
    });
    emit(
      "notify",
      "ok",
      autoDeleteHours === null
        ? "已改为永久保留，并清空该话题的待清理记录。"
        : `已设置自动清理：${autoDeleteHours} 小时后删除新消息。`,
    );
    await load();
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "更新自动清理设置失败");
    await load();
  } finally {
    busy.value = false;
  }
}

async function saveEdit(): Promise<void> {
  if (!editingChat.value) return;
  busy.value = true;
  try {
    const payload: Record<string, unknown> = {
      chatId: editChatId.value.trim(),
      topicId: editTopicId.value.trim() || null,
      chatType: editChatType.value,
      title: editTitle.value,
      topicTitle: editTopicTitle.value,
    };
    if (editingChat.value.source !== "visitor_contact") {
      payload.autoDeleteHours =
        editAutoDeleteHours.value === ""
          ? null
          : Number.parseInt(editAutoDeleteHours.value, 10);
    }
    await apiRequest(`/api/v1/chats/${editingChat.value.id}`, {
      method: "PATCH",
      body: payload,
    });
    editingChat.value = null;
    emit("notify", "ok", "已更新收发位置配置。");
    await load();
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "更新失败");
  } finally {
    busy.value = false;
  }
}

async function removeChat(id: string): Promise<void> {
  try {
    await apiRequest(`/api/v1/chats/${id}`, { method: "DELETE" });
    emit("notify", "ok", "已移除该收发位置。");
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
  <div class="stack page-flex-fill">
    <header class="card-header">
      <div>
        <h2 class="title">收发位置</h2>
        <p class="subtitle">管理机器人可收发消息的私聊话题、群组与频道，并在新建或改名话题时自动记录</p>
      </div>
      <button class="button button-ghost" type="button" @click="load">刷新</button>
    </header>

    <div class="form-grid">
      <section class="card stack">
        <h3 class="section-title">新建管理员私聊业务话题</h3>
        <p class="notice">
          前提：需先在 Telegram <code>@BotFather</code> → <code>Bot Settings</code> 开启 <code>Threaded Mode</code>，并在「机器人」执行一次连通探测。
        </p>
        <form class="row" style="flex-wrap: wrap" @submit.prevent="createTopic">
          <input
            v-model="newTopicName"
            style="flex: 1; min-width: 180px; padding: 0.45rem 0.6rem; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); color: var(--text)"
            placeholder="例如 NexBridge 内容同步"
          />
          <button class="button" type="submit" :disabled="busy">创建话题</button>
        </form>
      </section>

      <section class="card stack">
        <h3 class="section-title">手动登记频道 / 群组</h3>
        <form class="row" style="flex-wrap: wrap" @submit.prevent="registerManualChat">
          <input
            v-model="manualChatId"
            style="flex: 1; min-width: 140px; padding: 0.45rem 0.6rem; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); color: var(--text)"
            placeholder="-100123456"
          />
          <input
            v-model="manualTitle"
            style="flex: 1; min-width: 150px; padding: 0.45rem 0.6rem; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); color: var(--text)"
            placeholder="显示名称（方便后续辨认）"
          />
          <select
            v-model="manualType"
            style="padding: 0.45rem 0.6rem; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); color: var(--text)"
          >
            <option value="channel">频道</option>
            <option value="supergroup">超级群</option>
            <option value="group">普通群</option>
          </select>
          <button class="button" type="submit" :disabled="busy">添加</button>
        </form>
      </section>
    </div>

    <section class="card stack card-flex-fill">
      <div class="tabs">
        <button class="tab" :class="{ active: activeTab === 'all' }" type="button" @click="activeTab = 'all'">
          全部 ({{ chats.length }})
        </button>
        <button class="tab" :class="{ active: activeTab === 'private_topic' }" type="button" @click="activeTab = 'private_topic'">
          业务私聊话题
        </button>
        <button class="tab" :class="{ active: activeTab === 'group' }" type="button" @click="activeTab = 'group'">
          群组 / 超级群
        </button>
        <button class="tab" :class="{ active: activeTab === 'channel' }" type="button" @click="activeTab = 'channel'">
          频道
        </button>
        <button
          v-if="visitorCount > 0"
          class="tab"
          :class="{ active: activeTab === 'visitor_contact' }"
          type="button"
          @click="activeTab = 'visitor_contact'"
        >
          访客私信话题 ({{ visitorCount }})
        </button>
      </div>

      <p class="notice">
        自动清理说明：到期后将删除该话题内发出和收到的消息（同步失败或尚未点同步的内容同样会删）；经网关置顶的消息不删，群组话题需机器人具备删除消息权限。
      </p>

      <p v-if="filteredChats.length === 0" class="notice">暂无收发位置记录。</p>
      <div v-else class="table-wrap table-scroll-fill">
        <table class="data-table">
          <thead>
            <tr>
              <th>类型与来源</th>
              <th>名称 / 话题</th>
              <th>位置编号</th>
              <th>自动清理</th>
              <th>发送权限</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="c in filteredChats" :key="c.id">
              <td>
                <div class="row" style="gap: 0.35rem; flex-wrap: wrap">
                  <span class="badge badge-muted">{{ chatTypeLabel(c.chat_type) }}</span>
                  <span
                    v-if="c.source === 'visitor_contact'"
                    class="badge badge-warn"
                  >
                    访客私信
                  </span>
                  <span v-else class="badge badge-ok">业务位置</span>
                </div>
              </td>
              <td>
                <strong>{{ c.topic_title || c.title || "未命名位置" }}</strong>
                <div v-if="c.topic_title && c.title" class="notice">{{ c.title }}</div>
                <div v-if="c.source === 'visitor_contact' && c.visitor_display_name" class="notice">
                  访客：{{ c.visitor_display_name }}
                </div>
              </td>
              <td>
                <code>{{ c.chat_id }}</code>
                <span v-if="c.topic_id"> / <code>#{{ c.topic_id }}</code></span>
              </td>
              <td>
                <span v-if="c.source === 'visitor_contact'" class="notice">-</span>
                <select
                  v-else
                  :value="c.auto_delete_hours != null ? String(c.auto_delete_hours) : ''"
                  :disabled="busy"
                  style="padding: 0.3rem 0.45rem; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); color: var(--text); font-size: 0.82rem"
                  @change="updateAutoDeleteHours(c, ($event.target as HTMLSelectElement).value)"
                >
                  <option value="">永久</option>
                  <option value="6">6 小时</option>
                  <option value="24">24 小时</option>
                  <option value="47">47 小时</option>
                </select>
              </td>
              <td>
                <span class="badge" :class="c.bot_can_send ? 'badge-ok' : 'badge-err'">
                  {{ c.bot_can_send ? "可发" : "禁发" }}
                </span>
              </td>
              <td>
                <div class="actions-row">
                  <button class="button button-ghost button-sm" type="button" @click="openEditModal(c)">
                    编辑
                  </button>
                  <button class="button button-danger button-sm" type="button" @click="removeChat(c.id)">
                    删除
                  </button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <div v-if="editingChat" class="modal-backdrop" @click.self="editingChat = null">
      <div class="modal-dialog stack">
        <h3 class="section-title">编辑收发位置</h3>
        <p class="notice">修改会话编号或话题编号时，已绑定到该位置的消息去向会自动同步更新。</p>
        <form class="stack" @submit.prevent="saveEdit">
          <div class="form-grid">
            <label class="field">
              <span>位置类型</span>
              <select v-model="editChatType">
                <option value="channel">频道</option>
                <option value="supergroup">超级群</option>
                <option value="group">普通群</option>
                <option value="private_topic">私聊话题</option>
                <option value="private">私聊</option>
              </select>
            </label>
            <label class="field">
              <span>会话编号（Chat ID）</span>
              <input v-model="editChatId" required placeholder="-100123456" />
            </label>
          </div>
          <div class="form-grid">
            <label class="field">
              <span>话题编号（Topic ID，可选）</span>
              <input v-model="editTopicId" placeholder="留空表示整个会话" />
            </label>
            <label class="field">
              <span>会话 / 群组 / 频道名称</span>
              <input v-model="editTitle" placeholder="例如 合租交流群 或 管理员私聊" />
            </label>
          </div>
          <label class="field">
            <span>话题名称（可选，修改后同步更新 Telegram 话题名）</span>
            <input v-model="editTopicTitle" placeholder="例如 NexBridge 暂存区" />
          </label>
          <label v-if="editingChat.source !== 'visitor_contact'" class="field">
            <span>自动清理（仅影响之后的新消息；同步失败或尚未点同步的内容同样会删）</span>
            <select v-model="editAutoDeleteHours">
              <option value="">永久</option>
              <option value="6">6 小时</option>
              <option value="24">24 小时</option>
              <option value="47">47 小时</option>
            </select>
          </label>
          <div class="modal-footer">
            <button class="button button-ghost" type="button" @click="editingChat = null">
              取消
            </button>
            <button class="button" type="submit" :disabled="busy">保存</button>
          </div>
        </form>
      </div>
    </div>
  </div>
</template>
