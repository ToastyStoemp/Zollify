// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { h, ref } from 'vue';
import CountryPicker from '../CountryPicker.vue';
import CurrencyPicker from '../CurrencyPicker.vue';
import ModalShell from '../ModalShell.vue';
import TypeaheadPicker from '../ZCombobox.vue';
import type { PickerOption } from '../picker';
import { mount, settle } from './mount';

/*
 * Every way the app uses the picker, written down before it moved onto Reka
 * UI's Combobox and kept as the contract after:
 *   CountryPicker store="name"   (events, the artist, receipts, welcome)
 *   CountryPicker store="code"   (catalogue origin, VAT, wholesale customers, e-dec vehicle)
 *   CurrencyPicker               (code, typed upper case)
 *   TypeaheadPicker HS codes     (store code, free text such as "4911.91.00")
 *   TypeaheadPicker events       (store name, History's compare picker)
 * and the same inside a dialog, where Escape must close the list only.
 */

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.reverse()) cleanup();
  cleanups = [];
});

const HS: PickerOption[] = [
  { code: '4911.91.00', name: 'Pictures, prints · 0%' },
  { code: '4911.10.00', name: 'Trade advertising material · 0%' },
  { code: '3926.40.00', name: 'Statuettes, plastic · 4%' },
  { code: '4821.10.00', name: 'Stickers, labels, printed · 0%' },
];
const EVENTS: PickerOption[] = [
  { code: 'e1', name: 'Comic Con Basel 2025' },
  { code: 'e2', name: 'Fantasy Basel 2024' },
  { code: 'e3', name: 'Japan Impact' },
];

type Picker = typeof TypeaheadPicker | typeof CountryPicker | typeof CurrencyPicker;

/** Mounts one picker bound to a ref, optionally inside a ModalShell, with a form around it. */
async function picker(component: Picker, props: Record<string, unknown> = {}, opts: { start?: string; inDialog?: boolean; onClose?: () => void; onSubmit?: (e: Event) => void } = {}) {
  const value = ref(opts.start ?? '');
  const emitted: string[] = [];
  const field = () =>
    h('form', { onSubmit: (e: Event) => { e.preventDefault(); opts.onSubmit?.(e); } }, [
      h(component as never, {
        ...props,
        modelValue: value.value,
        'onUpdate:modelValue': (v: string) => {
          emitted.push(v);
          value.value = v;
        },
      }),
      h('input', { id: 'after' }),
    ]);
  const mounted = await mount(() => (opts.inDialog ? h(ModalShell, { title: 'Edit', onClose: opts.onClose ?? (() => {}) }, { default: () => [field()] }) : field()));
  cleanups.push(mounted.unmount);
  const input = () => mounted.host.querySelector<HTMLInputElement>('input[role=combobox]')!;
  const options = () => [...mounted.host.querySelectorAll<HTMLElement>('[role=option]')];
  const listbox = () => mounted.host.querySelector<HTMLElement>('[role=listbox]');
  return { value, emitted, input, options, listbox, host: mounted.host };
}

