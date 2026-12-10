<script setup lang="ts">
import './compat';
import { computed, ref, shallowRef, watch } from 'vue';
import { CalendarDate, parseDate, type DateValue } from '@internationalized/date';
import { CalendarCell, CalendarCellTrigger, CalendarGrid, CalendarGridBody, CalendarGridHead, CalendarGridRow, CalendarHeadCell, CalendarNext, CalendarPrev, CalendarRoot } from 'reka-ui';
import { Icon } from './icon';

/**
 * Hotel-style date range: first pick the start, then the end; a pick before
 * the start moves the start; a pick with both set starts again.
 *
 *   <ZDateRange v-model:start="form.dateStart" v-model:end="form.dateEnd" />
 *
 * Values are ISO `yyyy-mm-dd` days (what the data model stores, no time
 * zone); the user sees `dd/mm/yyyy`. Two months, weeks from Monday.
 *
 * The grid and its keys are Reka UI's Calendar: the days are one tab stop,
 * arrows move by day and week, Page Up/Down by month, Enter or Space picks.
 * It is used as a single-date calendar that reports each pick; the range
 * rules are ours, because Reka's own range calendar has different ones
 * (a second press on the start clears it, a pick before the start swaps).
 */
const props = withDefaults(defineProps<{ start?: string; end?: string; startLabel?: string; endLabel?: string }>(), {
  start: '',
  end: '',
  startLabel: 'Start',
  endLabel: 'End',
});
const emit = defineEmits<{ 'update:start': [v: string]; 'update:end': [v: string] }>();

const WEEKDAYS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function parseISO(s: string): CalendarDate | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s || '')) return null;
  try {
    return parseDate(s);
  } catch {
    return null;
  }
}
function fmtEU(iso: string): string {
  const p = parseISO(iso);
  return p ? `${String(p.day).padStart(2, '0')}/${String(p.month).padStart(2, '0')}/${p.year}` : '';
}
/** Days since epoch - a timezone-free integer for ordering. */
const ord = (d: { year: number; month: number; day: number }): number => Math.floor(Date.UTC(d.year, d.month - 1, d.day) / 86400000);
function ordISO(iso: string): number | null {
  const p = parseISO(iso);
  return p ? ord(p) : null;
}
/** Today on this device's calendar, as the rest of the app counts days (localIsoDay). */
function todayLocal(): CalendarDate {
  const n = new Date();
  return new CalendarDate(n.getFullYear(), n.getMonth() + 1, n.getDate());
}

const open = ref(false);
const hover = ref<number | null>(null);
/**
 * Reka's placeholder: its month is the first one shown, and its day is the
 * one the days' single tab stop sits on - the start, else the end, else today.
 */
const view = shallowRef<DateValue>(todayLocal());
function resetView(): void {
  view.value = parseISO(props.start) ?? parseISO(props.end) ?? todayLocal();
}
resetView();

const startOrd = computed(() => ordISO(props.start));
const endOrd = computed(() => ordISO(props.end));
const today = ord(todayLocal());

function inRange(o: number): boolean {
  const s = startOrd.value;
  if (s == null) return false;
  const e = endOrd.value ?? (hover.value != null && hover.value >= s ? hover.value : null);
  return e != null && o > Math.min(s, e) && o < Math.max(s, e);
}
const isEdge = (o: number): boolean => startOrd.value === o || endOrd.value === o;
function dayClass(day: DateValue): Record<string, boolean> {
  const o = ord(day);
  return { day: true, edge: isEdge(o), mid: inRange(o) && !isEdge(o), today: o === today && !isEdge(o) };
}

function pick(day: DateValue): void {
  const iso = day.toString();
  const o = ord(day);
  const s = startOrd.value;
  if (s == null || endOrd.value != null) {
    emit('update:start', iso);
    emit('update:end', '');
    hover.value = null;
    return;
  }
  if (o < s) {
    emit('update:start', iso);
    return;
  }
  emit('update:end', iso);
  hover.value = null;
  open.value = false;
}
/** Reka reports each pick as a new value of its own; ours stays null, so every pick arrives. */
function onPick(value: DateValue | DateValue[] | undefined): void {
  if (value && !Array.isArray(value)) pick(value);
}
function onView(value: DateValue | undefined): void {
  if (value) view.value = value;
}
function clearAll(): void {
  emit('update:start', '');
  emit('update:end', '');
  hover.value = null;
}
function toggle(): void {
  if (!open.value) resetView();
  open.value = !open.value;
}
watch(
  () => [props.start, props.end],
  () => {
    if (!open.value) resetView();
  },
);

const summary = computed(() => {
  const s = fmtEU(props.start);
  const e = fmtEU(props.end);
  if (s && e) return `${s} → ${e}`;
  if (s) return `${s} → …`;
  return '';
});
const monthLabel = (d: DateValue): string => `${MONTHS[d.month - 1]} ${d.year}`;
</script>

