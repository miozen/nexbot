<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { apiRequest, setCsrfToken, setUnauthorizedHandler } from "./api/client";
import FloatingNotice, { type NoticeItem } from "./components/FloatingNotice.vue";
import NavIcon, { type NavIconName } from "./components/NavIcon.vue";
import AuthGateView, { type AuthStatusPayload } from "./views/AuthGateView.vue";
import ChannelsView from "./views/ChannelsView.vue";
import JobsView from "./views/JobsView.vue";
import MessagesView from "./views/MessagesView.vue";
import OverviewView from "./views/OverviewView.vue";
import RoutesHubView from "./views/RoutesHubView.vue";
import ServicesView from "./views/ServicesView.vue";
import SettingsView from "./views/SettingsView.vue";

type MenuKey =
  | "overview"
  | "messages"
  | "channels"
  | "services"
  | "routes"
  | "jobs"
  | "settings";

const MENU_GROUPS: Array<{
  label: string;
  items: Array<{ key: MenuKey; label: string; icon: NavIconName }>;
}> = [
  {
    label: "日常",
    items: [
      { key: "overview", label: "概览", icon: "overview" },
      { key: "messages", label: "消息中心", icon: "chats" },
    ],
  },
  {
    label: "网关配置",
    items: [
      { key: "channels", label: "渠道管理", icon: "bots" },
      { key: "services", label: "应用管理", icon: "services" },
      { key: "routes", label: "路由规则", icon: "routes" },
    ],
  },
  {
    label: "运维与设置",
    items: [
      { key: "jobs", label: "投递记录", icon: "jobs" },
      { key: "settings", label: "系统设置", icon: "settings" },
    ],
  },
];

const loadingStatus = ref(true);
const authStatus = ref<AuthStatusPayload | null>(null);
const activeMenu = ref<MenuKey>("overview");
const channelInitialTab = ref<"bots" | "chats" | "email">("bots");
const drawerOpen = ref(false);
const notice = ref<NoticeItem | null>(null);
let noticeSeq = 0;

const currentMenuLabel = computed(() => {
  for (const g of MENU_GROUPS) {
    const hit = g.items.find((i) => i.key === activeMenu.value);
    if (hit) return hit.label;
  }
  return "概览";
});

function applyTheme(theme: "system" | "light" | "dark"): void {
  const root = document.documentElement;
  if (theme === "system") {
    root.removeAttribute("data-theme");
  } else {
    root.setAttribute("data-theme", theme);
  }
}

function pushNotice(kind: "ok" | "warn" | "err", message: string): void {
  noticeSeq += 1;
  notice.value = { id: noticeSeq, kind, message };
}

async function refreshAuthStatus(): Promise<void> {
  loadingStatus.value = true;
  try {
    const res = await apiRequest<AuthStatusPayload>("/api/v1/auth/status", {
      skipAuthRedirect: true,
    });
    authStatus.value = res;
    setCsrfToken(res.csrfToken);
    applyTheme(res.theme);
  } catch (err) {
    pushNotice("err", err instanceof Error ? err.message : "连接 NexBot 服务失败");
  } finally {
    loadingStatus.value = false;
  }
}

async function logout(): Promise<void> {
  try {
    await apiRequest("/api/v1/auth/logout", { method: "POST", skipAuthRedirect: true });
  } catch {
    // ignore
  }
  setCsrfToken(null);
  drawerOpen.value = false;
  await refreshAuthStatus();
}

function selectMenu(key: string): void {
  if (key === "bots") {
    channelInitialTab.value = "bots";
    activeMenu.value = "channels";
  } else if (key === "chats") {
    channelInitialTab.value = "chats";
    activeMenu.value = "channels";
  } else if (key === "email") {
    channelInitialTab.value = "email";
    activeMenu.value = "channels";
  } else if (key === "contacts") {
    activeMenu.value = "messages";
  } else if (key === "templates") {
    activeMenu.value = "routes";
  } else {
    activeMenu.value = key as MenuKey;
  }
  drawerOpen.value = false;
}

function onKeyDown(e: KeyboardEvent): void {
  if (e.key === "Escape" && drawerOpen.value) {
    drawerOpen.value = false;
  }
}

onMounted(() => {
  window.addEventListener("keydown", onKeyDown);
  setUnauthorizedHandler(() => {
    setCsrfToken(null);
    if (authStatus.value) {
      authStatus.value = { ...authStatus.value, authenticated: false, csrfToken: null };
    }
    pushNotice("warn", "会话已过期，请重新登录。");
  });
  void refreshAuthStatus();
});

