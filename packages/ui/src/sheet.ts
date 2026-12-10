import './compat';
import { defineComponent, h, onBeforeUnmount, ref, watch, type VNode } from 'vue';
import { DialogContent, DialogRoot } from 'reka-ui';

/**
 * A side sheet over the page: the phone's navigation drawer. While `open`
 * (and, given `media`, only while that media query matches) the one element
 * written inside behaves as a modal dialog - focus moves in and stays in,
 * Escape asks to close, the rest of the page is hidden from screen readers -
 * and when it is closed by Escape, focus goes back to whatever opened it.
 * Otherwise the element is left exactly as written, so the same <nav> can be
 * the desktop sidebar.
 *
 *   <ZSheet :open="menuOpen" media="(max-width: 900px)" @close="menuOpen = false"><nav aria-label="Main">…</nav></ZSheet>
 *
 * Behaviour is Reka UI's Dialog. It draws nothing: no backdrop (the owner's
 * own scrim, which closes it on a press), no teleport, no styles. A modal
 * dialog takes pointer events from the rest of the page, so whatever outside
 * it must still take a press while it is open (the scrim, the button that
 * toggles it) sets `pointer-events: auto` itself.
 */
export const ZSheet = defineComponent({
  name: 'ZSheet',
  props: {
    open: { type: Boolean, required: true },
    /** A media query; the sheet is a dialog only while it matches. Left out, always. */
    media: { type: String, default: '' },
  },
  emits: { close: () => true },
  setup(props, { emit, slots }) {
    const matches = useMedia(() => props.media);

    // What had focus when the sheet opened, to hand focus back on Escape.
    let opener: HTMLElement | null = null;
    let returnFocus = false;
    watch(
      () => props.open,
      (open) => {
        if (open) opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      },
      { immediate: true },
    );

    const onOpenChange = (open: boolean): void => {
      if (open) return;
      returnFocus = true;
      emit('close');
    };
    // The owner closes it on a press outside (its scrim); focus leaving is no reason to.
    const keepOpen = (e: Event): void => e.preventDefault();
    // Reka would focus a trigger; there is none, so focus goes back to the opener - only after Escape,
    // since a sheet closed by following one of its links has done its job.
    const onCloseAutoFocus = (e: Event): void => {
      e.preventDefault();
      if (returnFocus) opener?.focus();
      returnFocus = false;
    };

    return () => {
      const child = slots.default?.() as VNode[] | undefined;
      if (!props.open || !matches.value) return child;
      return h(DialogRoot, { open: true, modal: true, 'onUpdate:open': onOpenChange }, () =>
        h(
          DialogContent,
          {
            asChild: true,
            onInteractOutside: keepOpen,
            onCloseAutoFocus,
            // Named by its own aria-label; Reka would point at a title and a description it does not have.
            'aria-labelledby': undefined,
            'aria-describedby': undefined,
          },
          () => child,
        ),
      );
    };
  },
});

/** Whether a media query matches, kept up to date; an empty query always matches. */
function useMedia(query: () => string) {
  const matches = ref(true);
  let list: MediaQueryList | null = null;
  const update = (): void => {
    matches.value = list ? list.matches : true;
  };
  const listen = (q: string): void => {
    // addListener, not addEventListener: Safari before 14 and old WebViews only have the former.
    list?.removeListener(update);
    list = q && typeof window !== 'undefined' && window.matchMedia ? window.matchMedia(q) : null;
    list?.addListener(update);
    update();
  };
  watch(query, listen, { immediate: true });
  onBeforeUnmount(() => list?.removeListener(update));
  return matches;
}