<template>
  <div class="range">
    <button type="button" :class="['trigger', { open }]" @click="toggle">
      <span v-if="summary" class="text">{{ summary }}</span>
      <span v-else class="text placeholder">{{ startLabel }} → {{ endLabel }} (dd/mm/yyyy)</span>
      <span v-if="summary" class="clear" role="button" aria-label="Clear dates" @click.stop="clearAll"><Icon name="x" :size="14" /></span>
      <Icon v-else name="calendar" :size="14" />
    </button>

    <!-- Inline, not floated: never clipped inside a scrolling sheet. -->
    <CalendarRoot
      v-if="open"
      v-slot="{ grid }"
      class="panel"
      locale="en-GB"
      :model-value="null"
      :placeholder="view"
      :number-of-months="2"
      :week-starts-on="1"
      prevent-deselect
      @update:model-value="onPick"
      @update:placeholder="onView"
    >
      <div class="head">
        <CalendarPrev as-child><button type="button" class="quiet nav" aria-label="Previous month"><Icon name="chevron-left" :size="16" /></button></CalendarPrev>
        <span>Pick the start, then the end</span>
        <CalendarNext as-child><button type="button" class="quiet nav" aria-label="Next month"><Icon name="chevron-right" :size="16" /></button></CalendarNext>
      </div>
      <div class="months">
        <div v-for="mo in grid" :key="mo.value.toString()" class="month">
          <p>{{ monthLabel(mo.value) }}</p>
          <CalendarGrid as="div" class="grid">
            <CalendarGridHead as="div" class="rows">
              <CalendarGridRow as="div" class="rows">
                <CalendarHeadCell v-for="w in WEEKDAYS" :key="w" as="span" class="wd">{{ w }}</CalendarHeadCell>
              </CalendarGridRow>
            </CalendarGridHead>
            <CalendarGridBody as="div" class="rows">
              <CalendarGridRow v-for="(week, wi) in mo.rows" :key="wi" as="div" class="rows">
                <CalendarCell v-for="d in week" :key="d.toString()" :date="d" as="span" class="cell">
                  <!-- A day of the month next door is a blank, as on a printed calendar. -->
                  <CalendarCellTrigger v-if="d.month === mo.value.month" :day="d" :month="mo.value" as="button" type="button" :class="dayClass(d)" @mouseenter="hover = ord(d)">
                    {{ d.day }}
                  </CalendarCellTrigger>
                </CalendarCell>
              </CalendarGridRow>
            </CalendarGridBody>
          </CalendarGrid>
        </div>
      </div>
      <div class="foot">
        <button type="button" class="quiet" @click="clearAll">Clear</button>
        <button type="button" @click="open = false">Done</button>
      </div>
    </CalendarRoot>
  </div>
</template>

<style scoped>
.range { display: flex; flex-direction: column; gap: .5rem; }
.trigger { display: flex; align-items: center; gap: .5rem; width: 100%; text-align: left; font-weight: 400; color: var(--zfy-ink, #1a2230); }
.trigger.open { border-color: var(--zfy-accent, #0e7c66); }
.text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.placeholder { color: var(--zfy-muted, #5a6472); }
.clear { display: inline-flex; color: var(--zfy-muted, #5a6472); }
.clear:hover { color: var(--zfy-ink, #1a2230); }
.panel { border: 1px solid var(--zfy-line, #d6dde4); border-radius: 12px; padding: .75rem; background: var(--zfy-surface, #fff); box-shadow: 0 12px 28px -16px var(--zfy-shadow, rgba(20,26,34,.35)); }
.head { display: flex; align-items: center; justify-content: space-between; font-size: .75rem; color: var(--zfy-muted, #5a6472); margin-bottom: .5rem; }
.nav { min-height: 2.2rem; min-width: 2.2rem; padding: .1rem .3rem; }
.months { display: flex; gap: 1rem; flex-wrap: wrap; }
.month { flex: 1 1 15.5rem; min-width: 0; }
.month p { margin: 0 0 .3rem; text-align: center; font-size: .85rem; font-weight: 600; }
/* Reka's head, body and week rows add no boxes: the days sit in one seven-column grid, as before. */
.grid { display: grid; grid-template-columns: repeat(7, 1fr); gap: 2px; }
.rows { display: contents; }
.cell { display: flex; flex-direction: column; min-width: 0; }
.wd { text-align: center; font-size: .62rem; font-weight: 600; color: var(--zfy-muted, #5a6472); padding: .2rem 0; }
.day { flex: 1; min-height: 2.3rem; padding: 0; font-size: .78rem; font-weight: 400; border: 0; border-radius: 8px; background: none; color: var(--zfy-ink, #1a2230); }
.day:hover { background: var(--zfy-bg, #f1f4f6); }
.day.edge { background: var(--zfy-accent, #0e7c66); color: var(--zfy-on-accent, #fff); font-weight: 700; }
.day.mid { background: var(--zfy-accent-soft, #deeee9); color: var(--zfy-accent-ink, #0a5a4a); border-radius: 0; }
.day.today { box-shadow: inset 0 0 0 1px var(--zfy-line, #d6dde4); }
.foot { display: flex; justify-content: space-between; margin-top: .6rem; padding-top: .5rem; border-top: 1px solid var(--zfy-line, #d6dde4); }
.foot button { min-height: 2.2rem; font-size: .8rem; }
</style>
