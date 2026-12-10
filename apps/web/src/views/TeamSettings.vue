<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { authFetch, currentAccount, shellConfirm, updateProfile, visibleEvents } from '@zollify/platform';
import { signOutAndReload } from '../boot';
import BadgeDialog from './BadgeDialog.vue';

/**
 * Team management.
 *
 * The auth layer has supported helpers since day one - a `member` scoped to
 * specific events - but nothing exposed it, so the capability existed with no
 * way to use it. This is that screen.
 */

interface TeamUser {
  id: string;
  email: string;
  role: 'owner' | 'admin' | 'member';
  allowedEventIds: string[] | null;
  createdAt: number;
  lastLoginAt: number | null;
  /** Their API tokens still working and unused invites they made: both stop when they are removed. */
  apiTokens?: number;
  pendingInvites?: number;
}

interface Invite {
  code: string;
  role: string;
  allowedEventIds: string[] | null;
  createdAt: number;
  expiresAt: number;
  usedBy?: string | null;
}

const account = currentAccount;
const users = ref<TeamUser[]>([]);
const invites = ref<Invite[]>([]);
const error = ref<string | null>(null);
const busy = ref(false);
const newCode = ref<string | null>(null);

const inviteRole = ref<'member' | 'admin'>('member');
const inviteEvents = ref<Set<string>>(new Set());

/** The server owner - the person who runs this server - not a store's lead. */
const isServerOwner = computed(() => account.value?.role === 'owner');

async function refresh(): Promise<void> {
  try {
    const [u, i] = await Promise.all([
      authFetch('/users') as Promise<{ users: TeamUser[] }>,
      authFetch('/invites') as Promise<{ invites: Invite[] }>,
    ]);
    users.value = u.users;
    invites.value = i.invites;
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Could not load the team.';
  }
}

onMounted(refresh);

function toggleEvent(id: string): void {
  const next = new Set(inviteEvents.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  inviteEvents.value = next;
}

async function createInvite(): Promise<void> {
  busy.value = true;
  error.value = null;
  newCode.value = null;
  try {
    // An invite carrying events makes the holder a helper; the server forces
    // the role to `member` in that case regardless of what is asked for.
    const res = (await authFetch('/invites', {
      method: 'POST',
      body: JSON.stringify({
        role: inviteRole.value,
        allowedEventIds: inviteRole.value === 'member' ? [...inviteEvents.value] : [],
      }),
    })) as { code: string; expiresInDays: number };

    newCode.value = res.code;
    inviteEvents.value = new Set();
    await refresh();
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Could not create an invite.';
  } finally {
    busy.value = false;
  }
}

async function setScope(user: TeamUser, eventIds: string[]): Promise<void> {
  error.value = null;
  try {
    await authFetch(`/users/${user.id}/events`, {
      method: 'PUT',
      body: JSON.stringify({ allowedEventIds: eventIds }),
    });
    await refresh();
  } catch (err) {
    error.value = err instanceof Error ? err.message : "Could not change that member's events.";
  }
}

/** What someone is on the team, in the words the invite form uses: Lead admin, Admin, Staff or Helper. */
function scopeLabel(user: Pick<TeamUser, 'id' | 'role' | 'allowedEventIds'>): string {
  if (user.role === 'owner') return 'Server owner · runs this server';
  if (user.role === 'admin') return user.id === leaderId.value ? 'Lead admin · full access' : 'Admin · full access';
  if (!user.allowedEventIds?.length) return 'Staff · sells, counts own cash';
  const names = user.allowedEventIds.map(
    (id) => visibleEvents.value.find((e) => e.id === id)?.name ?? 'removed event',
  );
  return `Helper · ${names.join(', ')}`;
}

function inviteLabel(invite: Invite): string {
  if (invite.role === 'admin') return 'Admin';
  const n = invite.allowedEventIds?.length ?? 0;
  return n ? `Helper · ${n} event${n === 1 ? '' : 's'}` : 'Staff';
}

// Copying a code: the person passes it on by message, so one tap beats selecting by hand.
const copied = ref<string | null>(null);
async function copyCode(code: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(code);
    copied.value = code;
    setTimeout(() => {
      if (copied.value === code) copied.value = null;
    }, 2000);
  } catch {
    /* clipboard blocked - the code is on screen */
  }
}

function when(ts: number | null): string {
  return ts ? new Date(ts).toLocaleDateString() : 'never';
}

