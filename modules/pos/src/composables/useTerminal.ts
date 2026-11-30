import { computed, ref } from 'vue';
import { sandboxAccount, testMode } from '../cart';
import { getProvider } from '../payments/registry';
import { testTerminalProvider } from '../payments/test-terminal';
import { usePolling } from './usePolling';
import type { Toast } from './useToast';

/** Which card terminal the till uses, and whether it is connected (polled while the till is open). */
export function useTerminal(toast: Toast) {
  const providerId = ref('manual');
  // Test mode and a test account both take cards on the pretend terminal, whatever is set up.
  const pretendCards = computed(() => testMode.value || sandboxAccount());
  const provider = computed(() => (pretendCards.value ? testTerminalProvider : getProvider(providerId.value as never)));
  const hasTerminal = computed(() => pretendCards.value || providerId.value !== 'manual');

  // ── Terminal connection indicator: polled while the till is open ────────────
  const terminalConnected = ref<boolean | null>(null); // null = still checking
  const terminalDetail = ref('');
  // An online terminal answers this over the network. On a stalled connection
  // each check hangs for its full limit, and a new one every 5 s would stack
  // up on the same few connections the payment itself needs - so one at a time.
  let checking: Promise<void> | null = null;
  async function checkStatus(): Promise<void> {
    try {
      const s = await provider.value.getStatus();
      terminalConnected.value = s.connected;
      terminalDetail.value = s.detail ?? '';
    } catch (err) {
      terminalConnected.value = false;
      terminalDetail.value = String(err);
    }
  }
  function refreshTerminalStatus(): Promise<void> {
    if (!hasTerminal.value) return Promise.resolve();
    checking ??= checkStatus().finally(() => (checking = null));
    return checking;
  }
  function tapTerminalState(): void {
    void refreshTerminalStatus();
    const state = terminalConnected.value === true ? 'connected' : terminalConnected.value === false ? 'not connected' : 'checking…';
    toast(`${provider.value.label}: ${terminalDetail.value || state}`, terminalConnected.value ? 'ok' : 'bad');
  }
  // Every 5 s while the till is open and in front; it cannot start once the till is gone.
  const polling = usePolling(refreshTerminalStatus, 5000);
  /** Started by the till once it knows which terminal is set up. */
  function startStatusPolling(): void {
    polling.start();
  }

  return { providerId, provider, hasTerminal, terminalConnected, refreshTerminalStatus, tapTerminalState, startStatusPolling };
}
