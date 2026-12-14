<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue';
import type { SalesEvent } from '@zollify/shared';
import { eventHasEnded, fmtDayRange, localIsoDay } from '@zollify/shared';
import { sdk } from '../runtime';

const events = computed(() => sdk().data.events.list());
const activeId = computed(() => sdk().data.events.active()?.id ?? null);

/**
 * Same rule as inventory reservations (eventHasEnded): closed, or its last day
 * has passed - judged on today's date each time, so a screen left open past
 * midnight moves yesterday's event to Past.
 */
const today = ref(localIsoDay());
const tick = setInterval(() => (today.value = localIsoDay()), 60_000);
onUnmounted(() => clearInterval(tick));
const isOver = (e: SalesEvent): boolean => eventHasEnded(e, today.value);
const dateKey = (e: { dateStart?: string; dateEnd?: string }): string => e.dateStart || e.dateEnd || '';
const upcoming = computed(() => events.value.filter((e) => !isOver(e)).sort((a, b) => dateKey(a).localeCompare(dateKey(b))));
const past = computed(() => events.value.filter((e) => isOver(e)).sort((a, b) => dateKey(b).localeCompare(dateKey(a))));

function when(event: { dateStart?: string; dateEnd?: string }): string {
  const start = event.dateStart || event.dateEnd;
  if (!start) return 'No dates yet';
  return fmtDayRange(start, event.dateEnd);
}
</script>

<template>
  <section class="page customs-index">
    <header><h1>Customs (France)</h1></header>
    <p class="lede">
      Export and re-import preparation for the French side of the trip: packing lists, a proforma and a
      DTI filing sheet, built from an event's claimed stock and its sales. You file the declaration yourself
      in DELTA IE on douane.gouv.fr, or through a customs broker - this module does not submit it.
    </p>

    <p v-if="events.length === 0" class="empty">
      No events yet. Create one in Events, then come back to prepare its paperwork.
    </p>

    <template v-else>
      <template v-for="group in [{ label: 'Upcoming', list: upcoming }, { label: 'Past', list: past }]" :key="group.label">
        <template v-if="group.list.length">
          <h2>{{ group.label }}</h2>
          <ul class="events">
            <li v-for="event in group.list" :key="event.id">
              <router-link :to="{ name: 'customs-fr:documents', params: { eventId: event.id } }">
                <span class="name">
                  {{ event.name }}
                  <span v-if="event.id === activeId" class="badge">Active</span>
                </span>
                <span class="when">{{ when(event) }} · {{ event.currency }}</span>
              </router-link>
            </li>
          </ul>
        </template>
      </template>
    </template>
  </section>
</template>

<style scoped>
h2 { margin: .25rem 0 -.5rem; font-size: .8rem; font-weight: 600; letter-spacing: .06em; text-transform: uppercase; color: var(--zfy-muted, #5a6472); }
.events { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: .5rem; }
.events a {
  display: flex; flex-direction: column; gap: .15rem; text-decoration: none; color: inherit;
  border: 1px solid var(--zfy-line, #d6dde4); border-radius: 10px; padding: .75rem 1rem;
  background: var(--zfy-surface, #fff);
}
.events a:hover { border-color: var(--zfy-accent, #0e7c66); }
.name { font-weight: 600; display: flex; align-items: center; gap: .5rem; }
.when { font-size: .8rem; color: var(--zfy-muted, #5a6472); font-variant-numeric: tabular-nums; }
.badge { font-size: .7rem; text-transform: uppercase; letter-spacing: .08em; color: var(--zfy-accent-ink, #0a5a4a); background: var(--zfy-accent-soft, #deeee9); border-radius: 999px; padding: .1rem .5rem; font-weight: 600; }
</style>