onBeforeUnmount(() => {
  window.removeEventListener("keydown", onKeyDown);
  setUnauthorizedHandler(null);
});
</script>

<template>
  <FloatingNotice :notice="notice" @close="notice = null" />

  <main v-if="loadingStatus && !authStatus" class="auth-wrap">
    <section class="card stack">
      <div class="brand-lockup">
        <img class="brand-logo" src="/favicon.svg" alt="NexBot" />
        <div>
          <h1 class="title">NexBot</h1>
          <p class="subtitle">正在检测运行时与会话状态...</p>
        </div>
      </div>
    </section>
  </main>

  <AuthGateView
    v-else-if="authStatus && !authStatus.authenticated"
    :status="authStatus"
    @authenticated="refreshAuthStatus"
    @refresh="refreshAuthStatus"
  />

  <div v-else-if="authStatus" class="app-shell">
    <div
      v-if="drawerOpen"
      class="drawer-backdrop"
      @click="drawerOpen = false"
    ></div>

    <aside class="sidebar" :class="{ open: drawerOpen }">
      <div class="brand-lockup">
        <img class="brand-logo" src="/favicon.svg" alt="NexBot" />
        <div>
          <h1 class="title" style="font-size: 1.05rem">NexBot</h1>
          <p class="subtitle" style="font-size: 0.74rem">统一消息网关</p>
        </div>
      </div>

      <span v-if="authStatus.maintenanceMode" class="badge badge-warn">
        维护模式
      </span>

      <nav class="sidebar-nav" aria-label="主导航">
        <div v-for="group in MENU_GROUPS" :key="group.label" class="stack" style="gap: 0.2rem">
          <div class="nav-group-label">{{ group.label }}</div>
          <button
            v-for="item in group.items"
            :key="item.key"
            type="button"
            class="nav-item"
            :class="{ active: activeMenu === item.key }"
            @click="selectMenu(item.key)"
          >
            <NavIcon :name="item.icon" />
            <span>{{ item.label }}</span>
          </button>
        </div>
      </nav>

      <div class="sidebar-footer">
        <div class="active-bot-pill">
          主机器人：
          <strong>{{ authStatus.activeBotName ?? "未配置" }}</strong>
          <div v-if="authStatus.activeBotUsername" class="notice" style="font-size: 0.74rem">
            @{{ authStatus.activeBotUsername }}
          </div>
        </div>
        <button class="button button-ghost" type="button" @click="logout">
          <NavIcon name="logout" />
          <span>退出登录</span>
        </button>
      </div>
    </aside>

    <div class="main-shell">
      <header class="mobile-topbar">
        <button
          class="button button-ghost button-sm"
          type="button"
          aria-label="打开菜单"
          @click="drawerOpen = !drawerOpen"
        >
          <NavIcon name="menu" />
        </button>
        <strong>NexBot · {{ currentMenuLabel }}</strong>
        <img class="brand-logo" style="width: 1.5rem; height: 1.5rem" src="/favicon.svg" alt="NexBot" />
      </header>

      <main
        class="page-wide"
        :class="{
          'page-full': activeMenu === 'messages',
          'page-viewport':
            activeMenu === 'jobs' ||
            activeMenu === 'routes' ||
            activeMenu === 'channels',
        }"
      >
        <OverviewView
          v-if="activeMenu === 'overview'"
          @navigate="selectMenu"
          @notify="pushNotice"
        />
        <MessagesView
          v-else-if="activeMenu === 'messages'"
          @notify="pushNotice"
        />
        <ChannelsView
          v-else-if="activeMenu === 'channels'"
          :initial-tab="channelInitialTab"
          @notify="pushNotice"
          @changed="refreshAuthStatus"
        />
        <ServicesView
          v-else-if="activeMenu === 'services'"
          @notify="pushNotice"
        />
        <RoutesHubView
          v-else-if="activeMenu === 'routes'"
          @notify="pushNotice"
        />
        <JobsView
          v-else-if="activeMenu === 'jobs'"
          @notify="pushNotice"
        />
        <SettingsView
          v-else-if="activeMenu === 'settings'"
          @notify="pushNotice"
          @theme-changed="applyTheme"
          @changed="refreshAuthStatus"
        />
      </main>
    </div>
  </div>
</template>
