import { onScopeDispose, ref } from 'vue';

/**
 * A button that asks "Really?" first: the first tap arms it for `ms`, a
 * second tap within that time does it. Disarms by itself, and leaves no timer
 * behind when its screen goes away.
 */
export function useArmed(ms: number, onConfirm: () => void) {
  const armed = ref(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  function disarm(): void {
    clearTimeout(timer);
    timer = undefined;
    armed.value = false;
  }
  function tap(): void {
    if (armed.value) {
      disarm();
      onConfirm();
      return;
    }
    armed.value = true;
    clearTimeout(timer);
    timer = setTimeout(disarm, ms);
  }
  onScopeDispose(() => clearTimeout(timer));
  return { armed, tap };
}
