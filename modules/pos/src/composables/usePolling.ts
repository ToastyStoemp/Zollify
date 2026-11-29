import { onScopeDispose } from 'vue';

const pageHidden = (): boolean => typeof document !== 'undefined' && document.visibilityState === 'hidden';

/**
 * Runs `task` every `ms` while its screen is open: the next run is counted
 * from the end of the last, so a slow answer (a stalled connection) never has
 * two runs on top of each other. Paused while the app is in the background
 * (the phone locked, another app in front) and run once at once when it is
 * back. Stops for good when the scope it was made in ends; `start` after
 * that does nothing.
 */
export function usePolling(task: () => Promise<void>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let started = false;
  let running = false;
  let disposed = false;

  function schedule(): void {
    clearTimeout(timer);
    timer = undefined;
    if (disposed || !started || running || pageHidden()) return;
    timer = setTimeout(tick, ms);
  }
  async function tick(): Promise<void> {
    timer = undefined;
    if (disposed || running) return;
    running = true;
    try {
      await task();
    } catch {
      // A failed check is the task's to report; the next one still comes.
    } finally {
      running = false;
      schedule();
    }
  }
  function onVisibility(): void {
    if (pageHidden()) return schedule();
    if (started && !running) void tick();
  }

  /** Starts polling (the first run after `ms`). Only once; never after the scope ended. */
  function start(): void {
    if (disposed || started) return;
    started = true;
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
    schedule();
  }
  function stop(): void {
    disposed = true;
    clearTimeout(timer);
    timer = undefined;
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
  }
  onScopeDispose(stop);

  return { start, stop };
}
