import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import type { Sdk } from '@zollify/sdk';
import { setSdk } from '../runtime';
import { useBarcodeScanner } from '../composables/useBarcodeScanner';
import { withSetup } from './helpers/render';

/**
 * The camera scanner opens the camera, which takes a moment (the permission
 * prompt, the camera starting). Closing, reopening, switching camera or
 * leaving the till in that moment must leave exactly one camera on - or none -
 * and one detector loop. getUserMedia is a promise the test answers.
 */

interface FakeStream {
  id: number;
  stopped: boolean;
  getTracks: () => { stop: () => void }[];
  getVideoTracks: () => { label: string; stop: () => void; getSettings: () => Record<string, unknown> }[];
}
let streams: FakeStream[] = [];
let pending: { resolve: (s: FakeStream) => void; reject: (e: unknown) => void; deviceId?: string }[] = [];
// Before the scanner's file loads: an older version checked for it there.
vi.hoisted(() => {
  (globalThis as { window?: unknown }).window = { BarcodeDetector: class { detect = async () => []; } };
});

function makeStream(deviceId: string): FakeStream {
  const s: FakeStream = {
    id: streams.length + 1,
    stopped: false,
    getTracks: () => [{ stop: () => void (s.stopped = true) }],
    getVideoTracks: () => [{ label: deviceId, stop: () => void (s.stopped = true), getSettings: () => ({ deviceId, width: 1920, height: 1080 }) }],
  };
  streams.push(s);
  return s;
}
/** Answers the oldest camera request still waiting. */
async function grant(): Promise<void> {
  const p = pending.shift()!;
  p.resolve(makeStream(p.deviceId ?? 'back'));
  await vi.advanceTimersByTimeAsync(0);
}
const live = (): FakeStream[] => streams.filter((s) => !s.stopped);

const video = { srcObject: null as unknown, readyState: 4, play: async () => undefined };
const configSet = vi.fn(async () => undefined);

function scanner() {
  const search = ref('');
  const submitSearch = vi.fn();
  const mounted = withSetup(() => useBarcodeScanner({ search, submitSearch, toast: () => undefined }));
  mounted.result.setScannerVideo(video as unknown as HTMLVideoElement);
  return { ...mounted.result, unmount: mounted.unmount, search, submitSearch };
}

beforeEach(() => {
  vi.useFakeTimers();
  streams = [];
  pending = [];
  setSdk({ config: { set: configSet } } as unknown as Sdk);
  vi.stubGlobal('navigator', {
    mediaDevices: {
      getUserMedia: (c: { video: { deviceId?: { exact: string } } }) => new Promise((resolve, reject) => pending.push({ resolve, reject, deviceId: c.video.deviceId?.exact })),
      enumerateDevices: async () => [
        { kind: 'videoinput', deviceId: 'back' },
        { kind: 'videoinput', deviceId: 'wide' },
      ],
    },
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Detector loops still ticking: an interval that was set and not cleared. */
const loopsRunning = (): number => vi.getTimerCount();

describe('camera scanner', () => {
  it('opens one camera and one detector loop', async () => {
    const t = scanner();
    void t.openScanner();
    await vi.advanceTimersByTimeAsync(0);
    await grant();
    expect(live()).toHaveLength(1);
    expect(loopsRunning()).toBe(1);
    t.closeScanner();
    expect(live()).toHaveLength(0);
    expect(loopsRunning()).toBe(0);
  });

  it('closed while the camera is still opening: the camera is stopped as soon as it arrives, and no loop starts', async () => {
    const t = scanner();
    void t.openScanner();
    await vi.advanceTimersByTimeAsync(0);
    t.closeScanner();
    await grant();
    expect(streams).toHaveLength(1);
    expect(live()).toHaveLength(0);
    expect(loopsRunning()).toBe(0);
  });

  it('closed and opened again quickly: exactly one camera and one loop', async () => {
    const t = scanner();
    void t.openScanner();
    await vi.advanceTimersByTimeAsync(0);
    t.closeScanner();
    void t.openScanner();
    await vi.advanceTimersByTimeAsync(0);
    await grant();
    await grant();
    expect(streams).toHaveLength(2);
    expect(live()).toHaveLength(1);
    expect(loopsRunning()).toBe(1);
    expect(t.scannerOpen.value).toBe(true);
  });

  it('leaving the till while the camera is opening leaves nothing running', async () => {
    const t = scanner();
    void t.openScanner();
    await vi.advanceTimersByTimeAsync(0);
    t.unmount();
    await grant();
    expect(live()).toHaveLength(0);
    expect(loopsRunning()).toBe(0);
  });

  it('leaving the till with the camera on stops it and its loop', async () => {
    const t = scanner();
    void t.openScanner();
    await vi.advanceTimersByTimeAsync(0);
    await grant();
    t.unmount();
    expect(live()).toHaveLength(0);
    expect(loopsRunning()).toBe(0);
  });

  it('switching camera never leaves the previous one on, even tapped twice quickly', async () => {
    const t = scanner();
    void t.openScanner();
    await vi.advanceTimersByTimeAsync(0);
    await grant();
    expect(t.cameraDevices.value).toHaveLength(2);
    void t.cycleCamera();
    void t.cycleCamera();
    await vi.advanceTimersByTimeAsync(0);
    await grant();
    await grant();
    expect(live()).toHaveLength(1);
    expect(loopsRunning()).toBe(1);
    t.closeScanner();
    expect(live()).toHaveLength(0);
  });

  it('switching camera while the first is still opening ends with one camera and one loop', async () => {
    const t = scanner();
    t.cameraDevices.value = [{ kind: 'videoinput', deviceId: 'back' } as MediaDeviceInfo, { kind: 'videoinput', deviceId: 'wide' } as MediaDeviceInfo];
    void t.openScanner();
    await vi.advanceTimersByTimeAsync(0);
    void t.cycleCamera();
    await vi.advanceTimersByTimeAsync(0);
    await grant();
    await grant();
    expect(live()).toHaveLength(1);
    expect(loopsRunning()).toBe(1);
  });

  it('a camera that fails after the scanner was closed says nothing', async () => {
    const t = scanner();
    void t.openScanner();
    await vi.advanceTimersByTimeAsync(0);
    t.closeScanner();
    pending.shift()!.reject(new Error('NotAllowedError'));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.scannerError.value).toBeNull();
  });
});
