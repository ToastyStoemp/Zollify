<script setup lang="ts">
import './compat';
import { DropdownMenuContent, DropdownMenuItem, DropdownMenuRoot, DropdownMenuTrigger } from 'reka-ui';
import { Icon } from './icon';

/**
 * A "more" menu: the caller's own button opens a short list of actions.
 * A popover under the button where there is room; on a phone a sheet above
 * the bottom tab bar, where a popover under the lowest card would end up
 * behind that bar.
 *
 *   <ZMenu :items="[{ id: 'edit', label: 'Edit', icon: 'settings' }]" @select="run">
 *     <template #trigger><button type="button" aria-label="More actions">…</button></template>
 *   </ZMenu>
 *
 * Behaviour is Reka UI's DropdownMenu: Enter, Space or ArrowDown opens it,
 * arrows move, typing a letter jumps to a label, Escape or a press outside
 * closes it, and focus returns to the button.
 */
export interface MenuItem {
  id: string;
  label: string;
  /** An Icon name, drawn before the label. */
  icon?: string;
  /** For the action that destroys something. */
  danger?: boolean;
  disabled?: boolean;
}

const props = defineProps<{ items: MenuItem[] }>();
const emit = defineEmits<{ select: [id: string] }>();
</script>

<template>
  <div class="zfy-menu">
    <!-- Not modal: the page behind stays live, and a press outside closes the menu and lands where it was aimed. -->
    <DropdownMenuRoot :modal="false">
      <DropdownMenuTrigger as-child><slot name="trigger" /></DropdownMenuTrigger>
      <DropdownMenuContent class="list" side="bottom" align="end" :side-offset="4">
        <DropdownMenuItem
          v-for="item in props.items"
          :key="item.id"
          as="button"
          type="button"
          :class="{ danger: item.danger }"
          :disabled="item.disabled"
          :text-value="item.label"
          @select="emit('select', item.id)"
        >
          <Icon v-if="item.icon" :name="item.icon" :size="14" />{{ item.label }}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenuRoot>
  </div>
</template>

<style scoped>
/* :deep throughout - the list is drawn by Reka's own components, a level below this one's scope. */
.zfy-menu { position: relative; }
.zfy-menu :deep([data-reka-popper-content-wrapper]) { z-index: var(--zfy-z-popover, 40) !important; }
.zfy-menu :deep(.list) { min-width: 11rem; display: flex; flex-direction: column; padding: .3rem; border: 1px solid var(--zfy-line, #d6dde4); border-radius: 10px; background: var(--zfy-surface, #fff); box-shadow: 0 12px 28px -12px var(--zfy-shadow, rgba(20,26,34,.4)); outline: none; }
.zfy-menu :deep(.list button) { display: flex; align-items: center; gap: .5rem; width: 100%; min-height: 2.4rem; padding: .3rem .6rem; border: 0; border-radius: 6px; background: none; color: var(--zfy-ink, #1a2230); font-size: .85rem; text-align: left; cursor: pointer; }
.zfy-menu :deep(.list button:hover:not(:disabled)), .zfy-menu :deep(.list button[data-highlighted]) { background: var(--zfy-bg, #f1f4f6); }
.zfy-menu :deep(.list button.danger) { color: var(--zfy-danger, #c6512f); }
/* 900 = where the shell's sidebar becomes a bottom tab bar. Reka places the
   list with inline styles; a sheet has one place, so they are overruled. */
@media (max-width: 900px) {
  .zfy-menu :deep([data-reka-popper-content-wrapper]) {
    position: fixed !important; transform: none !important; min-width: 0 !important;
    left: .75rem !important; right: .75rem; top: auto !important;
    bottom: calc(.5rem + var(--zfy-bottom-nav, 0px) + var(--safe-area-inset-bottom, env(safe-area-inset-bottom, 0px)));
  }
  .zfy-menu :deep(.list) { padding: .5rem; border-radius: 14px; }
  .zfy-menu :deep(.list button) { min-height: 2.8rem; font-size: .95rem; }
}
</style>
