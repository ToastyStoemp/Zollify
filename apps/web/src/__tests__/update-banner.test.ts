// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { computed, reactive, ref } from 'vue';

/**
 * The update banner: says what it is, that the app restarts and that sales
 * are kept; its buttons are real buttons wired to the install, the reload
 * and "Later"; it is a status for screen readers; and with no offer, or
 * while the till is busy, it is not there at all.
 */

const state = vi.hoisted(() => ({ offer: null as unknown, installing: '' }));
const installAppUpdate = vi.fn();
const reloadAppContent = vi.fn();
const snoozeUpdateNotice = vi.fn();

vi.mock('@zollify/platform', () => {
  const offer = ref<unknown>(null);
  const appUpdate = reactive({ installing: '', installNote: '' });
  Object.defineProperty(state, 'offer', { get: () => offer.value, set: (v) => (offer.value = v) });
  Object.defineProperty(state, 'installing', { get: () => appUpdate.installing, set: (v) => (appUpdate.installing = v) });
  return {
    appUpdate,
    updateBanner: computed(() => offer.value),
    installAppUpdate: (...a: unknown[]) => installAppUpdate(...a),
    reloadAppContent: (...a: unknown[]) => reloadAppContent(...a),
    snoozeUpdateNotice: (...a: unknown[]) => snoozeUpdateNotice(...a),
  };
});

// Loaded once up front, so the mock's state is wired before a test sets it.
await import('@zollify/platform');

async function mount(): Promise<HTMLElement> {
  const { createApp, nextTick } = await import('vue');
  const { default: UpdateBanner } = await import('../components/UpdateBanner.vue');
  const el = document.createElement('div');
  document.body.appendChild(el);
  createApp(UpdateBanner).mount(el);
  await nextTick();
  return el;
}

afterEach(() => {
  document.body.innerHTML = '';
  state.offer = null;
  state.installing = '';
  vi.clearAllMocks();
});

describe('the update banner', () => {
  it('offers the app install in plain words, as a status, and installs on tap', async () => {
    state.offer = { kind: 'install', version: '6.1.0-abc1234' };
    const el = await mount();
    const banner = el.querySelector('.update-banner')!;
    expect(banner.getAttribute('role')).toBe('status');
    expect(banner.textContent).toContain('App update 6.1.0-abc1234 is ready');
    expect(banner.textContent).toContain('restarts');
    expect(banner.textContent).toContain('about a minute');
    expect(banner.textContent).toContain('Sales and unsent changes are kept');
    const buttons = [...banner.querySelectorAll('button')];
    expect(buttons.map((b) => b.textContent?.trim())).toEqual(['Install update', 'Later']);
    buttons[0]!.click();
    expect(installAppUpdate).toHaveBeenCalledOnce();
    buttons[1]!.click();
    expect(snoozeUpdateNotice).toHaveBeenCalledOnce();
  });

  it('says it is sending sales first while the install waits for a sync', async () => {
    state.offer = { kind: 'install', version: '6.1.0-abc1234' };
    state.installing = 'syncing';
    const el = await mount();
    const install = el.querySelector('button.primary') as HTMLButtonElement;
    expect(install.textContent).toContain('Sending sales first');
    expect(install.disabled).toBe(true);
  });

  it('offers a content reload', async () => {
    state.offer = { kind: 'reload', version: '6.1.2-def5678' };
    const el = await mount();
    (el.querySelector('button.primary') as HTMLButtonElement).click();
    expect(reloadAppContent).toHaveBeenCalledOnce();
    expect(el.textContent).toContain('New version 6.1.2-def5678 is ready');
  });

  it('is not there without an offer (none, or the till is busy)', async () => {
    const el = await mount();
    expect(el.querySelector('.update-banner')).toBeNull();
  });
});
