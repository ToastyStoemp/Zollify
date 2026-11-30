import { describe, expect, it } from 'vitest';
import { apiLevelFromUserAgent, compareBuildVersions, contentCarriedBy, planUpdates, SNOOZE_MAX_MS, updateNoticeStep, type ApkOffer } from '../update-plan';

/**
 * App first: a new APK carries the content it was built with, so with both
 * on offer only the APK is fetched - unless it cannot be used here, or the
 * content is newer than what it carries.
 */

const apk = (versionName: string, webVersion?: string): ApkOffer => ({ kind: 'available', versionName, webVersion });
const content = (latestVersion: string, available = true) => ({ latestVersion, available });

describe('versions', () => {
  it('orders build stamps by MAJOR.MINOR.PATCH and ignores the commit', () => {
    expect(compareBuildVersions('6.1.0-abc1234', '6.0.12-def5678')).toBeGreaterThan(0);
    expect(compareBuildVersions('6.1.3-abc1234', '6.1.10-def5678')).toBeLessThan(0);
    expect(compareBuildVersions('6.1.3-abc1234', '6.1.3-def5678')).toBe(0);
    expect(compareBuildVersions('7.0.0', '6.9.99-x')).toBeGreaterThan(0);
  });

  it('cannot compare a version from before the scheme', () => {
    expect(compareBuildVersions('8be6ea7-dirty', '6.1.0-abc1234')).toBeNull();
    expect(compareBuildVersions('6.1.0-abc1234', '')).toBeNull();
  });

  it('takes the content an APK carries from webVersion, else from its versionName', () => {
    expect(contentCarriedBy({ versionName: '6.1.0-abc1234', webVersion: '6.1.0-abc1234' })).toBe('6.1.0-abc1234');
    expect(contentCarriedBy({ versionName: '6.1.0-abc1234-dirty' })).toBe('6.1.0-abc1234');
  });

  it('reads the Android API level from a user agent', () => {
    expect(apiLevelFromUserAgent('Mozilla/5.0 (Linux; Android 7.1.2; SM-T580)')).toBe(25);
    expect(apiLevelFromUserAgent('Mozilla/5.0 (Linux; Android 7.0; X)')).toBe(24);
    expect(apiLevelFromUserAgent('Mozilla/5.0 (Linux; Android 9; Carbon)')).toBe(28);
    expect(apiLevelFromUserAgent('Mozilla/5.0 (Linux; Android 14; Pixel)')).toBe(34);
    expect(apiLevelFromUserAgent('Mozilla/5.0 (X11; Linux x86_64)')).toBeNull();
  });
});

describe('planUpdates', () => {
  it('both on offer, same build: the APK only', () => {
    const plan = planUpdates(apk('6.1.0-abc1234', '6.1.0-abc1234'), content('6.1.0-abc1234'));
    expect(plan).toMatchObject({ downloadApk: true, content: 'covered' });
  });

  it('content older than what the APK carries: the APK only', () => {
    expect(planUpdates(apk('6.1.0-abc1234'), content('6.0.14-fff0000'))).toMatchObject({ downloadApk: true, content: 'covered' });
  });

  it('content newer than what the APK carries: both', () => {
    expect(planUpdates(apk('6.1.0-abc1234', '6.1.0-abc1234'), content('6.1.4-0f0f0f0'))).toMatchObject({ downloadApk: true, content: 'queue' });
  });

  it('no APK update: the content update as before', () => {
    expect(planUpdates({ kind: 'none' }, content('6.1.4-0f0f0f0'))).toMatchObject({ downloadApk: false, content: 'queue' });
    expect(planUpdates({ kind: 'none' }, content('6.1.4-0f0f0f0', false))).toMatchObject({ downloadApk: false, content: 'none' });
    expect(planUpdates({ kind: 'none' }, null)).toMatchObject({ downloadApk: false, content: 'none' });
  });

  it('an APK that cannot be used here (refused, failed, carbon, Android too old): the content update', () => {
    const plan = planUpdates({ kind: 'blocked', versionName: '6.1.0-abc1234', reason: 'no checksum' }, content('6.1.0-abc1234'));
    expect(plan).toMatchObject({ downloadApk: false, content: 'queue' });
    expect(plan.why).toMatch(/no checksum/);
  });

  it('versions that cannot be compared: both, so a fix is not held back by an untapped install', () => {
    expect(planUpdates(apk('8be6ea7'), content('6.1.0-abc1234'))).toMatchObject({ downloadApk: true, content: 'queue' });
  });

  it('a bundle already queued that the APK covers is superseded; a newer one is not', () => {
    expect(planUpdates(apk('6.1.0-abc1234'), content('6.1.0-abc1234'), '6.1.0-abc1234').queuedSuperseded).toBe(true);
    expect(planUpdates(apk('6.1.0-abc1234'), content('6.0.9-abc0000'), '6.0.9-abc0000').queuedSuperseded).toBe(true);
    expect(planUpdates(apk('6.1.0-abc1234'), content('6.1.2-abc0000'), '6.1.2-abc0000').queuedSuperseded).toBe(false);
    expect(planUpdates({ kind: 'none' }, content('6.1.2-abc0000'), '6.1.2-abc0000').queuedSuperseded).toBe(false);
  });
});

describe('the update notice and the till', () => {
  const t0 = 1_000_000;
  it('hides while a cart is open or a sale just happened, not for mere taps', () => {
    expect(updateNoticeStep(false, null, t0).show).toBe(true);
    expect(updateNoticeStep('cart', null, t0).show).toBe(false);
    expect(updateNoticeStep('sale', null, t0).show).toBe(false);
    expect(updateNoticeStep('input', null, t0).show).toBe(true);
  });

  it('"Later" lasts until a sale has come and gone', () => {
    let snooze = updateNoticeStep(false, { at: t0, sawBusy: false }, t0);
    expect(snooze.show).toBe(false);
    snooze = updateNoticeStep('cart', snooze.snooze, t0 + 60_000);
    expect(snooze.show).toBe(false);
    snooze = updateNoticeStep(false, snooze.snooze, t0 + 120_000);
    expect(snooze).toEqual({ show: true, snooze: null });
  });

  it('"Later" lasts at most half an hour on a quiet day', () => {
    expect(updateNoticeStep(false, { at: t0, sawBusy: false }, t0 + SNOOZE_MAX_MS - 1).show).toBe(false);
    expect(updateNoticeStep(false, { at: t0, sawBusy: false }, t0 + SNOOZE_MAX_MS).show).toBe(true);
  });
});
