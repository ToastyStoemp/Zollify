// @vitest-environment happy-dom
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * Settings → Move to a sync account says truthfully how the shop travels:
 * encrypted to an https server, and plainly unencrypted to a local http one
 * the person accepted. Cancelling has one way only, and it clears the server.
 */

Object.defineProperty(globalThis, 'Capacitor', {
  configurable: true,
  get: () => ({ isNativePlatform: () => true, isPluginAvailable: () => false, Plugins: {} }),
  set: () => undefined,
});

const user = { id: 'u1', accountId: 'a1', accountName: 'Fox prints', email: 'fox@example.test', role: 'owner' };
const moveState = (url: string) =>
  JSON.stringify({ server: { url, api: `${url}/api` }, user, localAccountId: 'local-1', importId: 'imp-1', backup: { at: 1, how: 'saved' }, snapshotAt: 2, snapshotFigures: null, outboxMark: null, committed: null, startedAt: 1 });

async function show(): Promise<HTMLElement> {
  vi.resetModules();
  vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('offline'))));
  const { createApp } = await import('vue');
  const { default: MoveToServer } = await import('../views/MoveToServer.vue');
  const el = document.createElement('div');
  document.body.appendChild(el);
  createApp(MoveToServer).mount(el);
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 20));
  return el;
}

afterEach(() => {
  document.body.innerHTML = '';
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe('"Your data on the way"', () => {
  it('to an https server: encrypted on the way', async () => {
    localStorage.setItem('zollify.local.move', moveState('https://zollify.example.test'));
    const el = await show();
    expect(el.textContent).toContain('encrypted on the way (https)');
    expect(el.textContent).not.toMatch(/unencrypted/);
  });

  it('to a local http server the person accepted: says it travels unencrypted, and never "encrypted" alone', async () => {
    localStorage.setItem('zollify.local.move', moveState('http://192.168.1.20:8080'));
    const el = await show();
    const notes = el.querySelector('.notes')!.textContent!;
    expect(notes).toMatch(/plain http, which you accepted: the shop travels\s+unencrypted/);
    expect(notes).not.toContain('encrypted on the way');
  });

  it('offers one way to cancel, and it clears the server', async () => {
    localStorage.setItem('zollify.local.move', moveState('https://zollify.example.test'));
    const el = await show();
    expect(el.textContent).toContain('Cancel the move');
    expect(el.textContent).not.toContain('Cancel on this phone only');
    expect(el.textContent).toContain('Takes what was sent off the server again');
  });

  it('a clean-up still owed comes first: the server, and the way to give up on it', async () => {
    localStorage.setItem(
      'zollify.local.move.cleanup',
      JSON.stringify({ server: { url: 'https://shop.example.test', api: 'https://shop.example.test/api' }, user, importId: 'imp-1', heldCopy: true, since: 1, attempts: 1, lastTriedAt: 1, nextAt: 30_001, problem: null }),
    );
    const el = await show();
    expect(el.textContent).toContain('Clearing the server');
    expect(el.textContent).toContain('https://shop.example.test');
    expect(el.textContent).toContain('erasing a customer\'s name on this phone waits');
    expect(el.textContent).toContain('Stop trying - the server is gone');
    // No new move starts meanwhile.
    expect(el.textContent).not.toContain('1. The account to move into');
  });
});
