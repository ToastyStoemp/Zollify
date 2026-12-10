import './compat';
import { defineComponent, h } from 'vue';
import { Toggle } from 'reka-ui';

/**
 * An on/off button: "vs. day before" on a chart. Adds Reka UI's Toggle to
 * the button written inside it, which then says whether it is on
 * (aria-pressed) and flips on a press; the button keeps its own markup and
 * classes, and no @click of its own for that.
 *
 *   <ZToggle v-model:pressed="compareDaily"><button type="button" :class="['toggle', { on: compareDaily }]">vs. day before</button></ZToggle>
 */
export const ZToggle = defineComponent({
  name: 'ZToggle',
  props: {
    pressed: { type: Boolean, required: true },
    disabled: { type: Boolean, default: false },
  },
  emits: { 'update:pressed': (pressed: boolean) => typeof pressed === 'boolean' },
  setup(props, { emit, slots }) {
    return () =>
      h(Toggle, { asChild: true, modelValue: props.pressed, disabled: props.disabled, 'onUpdate:modelValue': (v: boolean) => emit('update:pressed', v) }, () => slots.default?.());
  },
});
