<script setup lang="ts">
import { ref } from "vue";
import RoutesView from "./RoutesView.vue";
import TemplatesView from "./TemplatesView.vue";

const emit = defineEmits<{
  notify: [kind: "ok" | "warn" | "err", message: string];
}>();

const activeTab = ref<"routes" | "templates">("routes");
</script>

<template>
  <div class="stack page-flex-fill">
    <div class="subtab-bar">
      <button
        type="button"
        class="tab-pill"
        :class="{ active: activeTab === 'routes' }"
        @click="activeTab = 'routes'"
      >
        路由规则
      </button>
      <button
        type="button"
        class="tab-pill"
        :class="{ active: activeTab === 'templates' }"
        @click="activeTab = 'templates'"
      >
        消息模板
      </button>
    </div>

    <RoutesView
      v-if="activeTab === 'routes'"
      @notify="(k, m) => emit('notify', k, m)"
    />
    <div v-else class="page-flex-scroll">
      <TemplatesView @notify="(k, m) => emit('notify', k, m)" />
    </div>
  </div>
</template>
