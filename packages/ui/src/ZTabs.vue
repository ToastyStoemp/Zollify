<script setup lang="ts" generic="T extends string">
import './compat';
import { provide } from 'vue';
import { TabsRoot } from 'reka-ui';
import { SELECTED_TAB } from './tabs';

/**
 * Wraps the one element that holds both the tab row (ZTabList) and the
 * panels (ZTabPanel); it adds to that element and renders none of its own.
 * See tabs.ts.
 */
const props = defineProps<{ modelValue: T }>();
const emit = defineEmits<{ 'update:modelValue': [value: T] }>();

provide(SELECTED_TAB, () => props.modelValue);
/** Reka hands back the value of the tab picked - one of ours, so one of T. */
const onPick = (value: string | number): void => emit('update:modelValue', value as T);
</script>

<template>
  <TabsRoot as-child :model-value="props.modelValue" @update:model-value="onPick"><slot /></TabsRoot>
</template>
