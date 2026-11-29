import './compat';
import { defineComponent, h } from 'vue';
import { CollapsibleContent, CollapsibleRoot, CollapsibleTrigger } from 'reka-ui';

/**
 * A button that shows and hides a part of the page: a row's details, "Show
 * done", an Edit form. Behaviour is Reka UI's Collapsible: the button says
 * whether it is open and which part it controls (aria-expanded and
 * aria-controls), and the part exists only while open.
 *
 * Like the dialog parts, each adds its behaviour to the one element written
 * inside it and renders nothing itself, so markup and styles stay put:
 *
 *   <ZCollapsible v-model:open="showDone">
 *     <article class="card">                      <!-- holds both -->
 *       <ZCollapsibleTrigger><button type="button" class="quiet">Show done</button></ZCollapsibleTrigger>
 *       <ZCollapsibleContent><ul class="list">…</ul></ZCollapsibleContent>
 *
 * The trigger toggles by itself: the button keeps no @click of its own for that.
 */
export const ZCollapsible = defineComponent({
  name: 'ZCollapsible',
  props: { open: { type: Boolean, required: true } },
  emits: { 'update:open': (open: boolean) => typeof open === 'boolean' },
  setup(props, { emit, slots }) {
    return () =>
      h(CollapsibleRoot, { asChild: true, open: props.open, 'onUpdate:open': (open: boolean) => emit('update:open', open) }, () => slots.default?.());
  },
});

/** Wraps the button that opens and closes it. */
export const ZCollapsibleTrigger = defineComponent({
  name: 'ZCollapsibleTrigger',
  setup: (_, { slots }) => () => h(CollapsibleTrigger, { asChild: true }, () => slots.default?.()),
});

/** Wraps the part that is shown only while open (in place of the owner's own v-if). */
export const ZCollapsibleContent = defineComponent({
  name: 'ZCollapsibleContent',
  setup: (_, { slots }) => () => h(CollapsibleContent, { asChild: true }, () => slots.default?.()),
});
