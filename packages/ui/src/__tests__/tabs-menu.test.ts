// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { h, ref } from 'vue';
import ZMenu from '../ZMenu.vue';
import ZSegmented from '../ZSegmented.vue';
import ZTabList from '../ZTabList.vue';
import ZTabs from '../ZTabs.vue';
import { ZTabPanel } from '../tabs';
import { mount, settle } from './mount';

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.reverse()) cleanup();
  cleanups = [];
});

/** A key pressed on whatever has focus, as the keyboard would. */
async function key(name: string): Promise<void> {
  const target = (document.activeElement ?? document.body) as HTMLElement;
  target.dispatchEvent(new KeyboardEvent('keydown', { key: name, code: name === ' ' ? 'Space' : name, bubbles: true, cancelable: true }));
  target.dispatchEvent(new KeyboardEvent('keyup', { key: name, bubbles: true, cancelable: true }));
  await settle();
}
/** A press as a pointer makes it: Reka opens and picks on pointer events, not on click alone. */
async function pressOn(el: Element): Promise<void> {
  const init = { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' } as PointerEventInit;
  el.dispatchEvent(new PointerEvent('pointerdown', init));
  el.dispatchEvent(new MouseEvent('mousedown', init));
  el.dispatchEvent(new PointerEvent('pointerup', init));
  el.dispatchEvent(new MouseEvent('mouseup', init));
  el.dispatchEvent(new MouseEvent('click', init));
  await settle();
}

const TABS = [
  { value: 'own', label: 'What we own' },
  { value: 'claims', label: 'Claimed' },
  { value: 'old', label: 'Archive', disabled: true },
  { value: 'lent', label: 'Lent out' },
];

async function tabs(start = 'own') {
  const selected = ref(start);
  const mounted = await mount(() =>
    h(ZTabs, { modelValue: selected.value, 'onUpdate:modelValue': (v: string) => (selected.value = v) }, () =>
      h('section', [h(ZTabList, { tabs: TABS, label: 'Stock view' }), ...TABS.map((t) => h(ZTabPanel, { value: t.value }, () => `panel ${t.value}`))]),
    ),
  );
  cleanups.push(mounted.unmount);
  const tab = (label: string) => [...mounted.host.querySelectorAll<HTMLElement>('[role=tab]')].find((el) => el.textContent?.trim() === label)!;
  return { selected, host: mounted.host, tab };
}

describe('ZTabs', () => {
  it('wires the tab row, the selected tab and its panel together', async () => {
    const { host, tab } = await tabs();
    const list = host.querySelector('[role=tablist]')!;
    expect(list.classList.contains('seg')).toBe(true);
    expect(list.getAttribute('aria-label')).toBe('Stock view');
    expect(host.querySelectorAll('[role=tab]')).toHaveLength(4);

    const own = tab('What we own');
    expect(own.getAttribute('aria-selected')).toBe('true');
    expect(own.classList.contains('on')).toBe(true);
    expect(tab('Claimed').getAttribute('aria-selected')).toBe('false');
    expect(tab('Claimed').classList.contains('on')).toBe(false);

    const panels = host.querySelectorAll('[role=tabpanel]:not([hidden])');
    expect(panels).toHaveLength(1);
    expect(panels[0]!.textContent).toBe('panel own');
    expect(own.getAttribute('aria-controls')).toBe(panels[0]!.id);
    expect(panels[0]!.getAttribute('aria-labelledby')).toBe(own.id);
  });

  it('selects the tab that is pressed and shows its panel', async () => {
    const { host, tab, selected } = await tabs();
    await pressOn(tab('Claimed'));
    expect(selected.value).toBe('claims');
    expect(tab('Claimed').classList.contains('on')).toBe(true);
    expect(host.querySelector('[role=tabpanel]:not([hidden])')!.textContent).toBe('panel claims');
  });

  it('follows the model when it is changed from outside', async () => {
    const { host, tab, selected } = await tabs();
    selected.value = 'lent';
    await settle();
    expect(tab('Lent out').getAttribute('aria-selected')).toBe('true');
    expect(host.querySelector('[role=tabpanel]:not([hidden])')!.textContent).toBe('panel lent');
  });

  it('moves and selects with the arrow keys, skipping a disabled tab, and wraps', async () => {
    const { tab, selected } = await tabs();
    tab('What we own').focus();
    await key('ArrowRight');
    expect(selected.value).toBe('claims');
    await key('ArrowRight');
    expect(selected.value).toBe('lent');
    await key('ArrowRight');
    expect(selected.value).toBe('own');
    await key('ArrowLeft');
    expect(selected.value).toBe('lent');
    expect(document.activeElement).toBe(tab('Lent out'));
  });

  it('jumps to the first and last tab with Home and End', async () => {
    const { tab, selected } = await tabs('claims');
    tab('Claimed').focus();
    await key('End');
    expect(selected.value).toBe('lent');
    await key('Home');
    expect(selected.value).toBe('own');
  });

  it('does not select a disabled tab', async () => {
    const { tab, selected } = await tabs();
    expect((tab('Archive') as HTMLButtonElement).disabled).toBe(true);
    await pressOn(tab('Archive'));
    expect(selected.value).toBe('own');
  });
});

describe('ZSegmented', () => {
  async function segmented() {
    const picked = ref<'cash' | 'card' | 'all'>('all');
    const onPick = vi.fn((v: 'cash' | 'card' | 'all') => (picked.value = v));
    const options = [
      { value: 'all' as const, label: 'All' },
      { value: 'cash' as const, label: 'Cash' },
      { value: 'card' as const, label: 'Card' },
    ];
    const mounted = await mount(() => h(ZSegmented<'cash' | 'card' | 'all'>, { modelValue: picked.value, options, label: 'Payment method', 'onUpdate:modelValue': onPick }));
    cleanups.push(mounted.unmount);
    const choice = (label: string) => [...mounted.host.querySelectorAll<HTMLElement>('button')].find((el) => el.textContent?.trim() === label)!;
    return { picked, onPick, host: mounted.host, choice };
  }

  it('is a labelled group of radio buttons with one checked', async () => {
    const { host, choice } = await segmented();
    const group = host.querySelector('.seg')!;
    expect(group.getAttribute('aria-label')).toBe('Payment method');
    expect(host.querySelectorAll('[role=radio]')).toHaveLength(3);
    expect(host.querySelectorAll('[role=tab]')).toHaveLength(0);
    expect(choice('All').getAttribute('aria-checked')).toBe('true');
    expect(choice('All').classList.contains('on')).toBe(true);
    expect(choice('Cash').getAttribute('aria-checked')).toBe('false');
  });

  it('picks the pressed choice and only that one', async () => {
    const { host, choice, picked, onPick } = await segmented();
    await pressOn(choice('Card'));
    expect(picked.value).toBe('card');
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(host.querySelectorAll('[aria-checked=true]')).toHaveLength(1);
    expect(host.querySelectorAll('button.on')).toHaveLength(1);
  });

  it('keeps the selection when the selected choice is pressed again', async () => {
    const { host, choice, picked, onPick } = await segmented();
    await pressOn(choice('All'));
    expect(onPick).not.toHaveBeenCalled();
    expect(picked.value).toBe('all');
    expect(host.querySelectorAll('[aria-checked=true]')).toHaveLength(1);
  });
});

describe('ZMenu', () => {
  const ITEMS = [
    { id: 'edit', label: 'Edit', icon: 'settings' },
    { id: 'duplicate', label: 'Duplicate' },
    { id: 'locked', label: 'Locked', disabled: true },
    { id: 'delete', label: 'Delete', danger: true },
  ];
  async function menu() {
    const onSelect = vi.fn();
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    const mounted = await mount(() => h(ZMenu, { items: ITEMS, onSelect }, { trigger: () => h('button', { type: 'button', 'aria-label': 'More actions' }, '…') }));
    cleanups.push(mounted.unmount, () => outside.remove());
    const trigger = mounted.host.querySelector<HTMLElement>('button[aria-label="More actions"]')!;
    const items = () => [...document.querySelectorAll<HTMLElement>('[role=menuitem]')];
    const item = (label: string) => items().find((el) => el.textContent?.trim() === label)!;
    const isOpen = () => document.querySelector('[role=menu]') !== null;
    const openWithKeyboard = async (): Promise<void> => {
      trigger.focus();
      await key('ArrowDown');
    };
    return { onSelect, trigger, items, item, isOpen, openWithKeyboard, outside };
  }

  it('is closed until its button is used, and says so', async () => {
    const { trigger, isOpen } = await menu();
    expect(isOpen()).toBe(false);
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('opens on a press, listing every item with its state', async () => {
    const { trigger, items, item, isOpen } = await menu();
    await pressOn(trigger);
    expect(isOpen()).toBe(true);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(items().map((el) => el.textContent?.trim())).toEqual(['Edit', 'Duplicate', 'Locked', 'Delete']);
    expect(item('Delete').classList.contains('danger')).toBe(true);
    expect(item('Locked').getAttribute('aria-disabled')).toBe('true');
    expect(item('Edit').querySelector('svg')).not.toBeNull();
  });

  it('opens from the keyboard and moves with the arrows, past a disabled item', async () => {
    const { item, isOpen, openWithKeyboard } = await menu();
    await openWithKeyboard();
    expect(isOpen()).toBe(true);
    expect(document.activeElement).toBe(item('Edit'));
    await key('ArrowDown');
    expect(document.activeElement).toBe(item('Duplicate'));
    await key('ArrowDown');
    expect(document.activeElement).toBe(item('Delete'));
    await key('ArrowUp');
    expect(document.activeElement).toBe(item('Duplicate'));
  });

  it('emits select once for the chosen item and closes', async () => {
    const { onSelect, isOpen, openWithKeyboard } = await menu();
    await openWithKeyboard();
    await key('ArrowDown');
    await key('Enter');
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith('duplicate');
    expect(isOpen()).toBe(false);
  });

  it('closes on Escape and gives focus back to its button', async () => {
    const { onSelect, trigger, isOpen, openWithKeyboard } = await menu();
    await openWithKeyboard();
    await key('Escape');
    await settle();
    expect(isOpen()).toBe(false);
    expect(document.activeElement).toBe(trigger);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('closes on a press outside without choosing anything', async () => {
    const { onSelect, trigger, isOpen, outside } = await menu();
    await pressOn(trigger);
    expect(isOpen()).toBe(true);
    await pressOn(outside);
    expect(isOpen()).toBe(false);
    expect(onSelect).not.toHaveBeenCalled();
  });
});

describe('the chips look (module tab rows)', () => {
  it('ZTabList draws .chips with .chip tabs, and a tab can carry its own content', async () => {
    const selected = ref('orders');
    const tabsList = [
      { value: 'orders', label: 'Orders' },
      { value: 'prices', label: 'Trade prices' },
    ];
    const mounted = await mount(() =>
      h(ZTabs, { modelValue: selected.value, 'onUpdate:modelValue': (v: string) => (selected.value = v) }, () =>
        h('div', [
          h(ZTabList, { tabs: tabsList, look: 'chips', label: 'View' }, { tab: ({ tab }: { tab: { value: string; label: string } }) => [tab.label, tab.value === 'orders' ? h('small', ' 3') : null] }),
          ...tabsList.map((t) => h(ZTabPanel, { value: t.value }, () => t.label)),
        ]),
      ),
    );
    cleanups.push(mounted.unmount);
    const list = mounted.host.querySelector('[role=tablist]')!;
    expect(list.classList.contains('chips')).toBe(true);
    const tabs = [...list.querySelectorAll<HTMLElement>('[role=tab]')];
    expect(tabs.every((t) => t.classList.contains('chip'))).toBe(true);
    expect(tabs[0]!.querySelector('small')!.textContent).toBe(' 3');
    tabs[0]!.focus();
    await key('ArrowRight');
    expect(selected.value).toBe('prices');
    expect(tabs[1]!.classList.contains('on')).toBe(true);
  });

  it('ZSegmented draws .chips with .chip radios', async () => {
    const year = ref('2026');
    const mounted = await mount(() =>
      h(ZSegmented<string>, { modelValue: year.value, look: 'chips', label: 'Year', options: [{ value: '2026', label: '2026' }, { value: '2025', label: '2025' }], 'onUpdate:modelValue': (v: string) => (year.value = v) }),
    );
    cleanups.push(mounted.unmount);
    const group = mounted.host.querySelector('[role=radiogroup]')!;
    expect(group.classList.contains('chips')).toBe(true);
    expect(group.classList.contains('seg')).toBe(false);
    const radios = [...group.querySelectorAll<HTMLElement>('[role=radio]')];
    expect(radios.every((r) => r.classList.contains('chip'))).toBe(true);
    await pressOn(radios[1]!);
    expect(year.value).toBe('2025');
  });
});
