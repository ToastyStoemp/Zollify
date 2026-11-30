// @vitest-environment happy-dom
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * "Use on this phone only" is the Android app's alone. The login screen
 * offers it there and not in a browser; a browser that holds such a shop
 * anyway (a dev build) says so in plain words and shows the normal sign-in,
 * and does not run the shop or touch its data.
 */

let inApp = false;
Object.defineProperty(globalThis, 'Capacitor', {
  configurable: true,
  get: () => (inApp ? { isNativePlatform: () => true, isPluginAvailable: () => false, Plugins: {} } : undefined),
  set: () => undefined,
});

const LOCAL_RECORD = JSON.stringify({
  mode: 'local',
  createdAt: 1,
  snapshot: { accountId: 'local-1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed', accountName: 'Dev shop', userId: 'local-owner', email: '', role: 'owner', allowedEventIds: null, profile: {}, lead: true },
});

async function showLogin(): Promise<HTMLElement> {
  vi.resetModules();
  // Nothing to reach: the login screen asks its server about sign-in providers, and is told nothing.
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } })));
  const { createApp } = await import('vue');
  const { createRouter, createMemoryHistory } = await import('vue-router');
  const { default: LoginView } = await import('../views/LoginView.vue');
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/login', name: 'login', component: LoginView },
      { path: '/local-setup', name: 'local-setup', component: { template: '<div />' } },
      { path: '/reset-password', name: 'reset-password', component: { template: '<div />' } },
    ],
  });
  await router.push('/login');
  await router.isReady();
  const el = document.createElement('div');
  document.body.appendChild(el);
  createApp({ template: '<router-view />' }).use(router).mount(el);
  await new Promise((r) => setTimeout(r, 30));
  return el;
}

afterEach(() => {
  document.body.innerHTML = '';
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe('the login screen and "Use on this phone only"', () => {
  it('offers it in the Android app', async () => {
    inApp = true;
    const el = await showLogin();
    expect(el.textContent).toContain('Use on this phone only');
    expect(el.textContent).not.toContain('This browser holds a shop');
  });

  it('does not offer it in a browser', async () => {
    inApp = false;
    const el = await showLogin();
    expect(el.textContent).toContain('Sign in');
    expect(el.textContent).not.toContain('Use on this phone only');
  });

  it('in a browser holding a phone-only shop: says so plainly, shows the normal sign-in, and leaves the shop as it is', async () => {
    inApp = false;
    localStorage.setItem('zollify.local-account', LOCAL_RECORD);
    const el = await showLogin();
    expect(el.textContent).toContain('This browser holds a shop that was set up with "Use on this phone only"');
    expect(el.querySelector('input[type="email"], input[autocomplete="username"], input[autocomplete="email"]')).not.toBeNull();
    const platform = await import('@zollify/platform');
    expect(platform.isLocalMode()).toBe(false);
    expect(platform.getAccount()).toBeNull();
    expect(localStorage.getItem('zollify.local-account')).toBe(LOCAL_RECORD);
  });
});
