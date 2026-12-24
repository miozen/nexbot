<script setup lang="ts">
import { onMounted, ref } from "vue";
import { apiRequest } from "../api/client";

interface TemplateRow {
  id: string;
  template_key: string;
  service_key: string | null;
  title: string;
  body_template: string;
  parse_mode: string;
  updated_at: string;
}

const emit = defineEmits<{
  notify: [kind: "ok" | "warn" | "err", message: string];
}>();

const templates = ref<TemplateRow[]>([]);
const templateKey = ref("");
const serviceKey = ref("");
const title = ref("");
const parseMode = ref<"HTML" | "MarkdownV2">("HTML");
const bodyTemplate = ref("<b>NexBot 通知</b>\n这是一条模板预览消息。");
const busy = ref(false);

async function load(): Promise<void> {
  try {
    const res = await apiRequest<{ templates: TemplateRow[] }>("/api/v1/templates");
    templates.value = res.templates;
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "加载模板失败");
  }
}

function selectTemplate(t: TemplateRow): void {
  templateKey.value = t.template_key;
  serviceKey.value = t.service_key ?? "";
  title.value = t.title;
  parseMode.value = t.parse_mode === "MarkdownV2" ? "MarkdownV2" : "HTML";
  bodyTemplate.value = t.body_template;
}

async function saveTemplate(): Promise<void> {
  busy.value = true;
  try {
    await apiRequest("/api/v1/templates", {
      method: "POST",
      body: {
        templateKey: templateKey.value,
        serviceKey: serviceKey.value || null,
        title: title.value,
        parseMode: parseMode.value,
        bodyTemplate: bodyTemplate.value,
      },
    });
    emit("notify", "ok", "消息模板已保存。");
    await load();
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "保存模板失败");
  } finally {
    busy.value = false;
  }
}

async function testSend(): Promise<void> {
  busy.value = true;
  try {
    await apiRequest("/api/v1/templates/test-send", {
      method: "POST",
      body: { text: bodyTemplate.value, parseMode: parseMode.value },
    });
    emit("notify", "ok", "已试发至管理员私聊。");
  } catch (err) {
    emit("notify", "err", err instanceof Error ? err.message : "试发失败");
  } finally {
    busy.value = false;
  }
}

async function deleteTemplate(id: string): Promise<void> {
  try {
    await apiRequest(`/api/v1/templates/${id}`, { method: "DELETE" });
    emit("notify", "ok", "已删除模板。");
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
        <h2 class="title">消息模板</h2>
        <p class="subtitle">通用通知模板编辑、Telegram 气泡实时预览与管理员私聊试发</p>
      </div>
    </header>

    <div class="form-grid">
      <section class="card stack">
        <h3 class="section-title">模板编辑</h3>
        <form class="stack" @submit.prevent="saveTemplate">
          <div class="form-grid">
            <label class="field">
              <span>templateKey</span>
              <input v-model="templateKey" required placeholder="例如 contact.welcome" />
            </label>
            <label class="field">
              <span>标题</span>
              <input v-model="title" required placeholder="例如 访客欢迎语" />
            </label>
          </div>
          <div class="form-grid">
            <label class="field">
              <span>关联服务（可选）</span>
              <input v-model="serviceKey" placeholder="留空表示网关通用" />
            </label>
            <label class="field">
              <span>解析模式</span>
              <select v-model="parseMode">
                <option value="HTML">HTML</option>
                <option value="MarkdownV2">MarkdownV2</option>
              </select>
            </label>
          </div>
          <label class="field">
            <span>正文模板</span>
            <textarea v-model="bodyTemplate" rows="5" required></textarea>
          </label>
          <div class="actions-row">
            <button class="button" type="submit" :disabled="busy">保存模板</button>
            <button class="button button-ghost" type="button" :disabled="busy" @click="testSend">
              试发到管理员私聊
            </button>
          </div>
        </form>
      </section>

      <section class="card stack">
        <h3 class="section-title">Telegram 消息预览</h3>
        <div class="tg-preview-bubble">{{ bodyTemplate }}</div>
        <p class="notice">
          提示：实际发送时会对动态变量执行 HTML 安全转义（防注入），并支持长文本按行自动拆分。
        </p>
      </section>
    </div>

    <section class="card stack">
      <div class="card-header">
        <h3 class="section-title">内置 NexBridge 内容同步模块摘要（NB-D15）</h3>
        <span class="badge badge-ok">已内置 · nexbridge_builtin</span>
      </div>
      <p class="notice">
        12 个内置标签：<code>#日常</code> <code>#灵感</code> <code>#待办</code> <code>#资料</code>
        <code>#技术</code> <code>#项目</code> <code>#工作</code> <code>#财务</code>
        <code>#家族</code> <code>#家庭</code> <code>#健康</code> <code>#旅行</code>
      </p>
      <p class="notice">
        请在「消息路由」配置 3 条逻辑路由键即可启用：入站暂存话题 <code>nexbridge.inbox</code>（策略 <code>admin_only</code>）、公开同步频道 <code>nexbridge.channel.public</code>、私有存档频道 <code>nexbridge.channel.private</code>；并在 Cloudflare Secrets 配置 <code>MEMOS_BASE_URL</code> 与 <code>MEMOS_TOKEN</code>。
      </p>
    </section>

    <section class="card stack">
      <h3 class="section-title">已保存模板（{{ templates.length }}）</h3>
      <p v-if="templates.length === 0" class="notice">暂无已保存模板。</p>
      <div v-else class="stack">
        <article v-for="t in templates" :key="t.id" class="list-item">
          <div>
            <strong>{{ t.title }}</strong> · <code>{{ t.template_key }}</code>
            <span class="badge badge-muted" style="margin-left: 0.4rem">{{ t.parse_mode }}</span>
          </div>
          <div class="actions-row">
            <button class="button button-ghost button-sm" type="button" @click="selectTemplate(t)">
              载入编辑
            </button>
            <button class="button button-danger button-sm" type="button" @click="deleteTemplate(t.id)">
              删除
            </button>
          </div>
        </article>
      </div>
    </section>
  </div>
</template>
