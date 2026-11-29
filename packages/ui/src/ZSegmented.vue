<script setup lang="ts" generic="T extends string">
import './compat';
import { RadioGroupItem, RadioGroupRoot } from 'reka-ui';
import { Icon } from './icon';
import type { ChoiceOption } from './tabs';

/**
 * One choice out of a few, with no panel of its own: a filter, a currency
 * switch, a mode over shared fields. The shell's segmented control (its
 * global `.seg` rules style it), announced as a group of radio buttons:
 * one tab stop, and the arrow keys move the choice (Reka UI's RadioGroup).
 *
 *   <ZSegmented v-model="revenueMode" :options="currencies" label="Revenue currency" />
 *
 * Exactly one is always selected.
 */
const props = defineProps<{ modelValue: T; options: ChoiceOption<T>[]; label?: string }>();
const emit = defineEmits<{ 'update:modelValue': [value: T] }>();

/** Reka hands back the value of the choice picked - one of ours, so one of T. */
function pick(value: unknown): void {
  if (typeof value === 'string' && value !== props.modelValue) emit('update:modelValue', value as T);
}
</script>

<template>
  <RadioGroupRoot class="seg" orientation="horizontal" :model-value="props.modelValue" :aria-label="props.label" @update:model-value="pick">
    <RadioGroupItem v-for="option in props.options" :key="option.value" :value="option.value" :disabled="option.disabled" :class="{ on: props.modelValue === option.value }">
      <Icon v-if="option.icon" :name="option.icon" :size="14" />{{ option.label }}
    </RadioGroupItem>
  </RadioGroupRoot>
</template>
