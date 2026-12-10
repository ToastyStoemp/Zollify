<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { roleAtLeast } from '@zollify/sdk';
import { CORE_NAV, buildSections, placeModuleEntry, sectionOf, type NavEntry, type NavSection } from './lib/nav';
import {
  authFetch,
  currentAccount,
  getDeviceAccount,
  visibleEvents,
  loadNotifications,
  lockTill,
  localMode,
  tillLocked,
  canLockTill,
  markNotificationsRead,
  notifications,
  pendingCount,
  realtimeConnected,
  unreadNotifications,
  urgentNotifications,
  anyUnreadNotifications,
  syncNow,
  syncProgress,
  syncState,
  toasts,
  updateOffer,
  type Toast,
} from '@zollify/platform';
import { booted, contributions, events, signOutAndReload } from './boot';
import { openProblemErrors, refreshProblemCount } from './lib/problems';
import { appLock } from './lib/app-lock-state';
// A phone-only shop's app lock: its screen loads only on a phone that uses it.
const LocalLockScreen = defineAsyncComponent(() => import('./views/LocalLockScreen.vue'));
import ConfirmDialog from './views/ConfirmDialog.vue';
import LockScreen from './views/LockScreen.vue';
import FeedbackDialog from './components/FeedbackDialog.vue';
import UpdateBanner from './components/UpdateBanner.vue';
import GoToSearch from './components/GoToSearch.vue';
import { Icon, ModalShell, ZSheet } from '@zollify/ui';
import { isStore, sellsAt, type AppNotification } from '@zollify/shared';

const account = currentAccount;
const route = useRoute();

/** First-run setup gets the whole screen; the nav would only bounce back to it. */
const build = typeof __ZOLLIFY_VERSION__ === 'string' ? __ZOLLIFY_VERSION__ : 'dev';

// Send feedback, and the server's Discord (only when DISCORD_INVITE_URL is set there).
const feedbackOpen = ref(false);
const discordUrl = ref<string | null>(null);
onMounted(async () => {
  if (localMode.value) return;
  try {
    discordUrl.value = ((await authFetch('/support')) as { discordUrl: string | null }).discordUrl;
  } catch {
    /* no link offline - the button just stays away */
  }
});
const settingUp = computed(() => route.name === 'welcome' || route.name === 'local-setup' || route.meta.bare === true);

function runToastAction(toast: Toast) {
  toast.action?.onClick();
  const i = toasts.findIndex((t) => t.id === toast.id);
  if (i >= 0) toasts.splice(i, 1);
}

/**
 * Laid out the way a shop admin is: a short list of top-level sections, each
 * with an icon, and the section you are in unfolds its pages underneath. A
 * module's screen sits inside the section for the job it belongs to; the
 * seller never sees the word "module". Sections and placement: lib/nav.ts.
 */
const allNav = computed<NavEntry[]>(() => {
  const acct = account.value;
  if (!acct) return [];
  // Events and Stores show for what the account runs (asked at setup).
  const runs = sellsAt(acct.profile, visibleEvents.value.some((e) => isStore(e) && !e.deletedAt));
  const mine = CORE_NAV.filter(
    (e) => (!e.minRole || roleAtLeast(acct.role, e.minRole)) && (e.routeName !== 'events' || runs.events) && (e.routeName !== 'stores' || runs.stores),
  );
  const theirs = contributions.navFor(acct.role).map(placeModuleEntry);
  return [...mine, ...theirs].sort((a, b) => a.order - b.order || a.label.localeCompare(b.label));
});
const sections = computed<NavSection[]>(() => buildSections(allNav.value));

/**
 * Where you are: "Section › Page" over the page, with the section's other
 * pages beside it - only for a section with more than one page, and never on
 * the till or a customer display.
 */
const crumbSection = computed(() => {
  if (!account.value || settingUp.value || route.name === 'pos:index') return null;
  const sec = sectionOf(sections.value, route.name);
  return sec && sec.pages.length > 1 ? sec : null;
});
const crumbPage = computed(() => crumbSection.value?.pages.find((p) => p.routeName === route.name) ?? null);

// "Go to…": Ctrl+K (Cmd+K on a Mac) from anywhere, or the search buttons.
const goToOpen = ref(false);
function onGoToKey(e: KeyboardEvent): void {
  if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'k' || e.altKey || e.shiftKey) return;
  if (!account.value || settingUp.value || tillLocked.value) return;
  e.preventDefault();
  menuOpen.value = false;
  goToOpen.value = !goToOpen.value;
}
onMounted(() => window.addEventListener('keydown', onGoToKey));
onUnmounted(() => window.removeEventListener('keydown', onGoToKey));
function openGoTo(): void {
  menuOpen.value = false;
  goToOpen.value = true;
}

/** Account-level module pages (the ZollTool importer, …) sit with Modules and Settings, under the rule. */
const accountNav = computed(() => allNav.value.filter((e) => e.group === 'account'));

const openSection = computed(() => sections.value.find((sec) => inSection(sec)) ?? null);

/**
 * The bottom tab bar holds at most 5 slots (Home, up to 3 sections, then
 * Settings) so it never crowds a narrow touchscreen. Past 3 sections the rest
 * fold behind the existing burger drawer instead of a Settings tab, opened by
 * a "More" tab in its place - still 5 total.
 */
const tabSections = computed(() => sections.value.slice(0, 3));
const tabOverflow = computed(() => sections.value.length > 3);
const overflowActive = computed(() =>
  tabOverflow.value && !!openSection.value && !tabSections.value.includes(openSection.value),
);

