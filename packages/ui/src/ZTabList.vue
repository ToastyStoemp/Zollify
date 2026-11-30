<script setup lang="ts">
import './compat';
import { TabsList, TabsTrigger } from 'reka-ui';
import { Icon } from './icon';
import { useSelectedTab, type ChoiceOption } from './tabs';

/**
 * The row of tabs inside a ZTabs. `seg` is the shell's segmented control
 * (its global `.seg` rules style it, so it is the same control as before);
 * `underline` is the quieter row used inside a dialog; `chips` is a row of
 * pills a module styles itself (`.chips` on the row, `.chip` on each tab -
 * reach the tabs with `:deep(.chip)`, they are drawn a level down).
 *
 *   <ZTabList look="chips" :tabs="TABS" label="View"><template #tab="{ tab }">{{ tab.label }} <small>3</small></template></ZTabList>
 */
const props = withDefaults(defineProps<{ tabs: ChoiceOption[]; look?: 'seg' | 'underline' | 'chips'; label?: string }>(), { look: 'seg', label: undefined });
const LIST_CLASS = { seg: 'seg', underline: 'zfy-tabs', chips: 'chips' } as const;
const selected = useSelectedTab();
</script>

<template>
  <TabsList :class="LIST_CLASS[props.look]" :aria-label="props.label">
    <TabsTrigger v-for="tab in props.tabs" :key="tab.value" :value="tab.value" :disabled="tab.disabled" :class="{ on: selected() === tab.value, chip: props.look === 'chips' }">
      <slot name="tab" :tab="tab"><Icon v-if="tab.icon" :name="tab.icon" :size="14" />{{ tab.label }}</slot>
    </TabsTrigger>
  </TabsList>
</template>

<style scoped>
.zfy-tabs { display: flex; gap: .3rem; border-bottom: 1px solid var(--zfy-line); }
.zfy-tabs button { min-height: 0; padding: .45rem .7rem; border: 0; border-bottom: 2px solid transparent; border-radius: 0; background: none; color: var(--zfy-muted); font-size: .875rem; margin-bottom: -1px; }
.zfy-tabs button.on { color: var(--zfy-ink); border-bottom-color: var(--zfy-accent, #0e7c66); font-weight: 600; }
</style>
