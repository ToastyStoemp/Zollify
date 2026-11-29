import { nextTick, onScopeDispose, ref, type Ref } from 'vue';
import { sdk } from '../runtime';
import type { Toast } from './useToast';

// ── Barcode scanner (camera) ─────────────────────────────────────────────────
// Native BarcodeDetector rather than a bundled decoder library: our own
// labels are Code128 (see @zollify/label-printer), which it covers, and it
// needs no dependency - Chrome/Edge desktop and Android support it, same
// browsers this app already requires elsewhere (Web Bluetooth). Not in the
// standard DOM types yet, hence the local shape below instead of `any`.
interface DetectedBarcode {
  rawValue: string;
}
interface BarcodeDetectorLike {
  detect(source: CanvasImageSource): Promise<DetectedBarcode[]>;
}
interface BarcodeDetectorCtor {
  new (options?: { formats?: string[] }): BarcodeDetectorLike;
}
/** focusMode/zoom aren't in the standard MediaTrackConstraints type yet either, same reasoning as BarcodeDetectorLike above. */
interface ScannerVideoConstraints extends MediaTrackConstraints {
  advanced?: (MediaTrackConstraintSet & { focusMode?: string; zoom?: number | { ideal: number } })[];
}
/** Checked when the scanner is opened rather than when this file loads. */
const scannerSupported = (): boolean => typeof window !== 'undefined' && 'BarcodeDetector' in window;
/** ideal, not exact: zoom/focusMode are non-standard and a bare value would be an EXACT constraint - if the device's range doesn't include it exactly, the whole `advanced` set gets skipped rather than getting as close as it can. */
const BASE_CAMERA_CONSTRAINTS: ScannerVideoConstraints = {
  // 1920x1080 ideal, not a smaller size: some phones asked for a resolution
  // well under their native sensor mode hand back a CENTER-CROPPED region
  // instead of a full-frame downscale - a real Android camera-HAL quirk
  // that also looks exactly like "zoomed in".
  width: { ideal: 1920 },
  height: { ideal: 1080 },
  advanced: [{ focusMode: 'continuous' }, { zoom: { ideal: 1 } }],
};
const BACK_CAMERA: ScannerVideoConstraints = { ...BASE_CAMERA_CONSTRAINTS, facingMode: { ideal: 'environment' } };

const stopStream = (stream: MediaStream | null): void => stream?.getTracks().forEach((t) => t.stop());

/** Asks for the camera: the saved one if there is one, else the back camera. */
async function requestStream(deviceId?: string): Promise<MediaStream> {
  if (!deviceId) return navigator.mediaDevices.getUserMedia({ video: BACK_CAMERA });
  try {
    return await navigator.mediaDevices.getUserMedia({ video: { ...BASE_CAMERA_CONSTRAINTS, deviceId: { exact: deviceId } } });
  } catch {
    // Saved device is gone (unplugged, permissions reset elsewhere) - fall
    // back to the default pick rather than failing outright.
    return navigator.mediaDevices.getUserMedia({ video: BACK_CAMERA });
  }
}

/**
 * What the device actually granted, shown small under the picture. Camera
 * behaviour can't be verified remotely, so this makes "still zoomed in" a
 * fact (the wrong resolution or zoom value) instead of another guess.
 */
function describeTrack(track: MediaStreamTrack | undefined): { deviceId: string | null; info: string | null } {
  const settings = track?.getSettings() as (MediaTrackSettings & { zoom?: number; focusMode?: string }) | undefined;
  if (!settings) return { deviceId: null, info: null };
  const bits = [
    settings.width && settings.height ? `${settings.width}x${settings.height}` : null,
    settings.zoom != null ? `zoom ${settings.zoom}` : null,
    settings.facingMode ? settings.facingMode : null,
    track?.label || null,
  ].filter(Boolean);
  return { deviceId: settings.deviceId ?? null, info: bits.join(' · ') };
}

const failure = (err: unknown, fallback: string): string => (err instanceof Error ? err.message : fallback);

export interface BarcodeScannerDeps {
  /** The search box: a code the camera reads is put there and submitted like a typed one. */
  search: Ref<string>;
  submitSearch: () => void;
  toast: Toast;
}