/**
 * Phone only: collapses the top bar's own row (brand mark + burger) to
 * nothing once the burger itself is gone - it only ever disappears when
 * tabOverflow is true (v-if="!tabOverflow" below), in favour of the bottom
 * bar's own "More" tab, which opens the exact same drawer. With neither
 * shown, the row holds nothing but a static logo - confirmed from a real
 * screenshot: a whole bar's worth of height for zero function. Not
 * route-specific: with tabOverflow false the burger is this account's only
 * way into anything not pinned as a bottom tab, so it has to stay, till
 * screen or not. The drawer itself still works when collapsed: it's
 * `position: fixed` inside .sidebar, not sized by .sidebar's own box.
 */
const hideTopBar = tabOverflow;

/**
 * The tab bar's height, published as --zfy-bottom-nav so a page can keep its
 * own sticky controls (the till's cart button) clear of it. Zero on desktop.
 */
const bottomNav = ref<HTMLElement | null>(null);
onMounted(() => {
  const publish = (): void => {
    const h = bottomNav.value?.offsetHeight ?? 0;
    document.documentElement.style.setProperty('--zfy-bottom-nav', `${h}px`);
  };
  new ResizeObserver(publish).observe(document.documentElement);
  watch(bottomNav, publish, { flush: 'post' });
  publish();
});

/**
 * The top bar's real bottom edge, published as --zfy-topbar so the phone
 * drawer opens flush under it. A fixed 3.1rem guess left a strip of the page
 * showing between bar and drawer whenever the bar came out shorter (only
 * the logo in it, the burger gone to the "More" tab).
 */
const topBar = ref<HTMLElement | null>(null);
onMounted(() => {
  const publish = (): void => {
    const el = topBar.value;
    if (el) document.documentElement.style.setProperty('--zfy-topbar', `${Math.round(el.getBoundingClientRect().bottom)}px`);
    else document.documentElement.style.removeProperty('--zfy-topbar');
  };
  const observer = new ResizeObserver(publish);
  watch(topBar, (el, old) => {
    if (old) observer.unobserve(old);
    if (el) observer.observe(el);
    publish();
  }, { flush: 'post', immediate: true });
  onUnmounted(() => observer.disconnect());
});

/** Phone: the nav folds behind a burger and closes itself once a page is picked. */
const menuOpen = ref(false);
watch(() => route.fullPath, () => { menuOpen.value = false; });

/** The section holding the current page unfolds; the others stay one line each. */
const inSection = (sec: NavSection): boolean =>
  sec.head.routeName === route.name || sec.children.some((c) => c.routeName === route.name);

const syncPct = computed(() => {
  const p = syncProgress.value;
  return p && p.total ? Math.min(100, Math.round((p.done / p.total) * 100)) : 0;
});
/**
 * One label that cannot contradict itself: queued work is named as such, and
 * "Synced" is only claimed when nothing is waiting.
 */
const syncLabel = computed(() => {
  if (syncState.value === 'syncing') return 'Syncing…';
  const n = pendingCount.value;
  const changes = `${n} change${n === 1 ? '' : 's'}`;
  if (syncState.value === 'offline') return n ? `Offline · ${changes} on this device only` : 'Offline';
  if (syncState.value === 'error') return n ? `Sync failed · ${changes} waiting - tap to retry` : 'Sync failed - tap to retry';
  return n ? `${changes} to sync` : 'Synced';
});
/**
 * The same, written out under the sidebar's icons - but only when there is
 * something to know. A tester never hovered the sync icon and took a product
 * that had not synced yet for lost.
 */
const syncNotice = computed(() => {
  const n = pendingCount.value;
  if (syncState.value === 'error') return syncLabel.value;
  if (syncState.value === 'offline') return n ? syncLabel.value : 'Offline';
  if (syncState.value === 'syncing') return n ? 'Syncing…' : '';
  return n ? `${n} change${n === 1 ? '' : 's'} not synced yet` : '';
});
/** The words Team and the invite form use, not the role's internal name. */
const ROLE_NAME: Record<string, string> = { owner: 'Owner', admin: 'Admin', member: 'Staff' };


