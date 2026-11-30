// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { h, ref } from 'vue';
import { ZSheet } from '../sheet';
import { mount, press, settle } from './mount';

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.reverse()) cleanup();
  cleanups = [];
  vi.unstubAllGlobals();
});

/** A burger button and, inside a ZSheet, a nav with two links; the burger toggles `open`. */
async function drawer(media = '') {
  const open = ref(false);
  const onClose = vi.fn(() => (open.value = false));
  const mounted = await mount(() =>
    h('div', [
      h('button', { id: 'burger', onClick: () => (open.value = !open.value) }, 'Menu'),
      h(ZSheet, { open: open.value, media, onClose }, () => h('nav', { id: 'nav', 'aria-label': 'Main' }, [h('a', { href: '#a', id: 'first' }, 'Home'), h('a', { href: '#b', id: 'last' }, 'Settings')])),
      h('main', { id: 'page' }, [h('button', { id: 'behind' }, 'Behind')]),
    ]),
  );
  cleanups.push(mounted.unmount);
  const $ = (sel: string) => mounted.host.querySelector<HTMLElement>(sel)!;
  const toggle = async () => {
    $('#burger').focus();
    $('#burger').click();
    await settle();
  };
  return { open, onClose, $, toggle };
}

describe('ZSheet', () => {
  it('leaves the element alone while closed: no dialog role, nothing hidden', async () => {
    const { $ } = await drawer();
    expect($('#nav').getAttribute('role')).toBeNull();
    expect($('#page').getAttribute('aria-hidden')).toBeNull();
  });

  it('open, it is a modal dialog named by its own label, with focus inside', async () => {
    const { $, toggle } = await drawer();
    await toggle();
    const nav = $('#nav');
    expect(nav.getAttribute('role')).toBe('dialog');
    expect(nav.getAttribute('aria-label')).toBe('Main');
    expect(nav.getAttribute('aria-labelledby')).toBeNull();
    expect(nav.contains(document.activeElement)).toBe(true);
    expect($('#page').getAttribute('aria-hidden')).toBe('true');
  });

  it('keeps Tab inside: from the last link back to the first', async () => {
    const { $, toggle } = await drawer();
    await toggle();
    $('#last').focus();
    const tab = press('Tab');
    expect(tab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe($('#first'));
  });

  it('Escape asks to close and hands focus back to the burger', async () => {
    const { $, toggle, onClose } = await drawer();
    await toggle();
    press('Escape');
    await settle();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect($('#nav').getAttribute('role')).toBeNull();
    expect(document.activeElement).toBe($('#burger'));
  });

  it('closed by its owner (a link followed), focus is not pulled back', async () => {
    const { $, toggle, open } = await drawer();
    await toggle();
    $('#last').focus();
    open.value = false;
    await settle();
    expect(document.activeElement).not.toBe($('#burger'));
  });

  it('is only a dialog while its media query matches', async () => {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: false, media: q, addListener: () => {}, removeListener: () => {} }));
    const { $, toggle } = await drawer('(max-width: 900px)');
    await toggle();
    expect($('#nav').getAttribute('role')).toBeNull();
  });
});