/** The camera scanner: opens the camera, looks for a Code128 barcode a few times a second, and submits what it reads. */
export function useBarcodeScanner({ search, submitSearch, toast }: BarcodeScannerDeps) {
  const scannerOpen = ref(false);
  const scannerError = ref<string | null>(null);
  const scannerInfo = ref<string | null>(null);
  const scannerVideo = ref<HTMLVideoElement | null>(null);
  let scannerStream: MediaStream | null = null;
  let scannerTimer: ReturnType<typeof setInterval> | undefined;
  /**
   * Bumped by every camera start and by every close. The camera takes a
   * moment to open; a start that finds the number moved on when its stream
   * arrives was overtaken (closed, reopened, switched) and stops that stream
   * at once - so there is only ever one camera on, and none once it is shut.
   */
  let cameraRun = 0;

  // Chrome/Android has a known unfixed bug (crbug 40749120): facingMode
  // "environment" sometimes binds to a phone's telephoto lens instead of the
  // main wide one, which looks exactly like "the camera is zoomed in" and
  // can't be fixed with a zoom constraint (that only zooms *within* whichever
  // lens got picked). No reliable way to detect which lens is which from
  // enumerateDevices() labels across vendors, so instead: let the user cycle
  // through the phone's cameras once and remember which one worked.
  const cameraDeviceId = ref<string | null>(null);
  const cameraDevices = ref<MediaDeviceInfo[]>([]);
  const currentCameraId = ref<string | null>(null);

  /** The <video> the camera plays in; set by the scanner modal while it is open. */
  function setScannerVideo(el: HTMLVideoElement | null): void {
    scannerVideo.value = el;
  }

  async function playInVideo(stream: MediaStream): Promise<void> {
    const video = scannerVideo.value;
    if (!video) throw new Error('Could not open the camera view.');
    video.srcObject = stream;
    await video.play();
  }

  // Device labels are only populated once permission is granted - opening
  // the camera is what grants it, so this has to run after. Only once per
  // session: the device list doesn't change while open.
  async function listCameras(): Promise<void> {
    if (cameraDevices.value.length) return;
    const all = await navigator.mediaDevices.enumerateDevices();
    cameraDevices.value = all.filter((d) => d.kind === 'videoinput');
  }

  /** Opens the camera into the video. False, with nothing left on, when a close or another start overtook it on the way. */
  async function startCamera(deviceId?: string): Promise<boolean> {
    const run = ++cameraRun;
    const current = (): boolean => run === cameraRun;
    // The old camera goes first: some phones cannot open a second one while it is on.
    stopStream(scannerStream);
    scannerStream = null;
    try {
      const stream = await requestStream(deviceId);
      if (!current()) {
        stopStream(stream);
        return false;
      }
      scannerStream = stream;
      await playInVideo(stream);
      if (!current()) return false;
      const granted = describeTrack(stream.getVideoTracks()[0]);
      currentCameraId.value = granted.deviceId;
      if (granted.info !== null) scannerInfo.value = granted.info;
      await listCameras();
      return current();
    } catch (err) {
      // A failure nobody is waiting for any more is not worth showing.
      if (!current()) return false;
      throw err;
    }
  }

  function onCode(value: string): void {
    closeScanner();
    search.value = value;
    submitSearch();
  }

  /** Looks for a code a few times a second: one loop, however often the camera is (re)started. */
  function startDetecting(): void {
    if (scannerTimer !== undefined) return;
    const Detector = (window as unknown as { BarcodeDetector: BarcodeDetectorCtor }).BarcodeDetector;
    const detector = new Detector({ formats: ['code_128'] });
    scannerTimer = setInterval(() => {
      const video = scannerVideo.value;
      if (!video || video.readyState < 2) return;
      detector
        .detect(video)
        .then((codes) => {
          const value = codes[0]?.rawValue;
          if (value && scannerOpen.value) onCode(value);
        })
        .catch(() => undefined); // one bad frame - try the next tick
    }, 300);
  }

  async function cycleCamera(): Promise<void> {
    if (cameraDevices.value.length < 2) return;
    const i = cameraDevices.value.findIndex((d) => d.deviceId === currentCameraId.value);
    const next = cameraDevices.value[(i + 1) % cameraDevices.value.length]!;
    try {
      if (!(await startCamera(next.deviceId))) return;
      cameraDeviceId.value = next.deviceId;
      void sdk().config.set('cameraDeviceId', next.deviceId);
      startDetecting();
    } catch (err) {
      scannerError.value = failure(err, 'Could not switch camera.');
    }
  }

  async function openScanner(): Promise<void> {
    if (!scannerSupported()) return toast('Barcode scanning needs a newer Chrome or Edge - not available on this device.', 'bad');
    scannerError.value = null;
    scannerInfo.value = null;
    scannerOpen.value = true;
    await nextTick();
    if (!scannerOpen.value) return;
    try {
      if (await startCamera(cameraDeviceId.value ?? undefined)) startDetecting();
    } catch (err) {
      scannerError.value = failure(err, 'Could not access the camera.');
    }
  }

  function closeScanner(): void {
    cameraRun++;
    scannerOpen.value = false;
    scannerInfo.value = null;
    clearInterval(scannerTimer);
    scannerTimer = undefined;
    stopStream(scannerStream);
    scannerStream = null;
  }
  // Leaving the till shuts the camera, even one still opening (a component's setup runs in a scope that ends on unmount).
  onScopeDispose(closeScanner);

  return { scannerOpen, scannerError, scannerInfo, setScannerVideo, cameraDeviceId, cameraDevices, openScanner, closeScanner, cycleCamera };
}
