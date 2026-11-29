// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { h, ref } from 'vue';
import { ZCollapsible, ZCollapsibleContent, ZCollapsibleTrigger } from '../collapsible';
import { mount, settle } from './mount';

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.reverse()) cleanup();
  cleanups = [];
});

/** A card with a "Show done" button and a list, as tax-deadlines writes it. */
async function card(start = false) {
  const open = ref(start);
  const mounted = await mount(() =>
    h(ZCollapsible, { open: open.value, 'onUpdate:open': (v: boolean) => (open.value = v) }, () =>
      h('article', { class: 'card' }, [
        h(ZCollapsibleTrigger, () => h('button', { type: 'button', class: 'quiet toggle' }, 'Show done')),
        h(ZCollapsibleContent, () => h('ul', { class: 'list' }, [h('li', 'Filed')])),
      ]),
    ),
  );
  cleanups.push(mounted.unmount);
  const button = () => mounted.host.querySelector<HTMLButtonElement>('button')!;
  const list = () => mounted.host.querySelector<HTMLElement>('ul.list');
  return { open, host: mounted.host, button, list };
}

describe('ZCollapsible', () => {
  it('renders the written elements only, no wrappers of its own', async () => {
    const { host } = await card(true);
    expect(host.children).toHaveLength(1);
    expect(host.firstElementChild!.tagName).toBe('ARTICLE');
    expect(host.querySelector('article > button')).not.toBeNull();
    expect(host.querySelector('article > ul.list')).not.toBeNull();
  });

  it('closed: the button says so and the part is not there', async () => {
    const { button, list } = await card();
    expect(button().getAttribute('aria-expanded')).toBe('false');
    expect(list()).toBeNull();
  });

  it('a press opens it, and the button points at the part it shows', async () => {
    const { button, list, open } = await card();
    button().click();
    await settle();
    expect(open.value).toBe(true);
    expect(button().getAttribute('aria-expanded')).toBe('true');
    expect(list()).not.toBeNull();
    expect(button().getAttribute('aria-controls')).toBe(list()!.id);
  });

  it('a second press closes it again', async () => {
    const { button, open, list } = await card(true);
    button().click();
    await settle();
    expect(open.value).toBe(false);
    expect(list()).toBeNull();
  });

  it('follows the model when it changes from outside', async () => {
    const { open, list, button } = await card();
    open.value = true;
    await settle();
    expect(list()).not.toBeNull();
    expect(button().getAttribute('aria-expanded')).toBe('true');
  });
});
