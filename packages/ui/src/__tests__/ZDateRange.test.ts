// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h, ref } from 'vue';
import DateRangePicker from '../ZDateRange.vue';
import { mount, settle } from './mount';

/*
 * The range rules, as the events, edition and welcome forms rely on them:
 * first pick the start, then the end; a pick before the start moves the
 * start; a pick once both are set starts again; picking the start again makes
 * a one-day range. Values are ISO days, shown as dd/mm/yyyy, weeks start on
 * Monday, two months side by side.
 */

let cleanups: Array<() => void> = [];
beforeEach(() => {
  // 10 Nov 2026, local time: the view opens on the month of today when nothing is set.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 10, 10, 12, 0, 0) });
});
afterEach(() => {
  for (const cleanup of cleanups.reverse()) cleanup();
  cleanups = [];
  vi.useRealTimers();
});

async function picker(start = '', end = '', props: Record<string, unknown> = {}) {
  const range = ref({ start, end });
  const emitted: string[] = [];
  const mounted = await mount(() =>
    h(DateRangePicker, {
      ...props,
      start: range.value.start,
      end: range.value.end,
      'onUpdate:start': (v: string) => {
        emitted.push(`start=${v}`);
        range.value = { ...range.value, start: v };
      },
      'onUpdate:end': (v: string) => {
        emitted.push(`end=${v}`);
        range.value = { ...range.value, end: v };
      },
    }),
  );
  cleanups.push(mounted.unmount);
  const host = mounted.host;
  const trigger = () => host.querySelector<HTMLButtonElement>('button.trigger')!;
  const months = () => [...host.querySelectorAll('.month p')].map((p) => p.textContent?.trim());
  /** The day button with this number in the n-th month shown. */
  const day = (n: number, month = 0) => [...host.querySelectorAll('.month')[month]!.querySelectorAll<HTMLButtonElement>('button.day')].find((b) => b.textContent?.trim() === String(n))!;
  const open = async () => {
    trigger().click();
    await settle();
  };
  const isOpen = () => host.querySelector('.panel') !== null;
  return { range, emitted, host, trigger, months, day, open, isOpen };
}
const click = async (el: HTMLElement) => {
  el.click();
  await settle();
};

describe('ZDateRange (DateRangePicker) - closed', () => {
  it('shows the placeholder with both labels and no panel', async () => {
    const p = await picker('', '', { startLabel: 'Starts', endLabel: 'Ends' });
    expect(p.trigger().textContent?.replace(/\s+/g, ' ').trim()).toBe('Starts → Ends (dd/mm/yyyy)');
    expect(p.isOpen()).toBe(false);
  });

  it('shows a set range as dd/mm/yyyy', async () => {
    const p = await picker('2026-12-04', '2026-12-06');
    expect(p.trigger().querySelector('.text')!.textContent).toBe('04/12/2026 → 06/12/2026');
    const half = await picker('2026-12-04', '');
    expect(half.trigger().querySelector('.text')!.textContent).toBe('04/12/2026 → …');
  });

  it('clears both from the cross without opening', async () => {
    const p = await picker('2026-12-04', '2026-12-06');
    await click(p.host.querySelector<HTMLElement>('.clear')!);
    expect(p.range.value).toEqual({ start: '', end: '' });
    expect(p.isOpen()).toBe(false);
  });
});

