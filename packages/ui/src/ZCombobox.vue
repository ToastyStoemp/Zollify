<script setup lang="ts">
import './compat';
import { computed, ref } from 'vue';
import { ComboboxContent, ComboboxInput, ComboboxItem, ComboboxRoot } from 'reka-ui';
import type { PickerOption } from './picker';

/**
 * A text field with a searchable list under it, where free text is a valid
 * answer (an HS code not in the list, a currency we do not know).
 *
 *   <ZCombobox v-model="form.tariffNo" :options="HS_OPTIONS" placeholder="4911.91.00" />
 *
 * Search matches a code prefix or a name substring; typed text that equals a
 * code or a name snaps to that entry on leaving the field, so a hand-typed
 * "ch" stores what a pick from the list would. Behaviour is Reka UI's
 * Combobox: roles, aria-activedescendant, arrows, Escape closing only the
 * list (not a dialog around it).
 */
const props = withDefaults(
  defineProps<{
    modelValue?: string;
    options: PickerOption[];
    /** What the model holds: the entry's code or its name. */
    store?: 'code' | 'name';
    placeholder?: string;
    upper?: boolean;
    disabled?: boolean;
  }>(),
  { modelValue: '', store: 'code', placeholder: '', upper: false, disabled: false },
);
const emit = defineEmits<{ 'update:modelValue': [value: string] }>();

/** Most lists are short; the country list is not, and 80 rows is plenty to scan. */
const MAX_SHOWN = 80;

const open = ref(false);
/**
 * Whether the arrow keys have moved through the list since the last
 * keystroke. Reka highlights the first match as you type; the old picker did
 * not, and Enter on typed text must keep the text (and submit a form), not
 * swap it for the first match.
 */
const navigated = ref(false);

const matches = computed(() => {
  const q = props.modelValue.trim().toLowerCase();
  const list = q ? props.options.filter((c) => c.code.toLowerCase().startsWith(q) || c.name.toLowerCase().includes(q)) : props.options;
  return list.slice(0, MAX_SHOWN);
});
const showing = computed(() => open.value && matches.value.length > 0);

const stored = (option: PickerOption): string => (props.store === 'code' ? option.code : option.name);

function setText(value: string): void {
  if (value !== props.modelValue) emit('update:modelValue', value);
}
function onType(value: string): void {
  navigated.value = false;
  setText(props.upper ? value.toUpperCase() : value);
}
/** Reka reports a pick as a change of its own value; the field's text is ours. */
function onPick(value: unknown): void {
  if (typeof value === 'string') setText(value);
  open.value = false;
}
function onOpen(value: boolean): void {
  open.value = value;
  if (!value) navigated.value = false;
}

/**
 * Runs before Reka's own key handling on the field. The first arrow press
 * shows the highlight Reka already put, unseen, on the first match - so it
 * lands on the first row, as before, instead of skipping it.
 */
function onKeydownCapture(e: KeyboardEvent): void {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    const field = e.currentTarget as HTMLElement;
    const hidden = !navigated.value && showing.value && field.parentElement?.querySelector('[data-highlighted]');
    navigated.value = true;
    if (hidden) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  } else if (e.key === 'Enter' && !navigated.value) {
    // Typed text and Enter: keep the text, and let a form around it submit.
    e.stopImmediatePropagation();
  }
}
function onBlur(): void {
  const val = props.modelValue.trim().toLowerCase();
  if (!val) return;
  const hit = props.options.find((c) => c.code.toLowerCase() === val) ?? props.options.find((c) => c.name.toLowerCase() === val);
  if (hit) setText(stored(hit));
  open.value = false;
}
</script>

<template>
  <!-- Our own box: Reka's root is drawn by a component a level down, out of reach of these scoped styles. -->
  <div class="picker">
    <!-- model-value stays null: a pick is reported each time, even of the entry already in the field. -->
    <ComboboxRoot
      :model-value="null"
      :open="showing"
      :disabled="props.disabled"
      ignore-filter
      open-on-focus
      :reset-search-term-on-blur="false"
      :reset-search-term-on-select="false"
      :highlight-on-hover="false"
      @update:model-value="onPick"
      @update:open="onOpen"
    >
      <ComboboxInput
        :model-value="props.modelValue"
        :placeholder="props.placeholder"
        :disabled="props.disabled"
        :class="{ upper: props.upper }"
        autocapitalize="off"
        spellcheck="false"
        @update:model-value="onType"
        @keydown.capture="onKeydownCapture"
        @blur="onBlur"
      />
      <ComboboxContent v-if="matches.length" :class="['menu', { nav: navigated }]">
        <ComboboxItem v-for="c in matches" :key="c.code" :value="stored(c)" as="button" type="button" tabindex="-1">
          <span class="code">{{ c.code }}</span>
          <span class="name">{{ c.name }}</span>
        </ComboboxItem>
      </ComboboxContent>
    </ComboboxRoot>
  </div>
</template>

<style scoped>
.picker { position: relative; }
.picker input { width: 100%; }
.picker input.upper { text-transform: uppercase; }
/* Reka gives the list display:flex inline; the rows fill it as they did as a block. */
.menu { position: absolute; left: 0; right: 0; top: 100%; z-index: var(--zfy-z-popover, 40); margin-top: .25rem; max-height: 14rem; overflow-y: auto; border-radius: 10px; background: var(--zfy-surface, #fff); border: 1px solid var(--zfy-line, #d6dde4); box-shadow: 0 12px 28px -12px var(--zfy-shadow, rgba(20,26,34,.35)); }
.menu button { display: flex; flex: none; align-items: center; gap: .5rem; width: 100%; min-height: 2.1rem; padding: .3rem .7rem; text-align: left; border: 0; border-radius: 0; background: none; font-size: .875rem; color: var(--zfy-ink, #1a2230); }
/* Highlight only what the arrows reached: Reka also highlights the first match while typing. */
.menu button:hover, .menu.nav button[data-highlighted] { background: var(--zfy-bg, #f1f4f6); }
.code { flex: 0 0 2.6rem; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .75rem; color: var(--zfy-accent-ink, #0a5a4a); }
.name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