// ── Notifications ──────────────────────────────────────────────────────────
// The live channel rings when one arrives; without it, look every few minutes.
const router = useRouter();
const bellOpen = ref(false);
let bellPoll: ReturnType<typeof setInterval> | null = null;
onMounted(() => {
  bellPoll = setInterval(() => {
    if (account.value && !realtimeConnected.value) void loadNotifications(true);
    void refreshProblemCount();
  }, 5 * 60_000);
  void refreshProblemCount();
});
// A new problem arrives as a note under the bell: look again when the list changes.
watch(() => notifications.value.length, () => void refreshProblemCount());
onUnmounted(() => {
  if (bellPoll) clearInterval(bellPoll);
});
function openBell(): void {
  bellOpen.value = true;
  menuOpen.value = false;
  void loadNotifications();
}
async function openNotification(n: AppNotification): Promise<void> {
  bellOpen.value = false;
  if (n.readAt == null) void markNotificationsRead([n.id]);
  if (n.link) await router.push(n.link);
  events.emit('notification:opened', { moduleId: n.moduleId, link: n.link });
}
const fmtAgo = (ms: number): string => {
  const min = Math.round((Date.now() - ms) / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  if (min < 24 * 60) return `${Math.round(min / 60)} h ago`;
  return new Date(ms).toLocaleDateString();
};
</script>

<template>
  <!-- Signed out there is no sidebar, so the shell must not keep reserving its
       column - otherwise the login card is squeezed into a 15rem track. -->
  <div v-if="!booted" class="splash" aria-busy="true"><span class="brand"><img src="/favicon.svg" alt="" class="mark" />Zollify<span>.</span></span><small>Opening Zollify…</small></div>
  <div v-else :class="['shell', { 'shell--bare': !account || settingUp, 'shell--full': route.name === 'pos:index' }]">
    <!-- The till hides this element's nav (brand/menu/links) - it already has
         its own back arrow, so that's space the product grid and cart get
         back. The <aside> box itself still mounts though: on phone/narrow
         widths it is also the only thing padding the page down past the
         status bar (padding-top: safe-area-inset-top, in the media query
         below) - PosView's own header has no safe-area padding of its own
         and assumes this element already provided it. Removing the element
         entirely here left the till's header drawn under the status bar. -->
    <aside v-if="account && !settingUp" ref="topBar" :class="['sidebar', { 'menu-open': menuOpen, 'collapsed-top': hideTopBar, 'pos-hidden': route.name === 'pos:index' }]">
      <template v-if="route.name !== 'pos:index'">
        <div class="brand"><img src="/favicon.svg" alt="Zollify" class="mark" /><span class="word">Zollify<span>.</span></span></div>

        <!-- On a phone the nav is a drawer, and while open a modal side sheet; on a desk it is the sidebar. -->
        <ZSheet :open="menuOpen" media="(max-width: 900px)" @close="menuOpen = false">
        <nav id="main-nav" aria-label="Main">
          <button type="button" class="item top goto" @click="openGoTo"><Icon name="search" /><span>Go to…</span><kbd>Ctrl K</kbd></button>
          <router-link :to="{ name: 'home' }" class="item top"><Icon name="home" /><span>Home</span></router-link>

          <div v-for="sec in sections" :key="sec.id" :class="['section', { open: inSection(sec) }]">
            <router-link :to="{ name: sec.head.routeName }" class="item top" :class="{ 'router-link-active': inSection(sec) && sec.head.routeName !== route.name }">
              <Icon :name="sec.icon" /><span>{{ sec.title }}</span>
            </router-link>
            <div v-if="sec.children.length && inSection(sec)" class="children">
              <router-link v-for="item in sec.children" :key="item.routeName" :to="{ name: item.routeName }" class="item sub">
                {{ item.label }}
              </router-link>
            </div>
          </div>

          <template v-if="accountNav.length">
            <hr class="rule" />
            <router-link v-for="item in accountNav" :key="item.routeName" :to="{ name: item.routeName }" class="item top"><Icon :name="item.icon || 'puzzle'" /><span>{{ item.label }}</span></router-link>
          </template>

          <footer class="tail">
            <div class="row">
              <router-link :to="{ name: 'settings' }" class="item top grow"><Icon name="settings" /><span>Settings</span><i v-if="openProblemErrors" class="pdot" title="Open errors in Settings, Problems"></i></router-link>
              <span v-if="localMode" class="local-tag" title="This shop runs on this phone only - nothing is synced">On this phone only</span>
              <template v-else>
              <button
                type="button"
                class="quiet bell"
                :title="unreadNotifications ? `${unreadNotifications} unread` : 'Notifications'"
                :aria-label="unreadNotifications ? `Notifications, ${unreadNotifications} unread` : 'Notifications'"
                @click="openBell"
              >
                <Icon name="bell" /><b v-if="unreadNotifications" :class="['count', { urgent: urgentNotifications }]" aria-hidden="true">{{ unreadNotifications > 9 ? '9+' : unreadNotifications }}</b>
              </button>
              <button
                type="button"
                class="quiet sync"
                :class="[syncState, { pending: pendingCount > 0 }]"
                :disabled="syncState === 'syncing'"
                :title="syncLabel"
                :aria-label="`Sync now. ${syncLabel}`"
                @click="syncNow()"
              >
                <Icon name="refresh-cw" /><i class="dot" aria-hidden="true"></i>
              </button>
              </template>
            </div>
            <!-- Said in words, not only a dot's colour: work that is on this device only. -->
            <button v-if="syncNotice && !localMode" type="button" class="sync-notice" :class="syncState" :disabled="syncState === 'syncing'" @click="syncNow()">
              {{ syncNotice }}
            </button>
            <div v-if="!localMode" class="row">
              <button type="button" class="item top grow feedback" @click="feedbackOpen = true"><Icon name="message-square" /><span>Send feedback</span></button>
              <a v-if="discordUrl" :href="discordUrl" target="_blank" rel="noopener noreferrer" class="quiet discord" title="Zollify on Discord" aria-label="Join Zollify on Discord"><Icon name="discord" /></a>
            </div>
            <div class="who">
              <div class="name">{{ account.accountName }}</div>
              <div class="role">{{ localMode ? 'On this phone only' : account.email }} · {{ ROLE_NAME[account.role] ?? account.role }}</div>
              <div v-if="canLockTill()" class="till-row">
                <button type="button" class="quiet switch" @click="lockTill()"><Icon name="lock" :size="13" /> Lock till</button>
                <span v-if="account.userId !== getDeviceAccount()?.userId" class="hint">on {{ getDeviceAccount()?.email }}'s device</span>
              </div>
              <button v-else-if="!localMode" type="button" class="quiet switch" @click="signOutAndReload()">Switch account</button>
              <div class="build">build {{ build }}</div>
            </div>
          </footer>
        </nav>
        </ZSheet>

        <!-- Only shown when the bottom tab bar has no "More" tab of its own
             (few enough sections that they all fit as tabs) - otherwise this
             and the bottom tab would be two buttons opening the same drawer. -->
        <button v-if="!tabOverflow" type="button" class="quiet burger" :class="[syncState, { pending: pendingCount > 0 }]" :aria-expanded="menuOpen" aria-controls="main-nav" aria-label="Menu" @click="menuOpen = !menuOpen"><Icon :name="menuOpen ? 'x' : 'menu'" /><i class="dot" aria-hidden="true"></i><b v-if="unreadNotifications" :class="['count', { urgent: urgentNotifications }]" aria-hidden="true">{{ unreadNotifications > 9 ? '9+' : unreadNotifications }}</b></button>
      </template>
    </aside>

    <main class="content">
      <!-- App or content update: at the top, in the page's flow (never over the till's buttons), and never on a customer display. -->
      <UpdateBanner v-if="account && !settingUp && route.name !== 'display'" :over-till="route.name === 'pos:index'" />
      <router-link v-if="account?.profile.sandbox" :to="{ name: 'settings', query: { panel: 'core.security' } }" class="sandbox-banner" title="This account is marked as a test account under Settings → Account & security">Test account - nothing here is real money</router-link>
      <div v-if="crumbSection && crumbPage" class="crumbs">
        <nav aria-label="Breadcrumb" class="trail">
          <router-link v-if="crumbSection.head.routeName !== route.name" :to="{ name: crumbSection.head.routeName }">{{ crumbSection.title }}</router-link>
          <span v-else>{{ crumbSection.title }}</span>
          <template v-if="crumbPage.label !== crumbSection.title"><Icon name="chevron-right" :size="12" /><span aria-current="page">{{ crumbPage.label }}</span></template>
        </nav>
        <div class="siblings">
          <router-link v-for="p in crumbSection.pages" :key="p.routeName" :to="{ name: p.routeName }" class="chip" exact-active-class="on">{{ p.label }}</router-link>
        </div>
        <button type="button" class="quiet find" aria-label="Go to a page or setting" title="Go to… (Ctrl K)" @click="openGoTo"><Icon name="search" :size="16" /></button>
      </div>
      <router-view />
    </main>
    <GoToSearch v-if="goToOpen" :sections="sections" @close="goToOpen = false" />

    <!-- A first sync (or one back from long offline) can take a while; the
         screens fill in when it lands, so say what is happening. -->
    <div v-if="account && syncProgress && !localMode" class="sync-progress" role="status" aria-live="polite">
      <span>{{ syncProgress.total ? `Syncing your data… ${syncPct}%` : 'Syncing your data…' }}</span>
      <span class="track"><i :class="{ indeterminate: !syncProgress.total }" :style="syncProgress.total ? { width: `${syncPct}%` } : undefined"></i></span>
    </div>

    <!-- Phone: tapping outside the open drawer closes it. -->
    <div v-if="menuOpen" class="scrim" @click="menuOpen = false"></div>

    <!-- Phone: the bottom tab bar from ZollTool - thumbs reach it, and the
         open section's pages sit in a row above it. The burger still opens
         the full list for what does not fit here.

         Hidden entirely on the till: it already has its own back arrow (to
         Events) as a way out, so the whole bar - tabs, "More"/Settings, the
         open-section chip row - is space the product grid gets back
         instead, on the one screen a booth stares at all day. -->
    <nav v-if="account && !settingUp && route.name !== 'pos:index'" ref="bottomNav" class="bottom" aria-label="Main">
      <div v-if="openSection?.children.length" class="subrow">
        <router-link v-for="item in openSection.pages" :key="item.routeName" :to="{ name: item.routeName }" class="chip" exact-active-class="on">{{ item.label }}</router-link>
      </div>
      <div class="tabs">
        <router-link :to="{ name: 'home' }" class="tab"><Icon name="home" :size="20" /><span>Home</span></router-link>
        <router-link v-for="sec in tabSections" :key="sec.id" :to="{ name: sec.head.routeName }" class="tab" :class="{ 'router-link-active': inSection(sec) }"><Icon :name="sec.icon" :size="20" /><span>{{ sec.title }}</span></router-link>
        <button v-if="tabOverflow" type="button" class="tab" :class="{ 'router-link-active': overflowActive }" @click="menuOpen = !menuOpen"><Icon name="menu" :size="20" /><span>More</span><i v-if="pendingCount || unreadNotifications || updateOffer" class="badge"></i></button>
        <router-link v-else :to="{ name: 'settings' }" class="tab"><Icon name="settings" :size="20" /><span>Settings</span><i v-if="pendingCount || unreadNotifications || openProblemErrors || updateOffer" class="badge"></i></router-link>
      </div>
    </nav>

    <!-- A shared till: nobody uses it until they say who they are. -->
    <LockScreen v-if="account && tillLocked && !settingUp && !localMode" />
    <!-- On this phone only: the app lock. The cover is there from the first frame; its screen loads into it. -->
    <div v-if="localMode && appLock.locked" class="app-lock-cover"><LocalLockScreen /></div>

    <ModalShell v-if="bellOpen" title="Notifications" @close="bellOpen = false">
      <p v-if="!notifications.length" class="bell-empty">Nothing yet. Notes from stores and artists you work with land here.</p>
      <ul v-else class="bell-list">
        <li v-for="n in notifications" :key="n.id">
          <button type="button" :class="['bell-item', n.level, { unread: n.readAt == null }]" @click="openNotification(n)">
            <strong><em v-if="n.level === 'urgent' && n.readAt == null" class="lvl">Needs an answer</em>{{ n.title }}</strong>
            <span v-if="n.body">{{ n.body }}</span>
            <small>{{ fmtAgo(n.createdAt) }}</small>
          </button>
        </li>
      </ul>
      <template #footer>
        <div class="bell-foot">
          <button type="button" class="quiet" :disabled="!anyUnreadNotifications" @click="markNotificationsRead()">Mark all read</button>
          <button type="button" class="primary" @click="bellOpen = false">Close</button>
        </div>
      </template>
    </ModalShell>

    <!-- Toast text is bound, never injected as markup: a module controls this string. -->
    <div class="toasts" aria-live="polite">
      <p v-for="toast in toasts" :key="toast.id" :class="['toast', toast.kind]">
        {{ toast.message }}
        <button v-if="toast.action" type="button" class="toast-action" @click="runToastAction(toast)">{{ toast.action.label }}</button>
      </p>
    </div>

    <ConfirmDialog />
    <FeedbackDialog v-if="feedbackOpen" :app-version="build" :discord-url="discordUrl" @close="feedbackOpen = false" />
  </div>