describe('ZDateRange - the calendar', () => {
  it('opens on the month of the start, two months, weeks from Monday', async () => {
    const p = await picker('2026-12-04', '2026-12-06');
    await p.open();
    expect(p.months()).toEqual(['December 2026', 'January 2027']);
    const heads = [...p.host.querySelectorAll('.month')[0]!.querySelectorAll('.wd')].map((w) => w.textContent?.trim());
    expect(heads).toEqual(['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su']);
    // 1 Dec 2026 is a Tuesday: one blank before it in a Monday-first week.
    const first = p.host.querySelector('.month .grid')!;
    const cells = [...first.querySelectorAll('.cell')];
    expect(cells[0]!.querySelector('button')).toBeNull();
    expect(cells[1]!.querySelector('button')!.textContent?.trim()).toBe('1');
  });

  it('opens on the month of today when nothing is set, and marks today', async () => {
    const p = await picker();
    await p.open();
    expect(p.months()).toEqual(['November 2026', 'December 2026']);
    expect(p.day(10).classList.contains('today')).toBe(true);
  });

  it('pages one month at a time', async () => {
    const p = await picker('2026-12-04', '');
    await p.open();
    await click(p.host.querySelector<HTMLElement>('[aria-label="Next month"]')!);
    expect(p.months()).toEqual(['January 2027', 'February 2027']);
    await click(p.host.querySelector<HTMLElement>('[aria-label="Previous month"]')!);
    await click(p.host.querySelector<HTMLElement>('[aria-label="Previous month"]')!);
    expect(p.months()).toEqual(['November 2026', 'December 2026']);
  });

  it('marks the ends and the days between', async () => {
    const p = await picker('2026-12-04', '2026-12-07');
    await p.open();
    expect(p.day(4).classList.contains('edge')).toBe(true);
    expect(p.day(7).classList.contains('edge')).toBe(true);
    expect(p.day(5).classList.contains('mid')).toBe(true);
    expect(p.day(8).classList.contains('mid')).toBe(false);
  });
});

describe('ZDateRange - the range rules', () => {
  it('first pick sets the start and clears the end; the second sets the end and closes', async () => {
    const p = await picker();
    await p.open();
    await click(p.day(12));
    expect(p.range.value).toEqual({ start: '2026-11-12', end: '' });
    expect(p.isOpen()).toBe(true);
    await click(p.day(3, 1));
    expect(p.range.value).toEqual({ start: '2026-11-12', end: '2026-12-03' });
    expect(p.isOpen()).toBe(false);
    expect(p.emitted).toEqual(['start=2026-11-12', 'end=', 'end=2026-12-03']);
  });

  it('a pick before the start moves the start and keeps waiting for the end', async () => {
    const p = await picker('2026-11-20', '');
    await p.open();
    await click(p.day(15));
    expect(p.range.value).toEqual({ start: '2026-11-15', end: '' });
    expect(p.isOpen()).toBe(true);
  });

  it('picking the start again makes a one-day range', async () => {
    const p = await picker('2026-11-20', '');
    await p.open();
    await click(p.day(20));
    expect(p.range.value).toEqual({ start: '2026-11-20', end: '2026-11-20' });
  });

  it('a pick with both set starts a new range', async () => {
    const p = await picker('2026-11-20', '2026-11-22');
    await p.open();
    await click(p.day(25));
    expect(p.range.value).toEqual({ start: '2026-11-25', end: '' });
  });

  it('Clear and Done in the panel', async () => {
    const p = await picker('2026-11-20', '2026-11-22');
    await p.open();
    const button = (text: string) => [...p.host.querySelectorAll<HTMLElement>('.foot button')].find((b) => b.textContent?.trim() === text)!;
    await click(button('Clear'));
    expect(p.range.value).toEqual({ start: '', end: '' });
    expect(p.isOpen()).toBe(true);
    await click(button('Done'));
    expect(p.isOpen()).toBe(false);
  });
});

describe('ZDateRange - keyboard', () => {
  async function key(name: string): Promise<void> {
    const target = document.activeElement as HTMLElement;
    target.dispatchEvent(new KeyboardEvent('keydown', { key: name, code: name === ' ' ? 'Space' : name, bubbles: true, cancelable: true }));
    await settle();
  }

  it('the days are one tab stop, on the start; arrows move by day and week, Enter picks', async () => {
    const p = await picker('2026-11-20', '');
    await p.open();
    const stops = [...p.host.querySelectorAll<HTMLElement>('button.day')].filter((b) => b.tabIndex === 0);
    expect(stops.map((b) => b.textContent?.trim())).toEqual(['20']);
    stops[0]!.focus();
    await key('ArrowRight');
    expect(document.activeElement?.textContent?.trim()).toBe('21');
    await key('ArrowDown');
    expect(document.activeElement?.textContent?.trim()).toBe('28');
    await key('Enter');
    expect(p.range.value).toEqual({ start: '2026-11-20', end: '2026-11-28' });
  });

  it('names each day in full for a screen reader', async () => {
    const p = await picker('2026-11-20', '');
    await p.open();
    expect(p.day(20).getAttribute('aria-label')).toMatch(/20.*November.*2026|November 20.*2026/);
  });
});
