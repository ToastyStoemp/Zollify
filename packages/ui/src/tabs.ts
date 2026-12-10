import './compat';
import { defineComponent, h, inject, type InjectionKey } from 'vue';
import { TabsContent } from 'reka-ui';
import './tabs.css';

/**
 * Tabs: one row of choices, each showing its own panel. Behaviour is Reka
 * UI's Tabs (roles, aria-selected/aria-controls, arrow keys, Home/End); a
 * tab is selected as soon as it is tapped or arrowed to, as before.
 *
 *   <ZTabs v-model="mode">
 *     <section class="page">            <!-- ZTabs adds to this element, renders none -->
 *       <ZTabList :tabs="[{ value: 'own', label: 'What we own' }, …]" />
 *       <ZTabPanel value="own">…</ZTabPanel>
 *
 * A row of choices with no panel of its own (a filter, a mode switch over
 * shared fields) is not tabs: that is ZSegmented.
 */

/** One choice in a ZTabList or a ZSegmented. */
export interface ChoiceOption<T extends string = string> {
  value: T;
  label: string;
  /** An Icon name, drawn before the label. */
  icon?: string;
  disabled?: boolean;
}

/** The selected value, for ZTabList to mark its tab; Reka keeps it to itself. */
export const SELECTED_TAB: InjectionKey<() => string | undefined> = Symbol('zfy-selected-tab');
export const useSelectedTab = (): (() => string | undefined) => inject(SELECTED_TAB, () => undefined);

/** A tab's panel: a plain <div role="tabpanel">, whose contents exist only while its tab is selected. */
export const ZTabPanel = defineComponent({
  name: 'ZTabPanel',
  props: { value: { type: String, required: true } },
  setup: (props, { slots }) => () => h(TabsContent, { value: props.value }, () => slots.default?.()),
});
