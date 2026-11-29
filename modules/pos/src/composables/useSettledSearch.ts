import { onScopeDispose, readonly, ref, watch, type Ref } from 'vue';

/** How long the search box must be still before the grid filters on it: under a keystroke's gap, over a scanner's. */
export const SEARCH_SETTLE_MS = 100;

/**
 * What the grid filters on: the search box, trimmed and lower-cased, once it
 * has been still for `ms`. Typing fast (a person, or a handheld scanner, which
 * types a whole code in a few milliseconds) filters six hundred products once,
 * not once per character. Emptying the box shows everything again at once.
 * Only the grid waits: Enter reads the box itself and is never held back.
 */
export function useSettledSearch(search: Readonly<Ref<string>>, ms = SEARCH_SETTLE_MS): Readonly<Ref<string>> {
  const norm = (): string => search.value.trim().toLowerCase();
  const settled = ref(norm());
  let timer: ReturnType<typeof setTimeout> | undefined;
  watch(
    search,
    () => {
      clearTimeout(timer);
      if (!norm()) settled.value = '';
      else timer = setTimeout(() => (settled.value = norm()), ms);
    },
    { flush: 'sync' },
  );
  onScopeDispose(() => clearTimeout(timer));
  return readonly(settled);
}
