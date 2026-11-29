// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { h, ref } from 'vue';
import { ZToggle } from '../toggle';
import { mount, settle } from './mount';

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.reverse()) cleanup();
  cleanups = [];
});

async function toggle(start = false, disabled = false) {
  const pressed = ref(start);
  const mounted = await mount(() =>
    h(ZToggle, { pressed: pressed.value, disabled, 'onUpdate:pressed': (v: boolean) => (pressed.value = v) }, () =>
      h('button', { type: 'button', class: ['toggle', { on: pressed.value }] }, 'vs. day before'),
    ),
  );
  cleanups.push(mounted.unmount);
  return { pressed, button: () => mounted.host.querySelector<HTMLButtonElement>('button')!, host: mounted.host };
}

describe('ZToggle', () => {
  it('is the written button, saying whether it is on', async () => {
    const { button, host } = await toggle();
    expect(host.children).toHaveLength(1);
    expect(button().classList.contains('toggle')).toBe(true);
    expect(button().getAttribute('aria-pressed')).toBe('false');
  });

  it('a press turns it on and off', async () => {
    const { button, pressed } = await toggle();
    button().click();
    await settle();
    expect(pressed.value).toBe(true);
    expect(button().getAttribute('aria-pressed')).toBe('true');
    expect(button().classList.contains('on')).toBe(true);
    button().click();
    await settle();
    expect(pressed.value).toBe(false);
  });

  it('follows the model when it changes from outside', async () => {
    const { button, pressed } = await toggle();
    pressed.value = true;
    await settle();
    expect(button().getAttribute('aria-pressed')).toBe('true');
  });

  it('disabled, a press does nothing', async () => {
    const { button, pressed } = await toggle(false, true);
    expect(button().disabled).toBe(true);
    button().click();
    await settle();
    expect(pressed.value).toBe(false);
  });
});
