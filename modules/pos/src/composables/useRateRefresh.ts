import { onMounted, onUnmounted } from 'vue';
import { refreshFx } from '../cart';

/** How often an open till asks for today's rate. */
export const RATE_REFRESH_EVERY_MS = 30 * 60_000;

/**
 * Keeps the day's exchange rate current while the till is open, so a sale
 * never has to ask for one: every half hour, and the moment the connection
 * comes back. Always in the background - a refresh that gets no answer gives
 * up by itself and the till carries on with the rate it has. (The first
 * refresh is started by loadCardFx, when the till opens on its event.)
 */
export function useRateRefresh(): void {
  let timer: ReturnType<typeof setInterval> | undefined;
  const backOnline = (): void => void refreshFx({ force: true });
  onMounted(() => {
    timer = setInterval(() => void refreshFx(), RATE_REFRESH_EVERY_MS);
    globalThis.addEventListener?.('online', backOnline);
  });
  onUnmounted(() => {
    clearInterval(timer);
    globalThis.removeEventListener?.('online', backOnline);
  });
}
