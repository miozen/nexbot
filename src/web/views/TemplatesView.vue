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

interface ServiceOption {
  serviceKey: string;
  displayName: string;
}

const emit = defineEmits<{
  notify: [kind: "ok" | "warn" | "err", message: string];
}>();

const templates = ref<TemplateRow[]>([]);
const serviceOptions = ref<ServiceOption[]>([]);
const templateKey = ref("");
const serviceKey = ref("");
const title = ref("");
const parseMode = ref<"HTML" | "MarkdownV2">("HTML");
const bodyTemplate = ref("<b>NexBot 通知</b>\n这是一条模板预览消息。");
const showAdvanced = ref(false);
const busy = ref(false);

function serviceNameLabel(key: string | null): string {
  if (!key) return "网关通用";
  return serviceOptions.value.find((s) => s.serviceKey === key)?.displayName ?? key;
}

async function load(): Promise<void> {
  try {
    const [tRes, sRes] = await Promise.all([
      apiRequest<{ templates: TemplateRow[] }>("/api/v1/templates"),
      apiRequest<{ services: ServiceOption[] }>("/api/v1/services"),
    ]);
    templates.value = tRes.templates;
    serviceOptions.value = sRes.services;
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
              <span>模板标题</span>
              <input v-model="title" required placeholder="例如 访客欢迎语" />
            </label>
            <label class="field">
              <span>归属应用</span>
              <select v-model="serviceKey">
                <option value="">网关通用</option>
                <option v-for="s in serviceOptions" :key="s.serviceKey" :value="s.serviceKey">
                  {{ s.displayName }}
                </option>
              </select>
            </label>
          </div>
          <label class="field">
            <span>正文模板</span>
            <textarea v-model="bodyTemplate" rows="5" required></textarea>
          </label>
          <div>
            <button
              type="button"
              class="button button-ghost button-sm"
              @click="showAdvanced = !showAdvanced"
            >
              {{ showAdvanced ? "收起高级选项" : "展开高级选项（模板标识与格式）" }}
            </button>
          </div>
          <div v-if="showAdvanced" class="form-grid card-subtle">
            <label class="field">
              <span>模板标识（留空自动生成）</span>
              <input v-model="templateKey" placeholder="留空自动生成，如 tpl_a1b2c3d4" />
            </label>
            <label class="field">
              <span>解析模式</span>
              <select v-model="parseMode">
                <option value="HTML">HTML（推荐）</option>
                <option value="MarkdownV2">MarkdownV2</option>
              </select>
            </label>
          </div>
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
        <h3 class="section-title">内置 NexBridge 内容同步模块说明</h3>
        <span class="badge badge-ok">已内置启用</span>
      </div>
      <p class="notice">
        12 个内置标签：<code>#日常</code> <code>#灵感</code> <code>#待办</code> <code>#资料</code>
        <code>#技术</code> <code>#项目</code> <code>#工作</code> <code>#财务</code>
        <code>#家族</code> <code>#家庭</code> <code>#健康</code> <code>#旅行</code>
      </p>
      <p class="notice">
        请在「应用 → NexBridge」中点击「配置用途」绑定收件话题与公开/私有频道，并点击「Memos 配置」填写 Memos 地址与 Token 即可使用。
      </p>
    </section>

    <section class="card stack">
      <h3 class="section-title">已保存模板（{{ templates.length }}）</h3>
      <p v-if="templates.length === 0" class="notice">暂无已保存模板。</p>
      <div v-else class="stack">
        <article v-for="t in templates" :key="t.id" class="list-item">
          <div>
            <strong>{{ t.title }}</strong>
            <span class="badge badge-muted" style="margin-left: 0.4rem">{{ serviceNameLabel(t.service_key) }}</span>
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
