import { describeSignupLines } from './line-people';
import { defineComponent, h } from 'vue';
import { defineModule, type Sdk } from '@zollify/sdk';
import { isStore } from '@zollify/shared';
import { clearSdk, setSdk } from './runtime';
import { scanLabel, serverIsBack } from './till-server';
import { placesSold, sendDetails, signOutWarning } from './till-workshops';
import { consignors, loadConsignors, loaded, loadPlanner, loadProgramme } from './api';
import type { Page } from './views/ConsignmentView.vue';

/**
 * Consignment - selling artists' work in your stores.
 *
 * The store owner keeps artists, tags their items, rents out shelf space and
 * plans setups, features artists and runs workshops, and settles what each
 * artist is owed per store. Artists
 * invited here get the separate "My stores" module (consignment-artist) on
 * their own account. Artists, invites and payouts live server-side; the
 * items are ordinary catalogue products, so the till sells them like
 * anything else.
 */
export default defineModule({
  id: 'consignment',
  version: '0.9.0',
  sdk: '^0.1.0',
  title: 'Consignment',
  description: 'Sell work by consignment artists across your stores and settle what each is owed.',
  requires: ['catalog'],
  // Staff load it for the till (workshop places, artists' labels); the
  // screens are admin-only, and so is everything else on the server.
  minRole: 'member',

  setup(sdk: Sdk) {
    setSdk(sdk);
    // One page per part, all in the sidebar's Stores section.
    const page = (p: Page) => () => import('./views/ConsignmentView.vue').then((m) => defineComponent({ name: `Consignment-${p}`, render: () => h(m.default, { page: p }) }));
    const PAGES: { page: Page; path: string; name: string; label: string; icon: string }[] = [
      { page: 'artists', path: '', name: 'index', label: 'Artists', icon: 'users' },
      { page: 'items', path: 'items', name: 'items', label: "Artists' items", icon: 'package' },
      { page: 'planner', path: 'planner', name: 'planner', label: 'Shelf rental', icon: 'calendar' },
      { page: 'programme', path: 'events', name: 'events', label: 'Featured artists & workshops', icon: 'sparkles' },
      { page: 'statement', path: 'statement', name: 'statement', label: 'Statement', icon: 'file-text' },
      { page: 'reports', path: 'reports', name: 'reports', label: 'Reports', icon: 'book' },
    ];
    PAGES.forEach((p, i) => {
      sdk.routes.add({ path: p.path, name: p.name, title: p.label, minRole: 'admin', component: page(p.page) });
      sdk.nav.add({ routeName: p.name, group: 'stores', label: p.label, icon: p.icon, order: 200 + i * 10, minRole: 'admin' });
    });
    // The Products page tags a product with an artist from this list. It is
    // read when the editor opens, so the artists are fetched on first use
    // rather than at every start - and only for someone the server would
    // answer (the artist records are admin-only).
    let fetching = false;
    sdk.catalog?.consignors(() => {
      const role = sdk.account()?.role;
      if (!loaded.value && !fetching && role && role !== 'member') {
        fetching = true;
        loadConsignors().catch(() => {}).finally(() => (fetching = false));
      }
      return consignors.value.filter((c) => !c.archived).map((c) => ({ id: c.id, name: c.name }));
    });
    // An artist's label scanned at a store: share the item there if the artist has not yet (till-server.ts bounds the wait).
    sdk.till.onLookup(async (code) => {
      const store = sdk.data.events.active();
      if (!store || !isStore(store)) return null;
      return scanLabel(code);
    });
    // A sync went through, so the server answers again: stop skipping it - and
    // hand it who the places sold here are for, now that it may have the sales.
    sdk.events.on('sync:completed', () => {
      serverIsBack();
      void sendDetails();
    });
    // A sale with places for people at the counter went through: their details are due.
    sdk.events.on('sale', (sale) => void placesSold(sale).catch(() => undefined));
    // Signing out takes this device's data away: names not handed over yet go first, or the person is told.
    sdk.beforeSignOut?.(signOutWarning);
    // ...and they go into every backup until then (backup.ts, loaded only when one is made or restored).
    sdk.backup?.({ label: 'names for workshop places not yet sent', load: () => import('./backup').then((m) => m.default) });
    // Artists' setup times on the home calendar, beside the sales events.
    sdk.calendar.source(async ({ from, to }) => {
      if (sdk.account()?.role === 'member') return [];
      const [{ setups }, names, { workshops }] = await Promise.all([
        loadPlanner(),
        sdk.http.get<{ consignors: { id: string; name: string }[] }>('consignors').then((r) => new Map(r.consignors.map((c) => [c.id, c.name]))),
        loadProgramme().catch(() => ({ workshops: [] as Awaited<ReturnType<typeof loadProgramme>>['workshops'] })),
      ]);
      const inRange = (d: string): boolean => d >= from && d <= to;
      const sessions = workshops
        .filter((w) => inRange(w.date))
        .map((w) => ({
          id: `workshop:${w.id}`,
          date: w.date,
          time: w.time,
          title: `${w.title} · ${w.booked}/${w.capacity}`,
          icon: 'users',
          tone: w.cancelledAt ? ('muted' as const) : ('normal' as const),
          link: '/m/consignment/events',
        }));
      return [...sessions, ...setups
        .filter((s) => inRange(s.date))
        .map((s) => ({
          id: `setup:${s.id}`,
          date: s.date,
          time: s.time,
          title: `Setup · ${names.get(s.consignorId) ?? 'artist'}`,
          icon: 'layers',
          // The artist can't make it: the store has to find another time.
          tone: s.status === 'declined' ? ('attention' as const) : s.status === 'cancelled' ? ('muted' as const) : ('normal' as const),
          link: '/m/consignment/planner',
        }))];
    });
    // Taking payment for a workshop place, right at the till.
    sdk.till.action({ id: 'workshops', label: 'Workshop', icon: 'calendar', tile: true, component: () => import('./views/TillWorkshops.vue') });
  sdk.till.action({ id: 'rent', label: 'Rent', icon: 'layers', tile: true, component: () => import('./views/TillRent.vue') });
    // History shows who a workshop place was for while the booking exists; the sale never says.
    sdk.till.describeLines?.(describeSignupLines);
    sdk.log.info('consignment module ready');
  },

  teardown() {
    clearSdk();
  },
});
