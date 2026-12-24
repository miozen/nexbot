<script setup lang="ts">
import { onBeforeUnmount, watch } from "vue";

export interface NoticeItem {
  id: number;
  kind: "ok" | "warn" | "err";
  message: string;
}

const props = defineProps<{
  notice: NoticeItem | null;
}>();

const emit = defineEmits<{
  close: [];
}>();

let timer: ReturnType<typeof setTimeout> | null = null;

function clearTimer(): void {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
}

function durationFor(kind: NoticeItem["kind"]): number {
  if (kind === "err") return 10000;
  if (kind === "warn") return 7000;
  return 4000;
}

function scheduleAutoClose(item: NoticeItem | null): void {
  clearTimer();
  if (!item) return;
  timer = setTimeout(() => {
    emit("close");
  }, durationFor(item.kind));
}

watch(
  () => props.notice,
  (next) => {
    scheduleAutoClose(next);
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  clearTimer();
});
</script>

<template>
  <div
    v-if="notice"
    class="floating-notice"
    :class="`floating-notice-${notice.kind}`"
    role="status"
    @mouseenter="clearTimer"
    @mouseleave="scheduleAutoClose(notice)"
  >
    <span class="floating-notice-text">{{ notice.message }}</span>
    <button
      class="floating-notice-close"
      type="button"
      aria-label="关闭提示"
      @click="emit('close')"
    >
      ×
    </button>
  </div>
</template>