</template>

<style scoped>
.app-lock-cover { position: fixed; inset: 0; z-index: 1000; background: var(--zfy-bg, #f1f4f6); }
.local-tag { align-self: center; font-size: .72rem; color: var(--zfy-muted, #5a6472); padding: 0 .4rem; }
.splash { min-height: 100vh; min-height: 100dvh; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: .5rem; color: var(--zfy-muted); }
.splash .brand { font-size: 1.6rem; color: var(--zfy-ink); }
.shell { display: grid; grid-template-columns: 15rem 1fr; min-height: 100vh; min-height: 100dvh; }
.shell--bare { grid-template-columns: 1fr; }
.shell--bare .content { padding: 0; display: grid; }
.shell--bare .content > .welcome { padding: 1.5rem; width: 100%; }
/* Till only: same column collapse as shell--bare, without its content-padding
   reset - the till keeps its own normal .content padding. */
.shell--full { grid-template-columns: 1fr; }
.sidebar {
  display: flex; flex-direction: column; gap: 1rem; padding: 1rem;
  background: var(--zfy-surface); border-right: 1px solid var(--zfy-line);
  position: sticky; top: 0; height: 100vh;
}
/* Wide layout only: here the sidebar is a pure side rail with no safe-area
   job (that only exists in the narrow media query below), so the till can
   drop it completely instead of leaving an empty column. */
@media (min-width: 901px) {
  .sidebar.pos-hidden { display: none; }
}
.brand { font-weight: 800; font-size: 1.25rem; letter-spacing: -.02em; display: inline-flex; align-items: center; gap: .45rem; }
.brand span { color: var(--zfy-accent); }
.brand .mark { width: 1.5rem; height: 1.5rem; border-radius: 6px; }
.splash .brand .mark { width: 2.4rem; height: 2.4rem; border-radius: 9px; }
nav { display: flex; flex-direction: column; gap: .1rem; overflow-y: auto; }
.item { display: flex; align-items: center; gap: .6rem; padding: .45rem .6rem; border-radius: 8px; text-decoration: none; color: inherit; font-size: .9rem; }
.item:hover { background: var(--zfy-surface-2); }
.item.router-link-active { background: var(--zfy-accent-soft); color: var(--zfy-accent-ink); font-weight: 600; }
.item.router-link-active .zfy-icon { color: var(--zfy-accent); }
.item.top .zfy-icon { color: var(--zfy-muted); }
.rule { border: 0; border-top: 1px solid var(--zfy-line); margin: .6rem .3rem; }
.burger, .scrim, .bottom { display: none; }
.burger .dot { top: .2rem; right: .2rem; }
.section { display: flex; flex-direction: column; gap: .1rem; }
/* The open section's own row stays quiet when a child is the page: one accent at a time. */
.section.open > .item.top:not(.router-link-exact-active) { background: transparent; color: inherit; font-weight: 600; }
.children { display: flex; flex-direction: column; gap: .05rem; padding: .1rem 0 .3rem; }
.item.sub { margin-left: 1.55rem; padding: .35rem .6rem .35rem .95rem; font-size: .85rem; color: var(--zfy-muted); border-left: 2px solid var(--zfy-line); border-radius: 0 8px 8px 0; }
.item.sub:hover { color: var(--zfy-ink); }
.item.sub.router-link-active { color: var(--zfy-accent-ink); border-left-color: var(--zfy-accent); background: transparent; }
.tail { margin-top: auto; display: flex; flex-direction: column; gap: .5rem; padding-top: .75rem; }
nav { flex: 1; }
.row { display: flex; align-items: center; gap: .25rem; }
.grow { flex: 1; }
/* Sync is an icon with a status dot; the words live in its tooltip and label. */
.sync, .burger, .bell { position: relative; padding: .4rem .5rem; min-height: 0; }
.bell .zfy-icon { color: var(--zfy-muted); }
.feedback { border: 0; background: none; font-family: inherit; font-weight: inherit; text-align: left; cursor: pointer; min-height: 0; }
.discord { display: grid; place-items: center; padding: .4rem .5rem; border-radius: 8px; color: var(--zfy-muted); }
.discord:hover { background: var(--zfy-surface-2); color: #5865f2; }
.count { position: absolute; top: .05rem; right: .05rem; min-width: 1rem; height: 1rem; padding: 0 .2rem; border-radius: 999px; background: var(--zfy-accent); color: #fff; font-size: .62rem; line-height: 1rem; font-weight: 700; text-align: center; }
.bell-empty { margin: 0; color: var(--zfy-muted); font-size: .9rem; }
.bell-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: .35rem; }
.bell-item { width: 100%; display: flex; flex-direction: column; align-items: flex-start; gap: .15rem; text-align: left; padding: .6rem .75rem; border: 1px solid var(--zfy-line); border-radius: 10px; background: var(--zfy-surface); font-weight: 400; min-height: 0; }
.bell-item strong { font-size: .9rem; }
.bell-item span { font-size: .84rem; color: var(--zfy-ink); }
.bell-item small { font-size: .72rem; color: var(--zfy-muted); }
.bell-item.unread { border-color: var(--zfy-accent); background: var(--zfy-accent-soft); }
.count.urgent { background: var(--zfy-danger); }
.bell-item.urgent.unread { border-color: var(--zfy-danger); background: var(--zfy-signal-soft); }
.bell-item.low:not(.unread) { opacity: .75; }
.bell-item.low.unread { border-color: var(--zfy-line); background: var(--zfy-surface); }
.lvl { font-style: normal; font-size: .64rem; font-weight: 700; text-transform: uppercase; letter-spacing: .06em; color: var(--zfy-danger); margin-right: .4rem; }
.bell-foot { display: flex; justify-content: space-between; gap: .5rem; }
.sync .zfy-icon { color: var(--zfy-muted); }
.sync.syncing .zfy-icon { animation: spin 1s linear infinite; }
.pdot { display: inline-block; width: .5rem; height: .5rem; margin-left: .4rem; border-radius: 50%; background: var(--zfy-danger); flex: none; }
.dot { position: absolute; top: .3rem; right: .3rem; width: .45rem; height: .45rem; border-radius: 50%; background: var(--zfy-accent); border: 1.5px solid var(--zfy-surface); }
.offline .dot { background: var(--zfy-muted); }
.error .dot { background: var(--zfy-danger); }
.syncing .dot { background: var(--zfy-warning); }
.sync.pending:not(.error) .dot, .burger.pending:not(.error) .dot { background: var(--zfy-warning); }
.sync-notice { align-self: stretch; text-align: left; min-height: 0; padding: .3rem .55rem; border: 1px solid var(--zfy-warning); border-radius: 8px; background: transparent; color: var(--zfy-warning-ink); font-size: .76rem; font-weight: 600; cursor: pointer; }
.sync-notice.error { border-color: var(--zfy-danger); color: var(--zfy-danger); background: transparent; }
@keyframes spin { to { transform: rotate(360deg); } }
.who { font-size: .8rem; color: var(--zfy-muted); display: flex; flex-direction: column; gap: .15rem; }
.who .name { font-weight: 600; color: var(--zfy-ink); }
.who .role { overflow-wrap: anywhere; }
.who .till-row { display: flex; flex-direction: column; gap: .1rem; }
.who .till-row .switch { display: inline-flex; align-items: center; gap: .3rem; }
.who .till-row .hint { font-size: .72rem; }
.who .switch { align-self: flex-start; padding: 0; min-height: 0; border: 0; color: var(--zfy-accent-ink); font-size: .78rem; font-weight: 600; margin-top: .15rem; }
.build { font-size: .68rem; color: var(--zfy-faint); font-family: ui-monospace, monospace; margin-top: .3rem; }
/* Capped and centered so a page with no width opinion of its own doesn't
   stretch full-bleed on an ultrawide monitor - most pages set no max-width,
   relying on this. A page that needs more room (a wide table, say) can still
   set its own smaller/larger max-width, which wins over this regardless of
   what this default is; this only sets what an opinion-less page gets.
   96% rather than a flat cap: it grows with the window up to 120rem, so
   moderately wide screens still use nearly all the space, and only clamps
   once there is more room than that to spare - never a full edge-to-edge fill.
   `width: 100%` is required, not decorative - a grid item with auto
   left/right margins does NOT get the default justify-self: stretch (that's
   what auto margins are for: absorbing leftover space to center an item
   that ISN'T already filling the track), so without an explicit width this
   silently collapsed to .content's own max-content size instead of filling
   up to max-width - confirmed live at a 2400px viewport, it rendered at
   767px instead of the intended 1920px cap. width: 100% forces the stretch;
   max-width then still clamps that 100% down once the track exceeds it, and
   *that* is the leftover space the auto margins center within. */
.sync-progress { position: fixed; left: 50%; bottom: 1rem; transform: translateX(-50%); z-index: 80; display: flex; flex-direction: column; gap: .4rem; min-width: min(20rem, calc(100vw - 2rem)); padding: .65rem .9rem; border-radius: 12px; background: var(--zfy-surface, #fff); border: 1px solid var(--zfy-line, #d6dde4); box-shadow: 0 8px 24px rgb(0 0 0 / .15); font-size: .85rem; }
.sync-progress .track { display: block; height: .35rem; border-radius: 999px; background: var(--zfy-bg, #f1f4f6); overflow: hidden; }
.sync-progress .track i { display: block; height: 100%; border-radius: 999px; background: var(--zfy-accent, #0e7c66); transition: width .3s ease; }
.sync-progress .track i.indeterminate { width: 35%; animation: sync-slide 1.2s ease-in-out infinite; }
@keyframes sync-slide { from { transform: translateX(-100%); } to { transform: translateX(300%); } }
@media (prefers-reduced-motion: reduce) { .sync-progress .track i.indeterminate { animation: none; width: 100%; opacity: .5; } }
.crumbs { display: flex; align-items: center; gap: .6rem; width: 100%; margin-bottom: .9rem; font-size: .8rem; color: var(--zfy-muted); }
/* A <nav>, so it must undo the sidebar's nav rules (column, flex: 1, scroll). */
.crumbs .trail { display: flex; flex-direction: row; flex: none; overflow: visible; align-items: center; gap: .3rem; }
.crumbs .trail a { color: inherit; text-decoration: none; }
.crumbs .trail a:hover { color: var(--zfy-accent-ink); text-decoration: underline; }
.crumbs .trail [aria-current] { color: var(--zfy-ink); font-weight: 600; }
.crumbs .siblings { display: flex; gap: .3rem; overflow-x: auto; flex: 1; min-width: 0; scrollbar-width: none; justify-content: flex-end; }
.crumbs .chip { flex-shrink: 0; padding: .2rem .65rem; border: 1px solid var(--zfy-line); border-radius: 999px; color: inherit; text-decoration: none; white-space: nowrap; background: var(--zfy-surface); }
.crumbs .chip:hover { border-color: var(--zfy-accent); color: var(--zfy-accent-ink); }
.crumbs .chip.on { background: var(--zfy-accent-soft); border-color: transparent; color: var(--zfy-accent-ink); font-weight: 600; }
.crumbs .find { min-height: 2rem; min-width: 2rem; padding: .2rem; flex-shrink: 0; }
.item.goto { width: 100%; border: 0; background: none; font: inherit; color: var(--zfy-muted); text-align: left; cursor: pointer; }
.item.goto kbd { margin-left: auto; font: inherit; font-size: .68rem; padding: .05rem .35rem; border: 1px solid var(--zfy-line); border-radius: 4px; }
.content { padding: 1.5rem; min-width: 0; width: 100%; max-width: min(96%, 120rem); margin: 0 auto; }
/* Wide layout: nothing else keeps the page below an edge-to-edge status bar, so the update banner keeps itself there. */
@media (min-width: 901px) {
  .content > .update-banner { margin-top: max(0px, calc(var(--safe-area-inset-top, env(safe-area-inset-top, 0px)) - 1.5rem)); }
}
.sandbox-banner { display: block; margin: 0 0 .75rem; padding: .35rem .75rem; border-radius: 8px; background: var(--zfy-danger, #c6512f); color: #fff; font-size: .8rem; font-weight: 700; text-align: center; text-decoration: none; letter-spacing: .02em; }
/* POS is the one page built to actually use extra width well: the cart
   column stays a fixed 20rem and the product grid is auto-fill/minmax, so
   it just grows more columns instead of stretching tiles - no reason to
   cap it and leave empty margins on a wide monitor. A child can't override
   an ancestor's max-width by itself (its own negative-margin bleed only
   cancels .content's padding, not this), so this opts .pos out here. */
.content:has(.pos) { max-width: none; }
/* .content is a plain block box, not flex/grid, so a page that sets its OWN
   smaller max-width (a settings form, say) got no free centering from that -
   a block child just sits at margin-left: 0 by default regardless of how
   much wider its parent is. Invisible while .content itself rendered too
   narrow to matter (the bug above); once .content correctly fills the full
   width, every one of those narrower pages was visibly pinned to the left
   edge instead of centered in the space .content now actually has. Centers
   whatever the router paints as the page root, whatever its own width - a
   page that already fills 100% (no opinion, or POS) computes 0 either way. */
.content > :deep(*) { margin-inline: auto; }
/* Clears both the app's own bottom tab bar (--zfy-bottom-nav, 0 where it
   doesn't exist) and the phone's own gesture-nav bar underneath that -
   without the safe-area term this sat right on top of the gesture bar even
   with no tab bar in the way (e.g. on the till).
   On the toast layer: with no z-index of its own this sat behind every open
   dialog, so "Could not save" was never seen by the person saving. */
.toasts {
  position: fixed; right: 1rem; z-index: var(--zfy-z-toast, 100);
  bottom: calc(1rem + var(--zfy-bottom-nav, 0px) + var(--safe-area-inset-bottom, env(safe-area-inset-bottom, 0px)));
  display: flex; flex-direction: column; gap: .5rem;
}
.toast { margin: 0; padding: .6rem .9rem; border-radius: 8px; background: var(--zfy-surface); border: 1px solid var(--zfy-line); box-shadow: 0 8px 24px -14px var(--zfy-shadow); display: flex; align-items: center; gap: .75rem; }
.toast.error { border-color: var(--zfy-danger); }
.toast.success { border-color: var(--zfy-accent); }
.toast-action { flex: none; padding: .3rem .7rem; border-radius: 6px; border: 1px solid currentColor; background: transparent; color: var(--zfy-accent); font-weight: 600; min-height: 32px; }

/* Phone and narrow tablets: a slim top bar (brand, sync, burger); the nav
   becomes a drawer under it, opened by the burger. */
/* Phone and narrow tablets. The Android shell runs edge-to-edge, so the top
   bar and the tab bar pad themselves past the status and gesture bars
   (Capacitor injects --safe-area-inset-*; env() covers iOS and the web). */
@media (max-width: 900px) {
  .crumbs .siblings { display: none; }
  .crumbs { justify-content: space-between; margin-bottom: .6rem; }
  .item.goto kbd { display: none; }
  .shell { grid-template-columns: 1fr; grid-template-rows: auto 1fr auto; }
  .sidebar {
    display: flex; flex-direction: row; align-items: center; gap: .5rem; padding: .5rem .75rem;
    padding-top: calc(.5rem + var(--safe-area-inset-top, env(safe-area-inset-top, 0px)));
    border-right: 0; border-bottom: 1px solid var(--zfy-line); height: auto; z-index: 10;
    /* z-index above .scrim (8): .sidebar is itself a positioned+z-indexed
       element, so it forms its own stacking context - the drawer nav inside
       it (z-index: 9) is only ordered against its OWN siblings (.burger),
       never against .scrim, which sits outside .sidebar entirely. Without
       this, the drawer painted and hit-tested BELOW the scrim, so every tap
       inside the open drawer (e.g. Settings) actually landed on the scrim
       and just closed the menu instead. */
    position: sticky; top: 0;
  }
  /* The wordmark costs width the top bar doesn't have on a phone, and once
     inside the app there's nothing to orient - the icon alone is enough. */
  .sidebar .brand .word { display: none; }
  .burger { display: inline-flex; margin-left: auto; min-height: 2rem; padding: .25rem .5rem; }
  /* See hideTopBar's own comment: with the burger gone (tabOverflow), this
     row has nothing left in it but a static logo - collapse the row itself
     rather than just hiding its contents, or the border/padding would still
     draw an empty bar. `.sidebar nav` (the drawer) is unaffected: it's
     `position: fixed`, sized independently of this box, not by it - EXCEPT
     for its own `top` offset a few lines down, which follows the bar's
     measured bottom edge (--zfy-topbar, 3.1rem before it is known). `:not(.menu-open)` keeps
     the bar at that normal height while the drawer is actually open (from
     the bottom bar's "More" tab), so that offset still lines up; it only
     collapses once closed again. */
  /* padding-top keeps exactly the safe-area inset, not 0 - that padding was
     doing double duty (decorative breathing room AND pushing everything
     below the status bar/notch on an edge-to-edge Android layout), and
     zeroing it entirely along with the rest left every page's own content
     starting flush at y=0, overlapping the status bar (confirmed from a
     phone screenshot: "Good evening" rendered directly behind the clock and
     signal icons). The bar still visually vanishes - .brand is hidden below,
     the burger is already gone via v-if - it just keeps reserving the one
     bit of height that was never about the logo or burger in the first place. */
  .sidebar.collapsed-top:not(.menu-open), .sidebar.pos-hidden { padding: var(--safe-area-inset-top, env(safe-area-inset-top, 0px)) 0 0; min-height: 0; border-bottom: 0; overflow: hidden; }
  .sidebar.collapsed-top:not(.menu-open) .brand { display: none; }
  .sidebar nav {
    display: none; position: fixed; top: var(--zfy-topbar, calc(3.1rem + var(--safe-area-inset-top, env(safe-area-inset-top, 0px)))); left: 0; bottom: 0; width: min(18rem, 85vw);
    padding: .75rem; padding-bottom: calc(.75rem + var(--safe-area-inset-bottom, env(safe-area-inset-bottom, 0px)));
    background: var(--zfy-surface); border-right: 1px solid var(--zfy-line);
    box-shadow: 0 12px 32px -12px var(--zfy-shadow); z-index: 9;
  }
  .sidebar.menu-open nav { display: flex; }
  .scrim { display: block; position: fixed; inset: 0; background: var(--zfy-shadow); opacity: .35; z-index: 8; }
  /* The open drawer is a modal sheet, which takes pointer events from the
     page; the scrim and the burger still take a press, to close it. */
  .scrim, .burger { pointer-events: auto; }
  /* --zfy-bottom-nav accounted for here too, not just by pages that opt in
     (e.g. POS's .floor) - .bottom is `fixed` below, so nothing reserves its
     space in normal flow any more; every page needs this or its last row
     renders underneath the bar. */
  .content { padding: 1rem; padding-bottom: calc(1.5rem + var(--zfy-bottom-nav, 0px)); }
  .bottom {
    display: flex; flex-direction: column; z-index: 6;
    background: var(--zfy-surface); border-top: 1px solid var(--zfy-line);
    padding-bottom: var(--safe-area-inset-bottom, env(safe-area-inset-bottom, 0px));
    /* `fixed`, not `sticky`: sticky still reserves its own row in normal
       flow at its unscrolled position - on any page taller than the
       viewport, that reserved slot sits below the fold and only gets
       visually pinned back to the viewport bottom once you scroll all
       the way down, leaving its true flow slot as empty, scrollable
       space past the real content (confirmed live: shell scrollHeight
       was 62px taller than the viewport with nothing rendered in that
       gap). `fixed` removes it from flow entirely instead. */
    position: fixed; left: 0; right: 0; bottom: 0;
  }
  .subrow { display: flex; gap: .3rem; padding: .4rem .6rem 0; overflow-x: auto; scrollbar-width: none; }
  .subrow::-webkit-scrollbar { display: none; }
  .chip { white-space: nowrap; font-size: .78rem; padding: .25rem .7rem; border-radius: 999px; border: 1px solid var(--zfy-line); color: var(--zfy-muted); text-decoration: none; }
  .chip.on { background: var(--zfy-accent-soft); color: var(--zfy-accent-ink); border-color: var(--zfy-accent-soft); font-weight: 600; }
  .tabs { display: flex; }
  .tab { position: relative; flex: 1; display: flex; flex-direction: column; align-items: center; gap: .15rem; padding: .45rem 0 .4rem; font-size: .66rem; color: var(--zfy-muted); text-decoration: none; background: none; border: 0; border-radius: 0; min-height: 0; font: inherit; font-size: .66rem; }
  .tab.router-link-active { color: var(--zfy-accent-ink); }
  .tab.router-link-active .zfy-icon { color: var(--zfy-accent); }
  .badge { position: absolute; top: .3rem; right: calc(50% - .9rem); width: .45rem; height: .45rem; border-radius: 50%; background: var(--zfy-warning); }
}
</style>