// ── Managing people ─────────────────────────────────────────────────────────
// The server decides who may do what (team-rules.ts there); this only hides
// buttons that would be refused. A store is led by its longest-standing admin,
// its lead admin; in the server owner's own account the server owner leads.
const myId = computed(() => account.value?.userId ?? '');
const leaderId = computed(() => {
  if (users.value.some((u) => u.role === 'owner')) return null;
  return [...users.value].filter((u) => u.role === 'admin').sort((a, b) => a.createdAt - b.createdAt)[0]?.id ?? null;
});
/** The server says so on every /auth/me; the list is the fallback for an older server. */
const iLead = computed(() => account.value?.lead ?? (isServerOwner.value || (account.value?.role === 'admin' && leaderId.value === myId.value)));
function canManage(u: TeamUser): boolean {
  if (u.id === myId.value) return false;
  if (u.role === 'member') return true;
  return u.role === 'admin' ? iLead.value : isServerOwner.value;
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** What else stops working when this person goes, counted by the server - said before anyone confirms. */
function removalNote(u: TeamUser): string {
  const tokens = u.apiTokens ?? 0;
  const invites = u.pendingInvites ?? 0;
  const made = [tokens ? plural(tokens, 'API token', 'API tokens') : '', invites ? plural(invites, 'unused invite', 'unused invites') : ''].filter(Boolean);
  if (!made.length) return 'They made no API tokens or invites that are still open.';
  return `${made.join(' and ')} they made will stop working${tokens ? ' - anything that uses those tokens (an accounting bridge, say) needs a new one from you' : ''}.`;
}

/** The action under way, as `what:userId` - every button is off meanwhile, so a second tap does nothing. */
const acting = ref<string | null>(null);
/** Set once the person said yes and the request is on its way - what a button's "Removing…" follows. */
const running = ref<string | null>(null);
const resetCode = ref<{ email: string; code: string; expiresAt: number } | null>(null);

/** Asks first, in plain words, then does it once. */
async function confirmed(key: string, title: string, message: string, confirm: string, action: () => Promise<void>): Promise<void> {
  if (acting.value) return;
  acting.value = key;
  error.value = null;
  try {
    if (!(await shellConfirm(message, title, { confirm }))) return;
    running.value = key;
    await action();
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'That did not work.';
  } finally {
    acting.value = null;
    running.value = null;
  }
}

const removeUser = (u: TeamUser): Promise<void> =>
  confirmed(
    `remove:${u.id}`,
    `Remove ${u.email}?`,
    `They can no longer sign in, on any device, from this moment. Their till PIN and badge stop working. ${removalNote(u)} Their sales stay in your books under their name.`,
    'Remove',
    async () => {
      await authFetch(`/team/members/${u.id}`, { method: 'DELETE' });
      await refresh();
    },
  );

const changeRole = (u: TeamUser): Promise<void> => {
  const toAdmin = u.role === 'member';
  return confirmed(
    `role:${u.id}`,
    toAdmin ? `Make ${u.email} an admin?` : `Make ${u.email} staff?`,
    toAdmin
      ? 'An admin can change products, prices, events and settings, see all sales, and invite or remove staff. It applies at once, on every device they are signed in on.'
      : 'Staff sell at the till and cash up their own drawer, and can no longer change products, prices, settings or the team. It applies at once, on every device they are signed in on.',
    toAdmin ? 'Make admin' : 'Make staff',
    async () => {
      await authFetch(`/team/members/${u.id}/role`, { method: 'PUT', body: JSON.stringify({ role: toAdmin ? 'admin' : 'member', allowedEventIds: toAdmin ? [] : (u.allowedEventIds ?? []) }) });
      await refresh();
    },
  );
};

const signOutUser = (u: TeamUser): Promise<void> =>
  confirmed(
    `signout:${u.id}`,
    `Sign ${u.email} out everywhere?`,
    'Every device signed in as them must sign in again, and a shared till asks for their PIN. Nothing else changes: their password, role and sales stay as they are.',
    'Sign out everywhere',
    async () => {
      await authFetch(`/team/members/${u.id}/sign-out`, { method: 'POST' });
      await refresh();
    },
  );

const resetPassword = (u: TeamUser): Promise<void> =>
  confirmed(
    `reset:${u.id}`,
    `Reset the password of ${u.email}?`,
    'This makes a one-time code. Give it to them yourself: on the sign-in screen they choose "Forgot password?" and enter it with their email to set a new password. It works once, for 30 minutes. Their current password keeps working until they use it.',
    'Make a reset code',
    async () => {
      resetCode.value = (await authFetch(`/team/members/${u.id}/reset-code`, { method: 'POST' })) as { email: string; code: string; expiresAt: number };
    },
  );

const signEveryoneOut = (): Promise<void> =>
  confirmed(
    'signout:all',
    'Sign everyone out?',
    'Everyone on this account - you too - must sign in again, and every shared till locks. Sales not yet synced stay on their device and sync after signing in. Use it when a device or a password may be in the wrong hands.',
    'Sign everyone out',
    async () => {
      await authFetch('/team/sign-out-all', { method: 'POST' });
      await signOutAndReload();
    },
  );

// ── Activity ────────────────────────────────────────────────────────────────
interface AuditRow {
  id: number;
  at: number;
  action: string;
  actorEmail: string | null;
  targetEmail: string | null;
  detail: string | null;
  device: string | null;
}
const ACTION_LABEL: Record<string, string> = {
  'signin.ok': 'signed in',
  'signin.failed': 'failed to sign in',
  'user.removed': 'removed',
  'user.role_changed': 'changed the role of',
  'password.changed': 'changed their password',
  'password.reset_requested': 'a password reset was asked for',
  'password.reset_code_issued': 'made a password reset code for',
  'password.reset_done': 'a password was reset for',
  'sessions.revoked': 'signed out',
  'invite.created': 'made an invite',
  'invite.used': 'joined with an invite',
  'token.created': 'made an API token',
  'token.revoked': 'revoked an API token',
  '2fa.enabled': 'switched 2FA on',
  '2fa.disabled': 'switched 2FA off',
  'device.removed': 'removed a device',
  'data.exported': 'saved a backup',
  'account.wipe': 'erased the account data',
  'account.delete': 'asked to delete the account',
  'commission.customer_erased': 'erased a commission customer',
  'commission.helper_access_changed': "changed what helpers see of commissions",
  'loyalty.member_erased': 'erased a loyalty member',
  'data.import_started': 'started moving a phone-only shop in',
  'data.imported': 'moved a phone-only shop in',
  'data.import_abandoned': 'cancelled moving a phone-only shop in',
};
const activity = ref<AuditRow[]>([]);
const activityMore = ref<number | null>(null);
const activityBusy = ref(false);
async function loadActivity(more = false): Promise<void> {
  if (activityBusy.value) return;
  activityBusy.value = true;
  try {
    const before = more && activityMore.value ? `&before=${activityMore.value}` : '';
    const res = (await authFetch(`/team/audit?limit=20${before}`)) as { entries: AuditRow[]; nextBefore: number | null };
    activity.value = more ? [...activity.value, ...res.entries] : res.entries;
    activityMore.value = res.nextBefore;
  } catch {
    /* a shared till cannot read it: the list simply stays empty */
  } finally {
    activityBusy.value = false;
  }
}
onMounted(() => loadActivity());
function activityLine(r: AuditRow): string {
  const who = r.actorEmail ?? 'Someone';
  const what = ACTION_LABEL[r.action] ?? r.action;
  const whom = r.targetEmail && r.targetEmail !== r.actorEmail ? ` ${r.targetEmail}` : '';
  return `${who} ${what}${whom}${r.detail ? ` (${r.detail})` : ''}`;
}
const whenExactly = (ts: number): string => new Date(ts).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

// Staff badges: an admin prints them for anyone who does not outrank them.
const badgeFor = ref<TeamUser | null>(null);
const canBadge = (u: TeamUser): boolean => u.role !== 'owner' || isServerOwner.value;

// Whether staff see sales totals - takings, stats, what the cash box should hold.
const staffTotals = computed(() => currentAccount.value?.profile.staffSeesTotals === true);
const savingTotals = ref(false);
async function setStaffTotals(on: boolean): Promise<void> {
  savingTotals.value = true;
  error.value = null;
  try {
    await updateProfile({ staffSeesTotals: on });
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Could not save that.';
  } finally {
    savingTotals.value = false;
  }
}
</script>

<template>
  <section class="team">
    <h2>Team</h2>
    <p class="hint">
      Invite someone by sending them a code. <strong>Staff</strong> sell at the till and cash up
      their own drawer - each sale records who made it - but cannot change products, prices,
      discounts, events or settings. Staff limited to specific events are <strong>helpers</strong>:
      they only see and sync those events. <strong>Admins</strong> run the store with you. The
      longest-standing admin is the <strong>lead admin</strong>: only they add or manage admins, and
      erase or delete the store.
    </p>

    <p v-if="error" class="error" role="alert">{{ error }}</p>

    <BadgeDialog v-if="badgeFor" :user-id="badgeFor.id" :email="badgeFor.email" @close="badgeFor = null" />

    <label class="totals-toggle">
      <input type="checkbox" :checked="staffTotals" :disabled="savingTotals" @change="setStaffTotals(($event.target as HTMLInputElement).checked)" />
      <span>
        <strong>Staff can see sales totals</strong>
        <small>Takings on Home and the till, History's figures and exports, event totals, and the expected cash in Cash up. Off, staff see only their own sales one by one and cash up blind: they count the box, you compare.</small>
      </span>
    </label>

    <h3>People</h3>
    <ul class="list">
      <li v-for="user in users" :key="user.id">
        <div class="meta">
          <strong>{{ user.email }}</strong>
          <span>{{ scopeLabel(user) }} · last sign-in {{ when(user.lastLoginAt) }}<template v-if="user.id === myId"> · you</template></span>
        </div>
        <div class="actions">
          <button v-if="canBadge(user)" type="button" @click="badgeFor = user">Badge</button>
          <button
            v-if="user.role === 'member' && user.allowedEventIds?.length"
            type="button"
            @click="setScope(user, [])"
          >
            Give full access
          </button>
          <template v-if="canManage(user)">
            <button v-if="user.role !== 'owner'" type="button" :disabled="acting !== null" @click="changeRole(user)">{{ user.role === 'member' ? 'Make admin' : 'Make staff' }}</button>
            <button type="button" :disabled="acting !== null" @click="signOutUser(user)">Sign out everywhere</button>
            <button type="button" :disabled="acting !== null" @click="resetPassword(user)">Reset password</button>
            <button type="button" class="danger" :disabled="acting !== null" @click="removeUser(user)">{{ running === `remove:${user.id}` ? 'Removing…' : 'Remove' }}</button>
          </template>
        </div>
      </li>
    </ul>

    <div v-if="resetCode" class="reset-code" role="status">
      <p>Reset code for <strong>{{ resetCode.email }}</strong> - shown once, works once, until {{ new Date(resetCode.expiresAt).toLocaleTimeString(undefined, { timeStyle: 'short' }) }}:</p>
      <code>{{ resetCode.code }}</code>
      <div class="actions">
        <button type="button" @click="copyCode(resetCode.code)">{{ copied === resetCode.code ? 'Copied' : 'Copy' }}</button>
        <button type="button" @click="resetCode = null">Done</button>
      </div>
    </div>

    <p class="hint">
      A device or a password may be in the wrong hands?
      <button type="button" class="danger" :disabled="acting !== null" @click="signEveryoneOut">Sign everyone out</button>
    </p>

    <h3>Invite someone</h3>
    <form class="invite" @submit.prevent="createInvite">
      <label>
        <span>Role</span>
        <select v-model="inviteRole">
          <option value="member">Staff</option>
          <option v-if="iLead" value="admin">Admin</option>
        </select>
      </label>

      <fieldset v-if="inviteRole === 'member'">
        <legend>Limit to events (optional)</legend>
        <p class="hint">Leave all unticked for staff who work every store and event.</p>
        <label v-for="event in visibleEvents" :key="event.id" class="inline">
          <input
            type="checkbox"
            :checked="inviteEvents.has(event.id)"
            @change="toggleEvent(event.id)"
          />
          <span>{{ event.name }}</span>
        </label>
        <p v-if="!visibleEvents.length" class="hint">No events yet.</p>
      </fieldset>

      <button type="submit" :disabled="busy">{{ busy ? 'Creating…' : 'Create invite code' }}</button>
    </form>

    <p v-if="newCode" class="code" role="status">
      Invite code: <strong>{{ newCode }}</strong> - valid for 14 days.
      <button type="button" class="copy" @click="copyCode(newCode)">{{ copied === newCode ? 'Copied' : 'Copy' }}</button>
    </p>

    <template v-if="invites.length">
      <h3>Outstanding invites</h3>
      <ul class="list muted">
        <li v-for="invite in invites" :key="invite.code">
          <div class="meta">
            <strong>{{ invite.code }}</strong>
            <span>
              {{ inviteLabel(invite) }}
              · {{ invite.usedBy ? 'used' : `expires ${when(invite.expiresAt)}` }}
            </span>
          </div>
          <button v-if="!invite.usedBy" type="button" @click="copyCode(invite.code)">
            {{ copied === invite.code ? 'Copied' : 'Copy' }}
          </button>
        </li>
      </ul>
    </template>

    <template v-if="activity.length">
      <h3>Activity</h3>
      <p class="hint">Who did what to the account's access, newest first. Kept for 18 months.</p>
      <ul class="activity">
        <li v-for="row in activity" :key="row.id">
          <span>{{ activityLine(row) }}</span>
          <small>{{ whenExactly(row.at) }}<template v-if="row.device"> · {{ row.device }}</template></small>
        </li>
      </ul>
      <button v-if="activityMore" type="button" :disabled="activityBusy" @click="loadActivity(true)">{{ activityBusy ? 'Loading…' : 'Show older' }}</button>
    </template>
  </section>
</template>

<style scoped>
.totals-toggle { display: flex; align-items: flex-start; gap: .6rem; padding: .6rem .75rem; border: 1px solid var(--zfy-line, #d6dde4); border-radius: 10px; background: var(--zfy-surface, #fff); cursor: pointer; }
.totals-toggle input { margin-top: .2rem; }
.totals-toggle span { display: flex; flex-direction: column; gap: .15rem; font-size: .875rem; }
.totals-toggle small { color: var(--zfy-muted, #5a6472); font-size: .76rem; }
.team { display: flex; flex-direction: column; gap: .75rem; max-width: 40rem; }
h2 { margin: 0; font-size: 1.05rem; }
h3 { margin: .75rem 0 0; font-size: .95rem; }
.hint { color: var(--zfy-muted, #5a6472); margin: 0; font-size: .875rem; }
.error { color: var(--zfy-danger, #c6512f); margin: 0; }
.code { margin: 0; font-size: .9rem; color: var(--zfy-accent-ink, #0a5a4a); }
.code strong { font-family: ui-monospace, monospace; letter-spacing: .08em; }
.code .copy { margin-left: .4rem; }
.list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: .4rem; }
.list li { display: flex; align-items: center; justify-content: space-between; gap: 1rem; border: 1px solid var(--zfy-line, #d6dde4); border-radius: 10px; padding: .6rem .8rem; background: var(--zfy-surface, #fff); }
.list.muted li { opacity: .8; }
/* On a phone the buttons take the row under the name instead of squeezing it. */
.list li { flex-wrap: wrap; }
.actions { display: flex; flex-wrap: wrap; gap: .35rem; justify-content: flex-end; flex: 1 1 16rem; }
.danger { color: var(--zfy-danger, #c6512f); }
.reset-code { border: 1px solid var(--zfy-accent, #0f7a64); border-radius: 10px; padding: .7rem .8rem; background: var(--zfy-surface, #fff); display: flex; flex-direction: column; gap: .5rem; align-items: flex-start; font-size: .875rem; }
.reset-code p { margin: 0; }
.reset-code .actions { flex: none; }
.reset-code code { font-family: ui-monospace, monospace; font-size: 1.05rem; letter-spacing: .06em; word-break: break-all; }
.activity { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: .3rem; font-size: .85rem; }
.activity li { display: flex; flex-direction: column; gap: .05rem; border-bottom: 1px solid var(--zfy-line, #d6dde4); padding-bottom: .3rem; }
.activity small { color: var(--zfy-muted, #5a6472); font-size: .74rem; }
.meta { display: flex; flex-direction: column; gap: .1rem; font-size: .9rem; }
.meta span { color: var(--zfy-muted, #5a6472); font-size: .78rem; }
.invite { display: flex; flex-direction: column; gap: .6rem; border: 1px solid var(--zfy-line, #d6dde4); border-radius: 12px; padding: 1rem; background: var(--zfy-surface, #fff); align-items: flex-start; }
.invite label { display: flex; flex-direction: column; gap: .25rem; font-size: .875rem; }
.invite label.inline { flex-direction: row; align-items: center; gap: .4rem; }
fieldset { border: 1px solid var(--zfy-line, #d6dde4); border-radius: 8px; padding: .6rem .8rem; display: flex; flex-direction: column; gap: .3rem; width: 100%; }
legend { font-size: .8rem; padding: 0 .3rem; color: var(--zfy-muted, #5a6472); }
</style>