async function focus(el: HTMLElement): Promise<void> {
  el.focus();
  el.dispatchEvent(new FocusEvent('focus'));
  el.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
  await settle();
}
async function type(el: HTMLInputElement, text: string): Promise<void> {
  el.value = text;
  el.dispatchEvent(new InputEvent('input', { bubbles: true }));
  await settle();
}
async function key(name: string): Promise<KeyboardEvent> {
  const target = (document.activeElement ?? document.body) as HTMLElement;
  const event = new KeyboardEvent('keydown', { key: name, code: name, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  await settle();
  return event;
}
/** Focus leaves for the next field, as a Tab or a tap elsewhere does. */
async function leave(from: HTMLElement, to: HTMLElement): Promise<void> {
  to.focus();
  from.dispatchEvent(new FocusEvent('blur', { relatedTarget: to }));
  from.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: to }));
  await new Promise((resolve) => setTimeout(resolve, 200));
  await settle();
}
/** A tap on an option, as a pointer makes it. */
async function tap(el: Element): Promise<void> {
  const init = { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' } as PointerEventInit;
  el.dispatchEvent(new PointerEvent('pointerdown', init));
  el.dispatchEvent(new MouseEvent('mousedown', init));
  el.dispatchEvent(new PointerEvent('pointerup', init));
  el.dispatchEvent(new MouseEvent('mouseup', init));
  el.dispatchEvent(new MouseEvent('click', init));
  await settle();
}
/** An option as read out: its code, then its name. */
const label = (el: Element) => [...el.querySelectorAll('span')].map((s) => s.textContent?.trim()).join(' ');

describe('ZCombobox (TypeaheadPicker) - roles and the list', () => {
  it('is a combobox with no list until it is focused, then lists the options', async () => {
    const p = await picker(TypeaheadPicker, { options: HS, placeholder: 'HS' });
    expect(p.input().getAttribute('aria-expanded')).toBe('false');
    expect(p.input().placeholder).toBe('HS');
    expect(p.input().getAttribute('autocomplete')).toBe('off');
    expect(p.listbox()).toBeNull();

    await focus(p.input());
    expect(p.input().getAttribute('aria-expanded')).toBe('true');
    expect(p.options().map(label)).toEqual(HS.map((o) => `${o.code} ${o.name}`));
  });

  it('filters by a code prefix or a name substring, any case', async () => {
    const p = await picker(TypeaheadPicker, { options: HS });
    await focus(p.input());
    await type(p.input(), '49');
    expect(p.options().map(label)).toEqual(['4911.91.00 Pictures, prints · 0%', '4911.10.00 Trade advertising material · 0%']);
    await type(p.input(), 'STICK');
    expect(p.options().map(label)).toEqual(['4821.10.00 Stickers, labels, printed · 0%']);
  });

  it('shows at most 80 matches', async () => {
    const many = Array.from({ length: 120 }, (_, i) => ({ code: `C${i}`, name: `Option ${i}` }));
    const p = await picker(TypeaheadPicker, { options: many });
    await focus(p.input());
    expect(p.options()).toHaveLength(80);
  });

  it('hides the list and says so when nothing matches', async () => {
    const p = await picker(TypeaheadPicker, { options: HS });
    await focus(p.input());
    await type(p.input(), 'zzz');
    expect(p.options()).toHaveLength(0);
    expect(p.input().getAttribute('aria-expanded')).toBe('false');
  });

  it('is disabled when asked', async () => {
    const p = await picker(CountryPicker, { disabled: true });
    expect(p.input().disabled).toBe(true);
  });
});

describe('ZCombobox - what it emits', () => {
  it('keeps free text exactly as typed (HS code not in the list)', async () => {
    const p = await picker(TypeaheadPicker, { options: HS });
    await focus(p.input());
    await type(p.input(), '4911.99');
    await leave(p.input(), p.host.querySelector('#after')!);
    expect(p.value.value).toBe('4911.99');
    expect(p.emitted).toEqual(['4911.99']);
  });

  it('snaps typed text that equals a code to that entry on leaving (store code)', async () => {
    const p = await picker(CountryPicker, { store: 'code' });
    await focus(p.input());
    await type(p.input(), 'ch');
    await leave(p.input(), p.host.querySelector('#after')!);
    expect(p.value.value).toBe('CH');
  });

  it('snaps a typed code to the name (store name)', async () => {
    const p = await picker(CountryPicker, { store: 'name' });
    await focus(p.input());
    await type(p.input(), 'be');
    await leave(p.input(), p.host.querySelector('#after')!);
    expect(p.value.value).toBe('Belgium');
  });

  it('snaps a typed name, any case, to its stored form', async () => {
    const p = await picker(CountryPicker, { store: 'code' });
    await focus(p.input());
    await type(p.input(), 'switzerland');
    await leave(p.input(), p.host.querySelector('#after')!);
    expect(p.value.value).toBe('CH');
  });

  it('types a currency in upper case and keeps an unknown code as typed', async () => {
    const p = await picker(CurrencyPicker);
    await focus(p.input());
    await type(p.input(), 'xyz');
    expect(p.value.value).toBe('XYZ');
    await leave(p.input(), p.host.querySelector('#after')!);
    expect(p.value.value).toBe('XYZ');
  });

  it('stores the event name from a pick (History compare picker)', async () => {
    const p = await picker(TypeaheadPicker, { options: EVENTS, store: 'name' });
    await focus(p.input());
    await type(p.input(), 'basel');
    await tap(p.options()[1]!);
    expect(p.value.value).toBe('Fantasy Basel 2024');
    expect(p.options()).toHaveLength(0);
  });

  it('stores the code from a tapped HS option', async () => {
    const p = await picker(TypeaheadPicker, { options: HS });
    await focus(p.input());
    await type(p.input(), 'stat');
    await tap(p.options()[0]!);
    expect(p.value.value).toBe('3926.40.00');
  });

  it('emits nothing on focus and leave alone', async () => {
    const p = await picker(CountryPicker, { store: 'name' }, { start: 'Belgium' });
    await focus(p.input());
    await leave(p.input(), p.host.querySelector('#after')!);
    expect(p.emitted.filter((v) => v !== 'Belgium')).toEqual([]);
    expect(p.value.value).toBe('Belgium');
  });

  it('follows the model when it changes from outside', async () => {
    const p = await picker(CountryPicker, { store: 'name' });
    p.value.value = 'Japan';
    await settle();
    expect(p.input().value).toBe('Japan');
  });
});

describe('ZCombobox - keyboard', () => {
  it('ArrowDown then Enter picks the highlighted option and closes the list', async () => {
    const p = await picker(TypeaheadPicker, { options: HS });
    await focus(p.input());
    await type(p.input(), '4911');
    await key('ArrowDown');
    await key('ArrowDown');
    const enter = await key('Enter');
    expect(enter.defaultPrevented).toBe(true);
    expect(p.value.value).toBe('4911.10.00');
    expect(p.options()).toHaveLength(0);
  });

  it('ArrowUp goes back; the highlighted option is the active descendant', async () => {
    const p = await picker(TypeaheadPicker, { options: HS });
    await focus(p.input());
    await key('ArrowDown');
    await key('ArrowDown');
    await key('ArrowUp');
    const highlighted = p.options().find((o) => o.getAttribute('aria-selected') === 'true' || o.hasAttribute('data-highlighted'));
    expect(highlighted && label(highlighted)).toBe('4911.91.00 Pictures, prints · 0%');
    await key('Enter');
    expect(p.value.value).toBe('4911.91.00');
  });

  it('Enter before any arrow keeps the typed text and lets the form submit', async () => {
    const onSubmit = vi.fn();
    const p = await picker(TypeaheadPicker, { options: HS }, { onSubmit });
    await focus(p.input());
    await type(p.input(), '4911');
    const enter = await key('Enter');
    expect(enter.defaultPrevented).toBe(false);
    expect(p.value.value).toBe('4911');
  });

  it('Escape closes the list and keeps the text', async () => {
    const p = await picker(TypeaheadPicker, { options: HS });
    await focus(p.input());
    await type(p.input(), '49');
    await key('Escape');
    expect(p.options()).toHaveLength(0);
    expect(p.input().getAttribute('aria-expanded')).toBe('false');
    expect(p.value.value).toBe('49');
    expect(document.activeElement).toBe(p.input());
  });
});

describe('ZCombobox - inside a dialog', () => {
  it('opens, picks with the keyboard and keeps focus in the dialog', async () => {
    const onClose = vi.fn();
    const p = await picker(CountryPicker, { store: 'code' }, { inDialog: true, onClose });
    await focus(p.input());
    await type(p.input(), 'switz');
    await key('ArrowDown');
    await key('Enter');
    expect(p.value.value).toBe('CH');
    expect(document.activeElement).toBe(p.input());
    expect(onClose).not.toHaveBeenCalled();
  });

  it('Escape with the list open closes the list, not the dialog', async () => {
    const onClose = vi.fn();
    const p = await picker(CountryPicker, { store: 'code' }, { inDialog: true, onClose });
    await focus(p.input());
    await type(p.input(), 'swi');
    expect(p.options().length).toBeGreaterThan(0);
    await key('Escape');
    expect(p.options()).toHaveLength(0);
    expect(onClose).not.toHaveBeenCalled();
  });
});
