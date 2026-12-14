<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import type { EventStock, SalesEvent } from '@zollify/shared';
import { htmlToPdf } from '@zollify/ui';
import { buildCustomsFrState, readCustomsFrBlob } from '../engine/adapter';
import { calcFrProduct, fmtWeightKg } from '../engine/calc';
import { buildPackingListHtml, type PackingListFormat } from '../engine/packing-list';
import { buildProformaHtml } from '../engine/proforma';
import { buildDtiSheetData, buildDtiSheetHtml } from '../engine/dti-sheet';
import { defaultCustomsFrDeclarant, type CustomsFrDeclarant } from '../engine/model';
import { DECLARANT_KEY, type StoredDeclarant } from './declarant';
import { sdk } from '../runtime';
import { setEventLink } from '@zollify/customs-core';

/**
 * One event's French-side paperwork. Everything typed here is saved into
 * `event.customsFr`, kept apart from the Swiss `event.customs` and German
 * `event.customsDe` blobs so installing or removing one module never touches the other's data.
 */

const route = useRoute();
const eventId = computed(() => String(route.params.eventId ?? ''));
const event = computed(() => sdk().data.events.get(eventId.value) ?? null);
const error = ref<string | null>(null);

/** This event's own override only - blank means "inherit the account default", not "was blank when I last opened this page". */
const declarantOverride = ref<CustomsFrDeclarant>(defaultCustomsFrDeclarant());
/** Booth profile + Settings declarant layered under the override, shown as placeholders so an untouched field keeps tracking them. */
const declarantDefault = ref<CustomsFrDeclarant>(defaultCustomsFrDeclarant());
/** What the generators actually use: the override wherever it's filled in, the default everywhere else. */
const declarant = computed<CustomsFrDeclarant>(() => ({ ...declarantDefault.value, ...stripEmpty<CustomsFrDeclarant>(declarantOverride.value) }));
const exportOffice = ref('');
const eori = ref('');
const deco = ref('');
const exportMrn = ref('');
const destinationCountry = ref('');
const transportMode = ref('3 - Road');
const vehicleReg = ref('');
const totalPackages = ref(1);
const referenceNumber = ref('');
const transportNationality = ref('FR');
const exitOffice = ref('');
const placeOfDeclaration = ref('');
const incoterms = ref('');
/**
 * Other events whose sales fold into this same declaration - the same
 * claimed stock taken across the border once, sold at consecutive shows,
 * returned once at the end. Stock/pricing/meta stay this event's own; see
 * adapter.ts's buildCustomsFrState for why brought quantity is never summed.
 * Mirrors customs-ch's own combinedEventIds.
 */
const combinedEventIds = ref<string[]>([]);
const stock = ref<EventStock[]>([]);
let loadedEventId: string | null = null;
let loading = false;
let saveTimer: ReturnType<typeof setTimeout> | undefined;

function stripEmpty<T extends object>(obj: Partial<T> | undefined): Partial<T> {
  if (!obj) return {};
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== '' && v != null)) as Partial<T>;
}

async function load(ev: SalesEvent): Promise<void> {
  loading = true;
  loadedEventId = ev.id;
  const blob = readCustomsFrBlob(ev);
  const stored = await sdk().config.get<Partial<StoredDeclarant>>(DECLARANT_KEY);
  // Layered, most specific last: business profile, then the module's saved declarant.
  declarantDefault.value = {
    ...defaultCustomsFrDeclarant(),
    ...stripEmpty<CustomsFrDeclarant>(sdk().account()?.profile.artist),
    ...stripEmpty<CustomsFrDeclarant>(stored ?? undefined),
  };
  // This event's own record only, so an unedited field keeps following the
  // account default instead of freezing whatever it was when this page was first opened.
  declarantOverride.value = { ...defaultCustomsFrDeclarant(), ...(blob.declarant ?? {}) };
  // EORI and the export office belong to the company, not the event - the event can still override.
  // `||`, not `??`: an event that autosaved these blank (every save writes every field) must
  // still fall through to the settings/profile default, not get stuck on its own empty string.
  exportOffice.value = blob.meta?.exportOffice || stored?.exportOffice || '';
  eori.value = blob.meta?.eori || stored?.eori || sdk().account()?.profile.artist.eori || '';
  deco.value = blob.meta?.deco || stored?.deco || '';
  exportMrn.value = blob.meta?.exportMrn ?? '';
  destinationCountry.value = blob.meta?.destinationCountry || ev.venue?.country || '';
  transportMode.value = blob.meta?.transportMode ?? '3 - Road';
  vehicleReg.value = blob.meta?.vehicleReg ?? '';
  totalPackages.value = blob.meta?.totalPackages ?? 1;
  referenceNumber.value = blob.meta?.referenceNumber ?? '';
  transportNationality.value = blob.meta?.transportNationality ?? 'FR';
  exitOffice.value = blob.meta?.exitOffice ?? '';
  placeOfDeclaration.value = blob.meta?.placeOfDeclaration ?? '';
  incoterms.value = blob.meta?.incoterms ?? '';
  combinedEventIds.value = Array.isArray(blob.combinedEventIds) ? blob.combinedEventIds : [];
  stock.value = await sdk().data.events.stock(ev.id);
  setTimeout(() => (loading = false));
}

watch(event, (ev) => { if (ev && ev.id !== loadedEventId) void load(ev); }, { immediate: true });
onMounted(() => { if (event.value && event.value.id !== loadedEventId) void load(event.value); });
onUnmounted(() => {
  if (saveTimer) {
    clearTimeout(saveTimer);
    void save();
  }
});

function scheduleSave(): void {
  if (loading || !event.value) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, 600);
}
async function save(): Promise<void> {
  const ev = event.value;
  if (!ev) return;
  saveTimer = undefined;
  const blob = readCustomsFrBlob(ev);
  try {
    await sdk().data.events.upsert({
      ...ev,
      customsFr: {
        ...ev.customsFr,
        declarant: stripEmpty<CustomsFrDeclarant>(declarantOverride.value),
        combinedEventIds: [...combinedEventIds.value],
        meta: {
          ...blob.meta,
          exportOffice: exportOffice.value,
          eori: eori.value,
          deco: deco.value,
          exportMrn: exportMrn.value,
          destinationCountry: destinationCountry.value,
          transportMode: transportMode.value,
          vehicleReg: vehicleReg.value,
          totalPackages: totalPackages.value,
          referenceNumber: referenceNumber.value,
          transportNationality: transportNationality.value,
          exitOffice: exitOffice.value,
          placeOfDeclaration: placeOfDeclaration.value,
          incoterms: incoterms.value,
        },
      },
      updatedAt: Date.now(),
    });
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Could not save the customs details.';
  }
}
watch(
  [declarantOverride, exportOffice, eori, deco, exportMrn, destinationCountry, transportMode, vehicleReg, totalPackages, referenceNumber, transportNationality, exitOffice, placeOfDeclaration, incoterms, combinedEventIds],
  scheduleSave,
  { deep: true },
);

/** Other events this declaration can be combined with - everything but the one being viewed. */
const otherEvents = computed(() => sdk().data.events.list().filter((e) => e.id !== eventId.value));
/**
 * Ticking joins the two events' groups (A-B plus C makes A, B and C all
 * linked), unticking takes that one event out; both countries' records on
 * every event in the group are written straight away. This page's list then
 * shows the whole group, and its autosave writes back the same list.
 */
function toggleCombined(id: string): void {
  const linked = !combinedEventIds.value.includes(id);
  combinedEventIds.value = linked ? [...combinedEventIds.value, id] : combinedEventIds.value.filter((x) => x !== id);
  setEventLink(sdk().data.events, eventId.value, id, linked)
    .then((ids) => (combinedEventIds.value = ids))
    .catch((err) => {
      error.value = err instanceof Error ? err.message : 'Could not link the events.';
    });
}
const combinedEventsSummary = computed(() =>
  otherEvents.value
    .filter((e) => combinedEventIds.value.includes(e.id))
    .map((e) => `${e.name}${e.dateStart ? ` (${e.dateStart}${e.dateEnd ? ` → ${e.dateEnd}` : ''})` : ''}`)
    .join(', '),
);

const state = computed(() => {
  const ev = event.value;
  if (!ev) return null;
  const withEdits: SalesEvent = {
    ...ev,
    customsFr: {
      declarant: declarant.value,
      meta: {
        exportOffice: exportOffice.value,
        eori: eori.value,
        deco: deco.value,
        exportMrn: exportMrn.value,
        destinationCountry: destinationCountry.value,
        transportMode: transportMode.value,
        vehicleReg: vehicleReg.value,
        totalPackages: totalPackages.value,
        referenceNumber: referenceNumber.value,
        transportNationality: transportNationality.value,
        exitOffice: exitOffice.value,
        placeOfDeclaration: placeOfDeclaration.value,
        incoterms: incoterms.value,
      },
    },
  };
  const api = sdk().data;
  return buildCustomsFrState(withEdits, api.products.list(), stock.value, api.transactions.recent(), combinedEventIds.value, api.events.list());
});

const broughtUnits = computed(() => state.value?.products.reduce((n, p) => n + p.amount, 0) ?? 0);
const reimportTotals = computed(() => {
  const products = state.value?.products ?? [];
  let qty = 0, weightKg = 0, value = 0;
  for (const p of products) {
    const c = calcFrProduct(p);
    qty += c.reimportQty;
    weightKg += c.reimportWeightKg;
    value += c.reimportValue ?? 0;
  }
  return { qty, weightKg, value };
});

const safeName = (suffix: string): string => `${(event.value?.name || 'event').replace(/[^\w-]+/g, '_')}_${suffix}`;
/** Inline fallback for when the browser blocks the new-tab popup - same behaviour as the CH module. */
const preview = ref('');
/**
 * "Save as PDF" generates a real PDF client-side instead of relying on the
 * browser's print dialog, which has no equivalent in the Android app's
 * Capacitor WebView (window.print() is a no-op there) - see htmlToPdf() in
 * @zollify/ui for the mechanism, shared with the Swiss customs module.
 */
const saveAsPdf = ref(false);
const pdfBusy = ref(false);
async function openHtml(source: string, name: string): Promise<void> {
  if (saveAsPdf.value) {
    pdfBusy.value = true;
    error.value = null;
    try {
      const pdf = await htmlToPdf(source);
      await sdk().ui.saveFile(`${name}.pdf`, pdf, 'application/pdf');
    } catch (err) {
      error.value = err instanceof Error ? err.message : 'Could not generate the PDF.';
    } finally {
      pdfBusy.value = false;
    }
    return;
  }
  try {
    const opened = await sdk().ui.openDocument(`${name}.html`, source);
    preview.value = opened ? '' : source;
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Could not open the document.';
  }
}
const packingFormat = ref<PackingListFormat>('detailed');
const hasVariantProducts = computed(() => state.value?.products.some((p) => !p.unlisted && (p.variants?.length ?? 0) > 0) ?? false);
const packingFormatOptions = computed<{ value: PackingListFormat; label: string }[]>(() =>
  hasVariantProducts.value
    ? [
        { value: 'detailed', label: 'Detailed' },
        { value: 'compressed', label: 'Compressed' },
        { value: 'bytype', label: 'By type' },
      ]
    : [
        { value: 'detailed', label: 'Per product' },
        { value: 'bytype', label: 'By type' },
      ],
);
watch(hasVariantProducts, (has) => {
  if (!has && packingFormat.value === 'compressed') packingFormat.value = 'detailed';
});

const openExportList = () => state.value && openHtml(buildPackingListHtml(state.value, 'export', packingFormat.value), safeName('fr_export'));
const openSoldList = () => state.value && openHtml(buildPackingListHtml(state.value, 'sold', packingFormat.value), safeName('fr_sold'));
const openReimportList = () => state.value && openHtml(buildPackingListHtml(state.value, 'reimport', packingFormat.value), safeName('fr_reimport'));
const openProforma = () => state.value && openHtml(buildProformaHtml(state.value), safeName('fr_proforma'));
const printDtiSheet = () => state.value && openHtml(buildDtiSheetHtml(state.value), safeName('fr_dti'));

const sheetOpen = ref(false);
const filingOpen = ref(false);
const combineOpen = ref(false);
const sheet = computed(() => (state.value ? buildDtiSheetData(state.value) : null));
</script>

<template>
  <section class="customs">
    <header class="bar">
      <router-link :to="{ name: 'customs-fr:index' }" class="back">← Customs (France)</router-link>
      <h1>{{ event?.name ?? 'Customs (France) documents' }}</h1>
    </header>

    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="!event" class="empty">Event not found - open this from an event card under Events.</p>

    <template v-else>
      <p v-if="combinedEventIds.length" class="combined-banner" role="status">Also declaring sales from: <strong>{{ combinedEventsSummary }}</strong>.</p>
      <article class="card notice">
        <p>
          This module prepares paperwork for you to file in DELTA IE (the DTI web form on douane.gouv.fr) or for
          a customs broker - it does not submit a declaration itself. Nobody on this team has filed through DTI yet,
          so treat the checklist below as a starting point and confirm the open points with your customs office.
        </p>
      </article>

      <article class="card">
        <div class="sheet-head">
          <h2>Filing in DELTA IE</h2>
          <button type="button" class="chevron" :class="{ open: filingOpen }" @click="filingOpen = !filingOpen" aria-label="Toggle filing instructions" :aria-expanded="filingOpen"><span>▸</span></button>
        </div>
        <template v-if="filingOpen">
          <h3>Once</h3>
          <ol class="checklist">
            <li>Get an EORI number (free, through SOPRANO on douane.gouv.fr) - FR followed by your SIREN.</li>
            <li>Create an account on <a href="https://www.douane.gouv.fr" target="_blank" rel="noopener">douane.gouv.fr</a> and ask your company's account manager for access to the DELTA IE service.</li>
            <li>
              Get your DECO number (numéro de relation de dédouanement) from the customs office your business is attached to -
              ask its advisory cell (PAE). It ties your EORI to that office, is the first field of every DELTA IE declaration,
              and decides which office your exports are declared at. Save it under Settings → Customs declarant (France).
            </li>
          </ol>

          <h3>Before the trip</h3>
          <ol class="checklist">
            <li>Open the export packing list and the proforma above.</li>
            <li>In DELTA IE, start an export declaration in DTI mode and copy in the filing sheet above, procedure 2300.</li>
            <li>Declare at {{ exportOffice || 'the customs office where your business is established' }}. DELTA IE gives you the MRN on acceptance - record it above.</li>
            <li>Leave France at {{ exitOffice || 'a French road crossing on the Swiss border' }} with the MRN; the exit is recorded in SDS, which is your proof of export.</li>
          </ol>

          <h3>At and after the event</h3>
          <ol class="checklist" start="5">
            <li>Open ZAVV in Switzerland with the Swiss import list (Customs (Switzerland) module).</li>
            <li>Sell at the event; unsold stock is tracked automatically above.</li>
            <li>File the Swiss e-dec definitive import for what sold, and close ZAVV.</li>
            <li>Re-import the unsold goods into France in DELTA IE: procedure 6123 with additional code F22 (see below), previous document NMRN with the export MRN, using the re-import packing list above.</li>
          </ol>

          <h3>What the codes mean</h3>
          <p class="hint">
            A procedure code has four digits: the first two are the procedure you ask for now, the last two the one the goods
            were under before (00 = none). The additional code says which relief you claim.
          </p>
          <dl class="codes">
            <dt>2300 <span>on the way out</span></dt>
            <dd>
              23 = temporary export with the intention of bringing the goods back unchanged - the DGDDI instruction's example
              is goods for exhibitions. 00 = they were under no procedure before. It tells customs from the start that what
              you don't sell is coming back, and the export MRN it gets is what ties the return to this trip.
            </dd>
            <dt>6123 <span>on the way back</span></dt>
            <dd>
              61 = re-import with release for free circulation and home use: the goods become ordinary French goods again.
              23 = they left under the temporary export above. On its own, 61 would mean paying duty and VAT; the additional
              code below is what claims them back as returned goods.
            </dd>
            <dt>F01 <span>duty only</span></dt>
            <dd>Relief from import duties for returned goods (Union Customs Code art. 203). Says nothing about VAT.</dd>
            <dt>F22 <span>duty and VAT</span></dt>
            <dd>
              Relief from import duties and exemption from VAT and/or excise for returned goods (UCC art. 203 and VAT
              Directive art. 143(1)(e)). Your own unsold stock coming back unchanged owes no import VAT in France
              (CGI art. 291 III 1°), so F22 fits this trip better - confirm with your customs office before filing.
            </dd>
            <dt>NMRN</dt>
            <dd>
              The previous-document type for the re-import: N + MRN, followed by the export MRN recorded above. It is how
              customs checks that what comes back is what left.
            </dd>
          </dl>
          <p class="hint">
            The goods you sold are never re-imported, so they simply stay exported. Whether that needs any act of its own is
            still to confirm with your customs office's advisory cell (PAE).
          </p>
        </template>
      </article>

      <article class="card">
        <h2>Declaration details</h2>
        <div class="grid">
          <label><span>Export office</span><input v-model="exportOffice" type="text" placeholder="Lyon Port Edouard Herriot" /></label>
          <label><span>EORI number</span><input v-model="eori" type="text" class="mono" placeholder="FR + SIREN" /></label>
          <label><span>DECO number</span><input v-model="deco" type="text" class="mono" placeholder="relation de dédouanement" /></label>
          <label><span>Export MRN</span><input v-model="exportMrn" type="text" class="mono" placeholder="given by DELTA IE on acceptance" /></label>
          <label><span>Destination country</span><input v-model="destinationCountry" type="text" placeholder="Switzerland" /></label>
          <label><span>Transport mode</span><input v-model="transportMode" type="text" placeholder="3 - Road" /></label>
          <label><span>Vehicle registration</span><input v-model="vehicleReg" type="text" /></label>
          <label><span>Vehicle nationality</span><input v-model="transportNationality" type="text" placeholder="FR" /></label>
          <label><span>Total packages</span><input v-model.number="totalPackages" type="number" min="1" inputmode="numeric" /></label>
          <label><span>Office of exit</span><input v-model="exitOffice" type="text" placeholder="Saint-Julien-Bardonnex" /></label>
          <label><span>Place of declaration</span><input v-model="placeOfDeclaration" type="text" placeholder="Lyon" /></label>
          <label><span>Your reference (optional)</span><input v-model="referenceNumber" type="text" /></label>
          <label><span>Delivery term (Incoterms)</span><input v-model="incoterms" type="text" placeholder="EXW Lyon" /></label>
        </div>
        <p class="hint">Delivery term is only shown on the proforma invoice.</p>
      </article>

      <article class="card">
        <div class="sheet-head">
          <h2>Combine sales from other events</h2>
          <button type="button" class="chevron" :class="{ open: combineOpen }" @click="combineOpen = !combineOpen" aria-label="Toggle combine sales" :aria-expanded="combineOpen"><span>▸</span></button>
        </div>
        <template v-if="combineOpen">
        <p class="hint">
          For the same stock taken across the border once and sold at several consecutive shows before returning -
          check an event below to fold its sales into this declaration. Brought/claimed quantity stays this event's
          own; only sold quantities and values add up across the events you check, so the re-import figure correctly
          reflects everything sold on the whole trip. Linked events form one
          group: linking to an event that is already linked to others links them all, for the Swiss paperwork too.
        </p>
        <p v-if="otherEvents.length === 0" class="hint">No other events yet.</p>
        <ul v-else class="combine">
          <li v-for="e in otherEvents" :key="e.id">
            <label>
              <input type="checkbox" :checked="combinedEventIds.includes(e.id)" @change="toggleCombined(e.id)" />
              <span class="name">{{ e.name }}</span>
              <span class="hint" v-if="e.dateStart">{{ e.dateStart }}<template v-if="e.dateEnd"> → {{ e.dateEnd }}</template></span>
            </label>
          </li>
        </ul>
        </template>
      </article>

      <article class="card">
        <h2>Declarant</h2>
        <div class="grid">
          <label><span>Company name</span><input v-model="declarantOverride.companyName" type="text" :placeholder="declarantDefault.companyName" /></label>
          <label><span>Full name</span><input v-model="declarantOverride.fullName" type="text" :placeholder="declarantDefault.fullName" /></label>
          <label><span>Street &amp; house number</span><input v-model="declarantOverride.street" type="text" :placeholder="declarantDefault.street" /></label>
          <label><span>Postcode &amp; city</span><input v-model="declarantOverride.postCodeCity" type="text" :placeholder="declarantDefault.postCodeCity || '69002 Lyon'" /></label>
          <label><span>Country</span><input v-model="declarantOverride.countryOfOrigin" type="text" :placeholder="declarantDefault.countryOfOrigin" /></label>
          <label><span>Phone</span><input v-model="declarantOverride.phone" type="tel" :placeholder="declarantDefault.phone" /></label>
          <label><span>Email</span><input v-model="declarantOverride.email" type="email" :placeholder="declarantDefault.email" /></label>
          <label><span>VAT / tax ID</span><input v-model="declarantOverride.vatId" type="text" class="mono" :placeholder="declarantDefault.vatId || 'FR12345678901'" /></label>
        </div>
        <p class="hint">Prefilled from the business profile and the declarant under Settings; what you change here applies to this event only.</p>
        <p class="hint">VAT/tax ID is only shown on the proforma invoice, as a seller identifier distinct from the EORI.</p>
      </article>

      <article class="card">
        <h2>Goods</h2>
        <p class="hint">
          {{ broughtUnits }} units claimed for export · {{ reimportTotals.qty }} unsold, expected back
          ({{ fmtWeightKg(reimportTotals.weightKg) }}, {{ Math.floor(reimportTotals.value) }} {{ event.currency }}).
        </p>
      </article>

      <article class="card sheet" v-if="sheet">
        <div class="sheet-head">
          <h2>DTI filing sheet</h2>
          <div class="docs">
            <button type="button" class="ghost" :disabled="pdfBusy" @click="printDtiSheet">Print / save copy</button>
            <button type="button" class="chevron" :class="{ open: sheetOpen }" @click="sheetOpen = !sheetOpen" aria-label="Toggle DTI filing sheet" :aria-expanded="sheetOpen"><span>▸</span></button>
          </div>
        </div>
        <template v-if="sheetOpen">
          <p class="hint">Box numbers are those of the standard EU export declaration (SAD). DELTA IE asks for the same data under its own field names - match each value to the field it describes.</p>

          <div class="table-scroll">
          <table class="boxes">
            <tbody>
              <tr v-for="b in sheet.boxes" :key="b.no">
                <td class="no">{{ b.no }}</td>
                <td class="label">{{ b.label }}</td>
                <td>
                  <span v-for="(line, i) in b.lines" :key="i">{{ line }}<br /></span>
                  <em v-if="b.missing.length" class="missing">missing: {{ b.missing.join(', ') }}</em>
                </td>
              </tr>
            </tbody>
          </table>
          </div>

          <div class="table-scroll">
          <table class="goods-table">
            <thead>
              <tr>
                <th class="r">32 · Item</th>
                <th>31 · Description</th>
                <th>33 · Commodity code</th>
                <th>34a · Origin</th>
                <th class="r">35 · Gross mass</th>
                <th class="r">38 · Net mass</th>
                <th class="r">46 · Value ({{ sheet.currency }})</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="!sheet.goods.length"><td colspan="7" class="empty-row">Nothing claimed for this event</td></tr>
              <tr v-for="g in sheet.goods" :key="g.no">
                <td class="r">{{ g.no }}</td>
                <td>{{ g.title }}</td>
                <td>{{ g.tariffNo }}</td>
                <td>{{ g.origin }}</td>
                <td class="r">{{ fmtWeightKg(g.grossKg) }}</td>
                <td class="r">{{ fmtWeightKg(g.netKg) }}</td>
                <td class="r">{{ g.value != null ? g.value : '-' }}</td>
              </tr>
            </tbody>
            <tfoot>
              <tr>
                <td colspan="4" class="r">TOTALS</td>
                <td class="r">{{ fmtWeightKg(sheet.totals.weightKg) }}</td>
                <td class="r">{{ fmtWeightKg(sheet.totals.weightKg) }}</td>
                <td class="r">{{ Math.floor(sheet.totals.value) }}</td>
              </tr>
            </tfoot>
          </table>
          </div>

          <p class="hint">{{ sheet.procedureNote }}</p>
          <p class="hint">{{ sheet.massNote }}</p>
        </template>
      </article>

      <article class="card">
        <h2>Documents</h2>
        <div class="fmt">
          <span class="hint">Packing list format</span>
          <div class="seg">
            <button v-for="o in packingFormatOptions" :key="o.value" type="button" :class="{ on: packingFormat === o.value }" @click="packingFormat = o.value">{{ o.label }}</button>
          </div>
        </div>
        <div class="fmt">
          <span class="hint">On open</span>
          <div class="seg">
            <button type="button" :class="{ on: !saveAsPdf }" @click="saveAsPdf = false">View</button>
            <button type="button" :class="{ on: saveAsPdf }" @click="saveAsPdf = true">Save as PDF</button>
          </div>
          <span v-if="saveAsPdf" class="hint">Generates a PDF file directly and hands it to you - a download here, the save/share sheet in the Android app.</span>
        </div>
        <p v-if="pdfBusy" class="hint">Generating PDF…</p>
        <div class="docs">
          <button type="button" :disabled="pdfBusy" @click="openExportList">Export packing list</button>
          <button type="button" :disabled="pdfBusy" @click="openSoldList">Sold goods list</button>
          <button type="button" :disabled="pdfBusy" @click="openReimportList">Re-import packing list</button>
          <button type="button" class="primary" :disabled="pdfBusy" @click="openProforma">Proforma invoice</button>
        </div>
      </article>

      <article class="card" v-if="preview">
        <div class="sheet-head">
          <h2>Preview</h2>
          <button type="button" class="ghost" @click="preview = ''">Close</button>
        </div>
        <p class="hint">Your browser blocked the new tab - showing the document here instead.</p>
        <!-- Sandboxed: the engine emits a complete print document, and it must not reach the shell's DOM or session. -->
        <iframe class="output" title="Generated customs document" sandbox="allow-same-origin allow-modals" :srcdoc="preview"></iframe>
      </article>
    </template>
  </section>
</template>

<style scoped>
.customs { display: flex; flex-direction: column; gap: 1rem; max-width: 55rem; }
.bar { display: flex; align-items: center; gap: .75rem; flex-wrap: wrap; }
.back { color: var(--zfy-muted, #5a6472); text-decoration: none; font-size: .875rem; }
h1 { margin: 0; font-size: 1.35rem; }
h2 { margin: 0; font-size: .95rem; }
h3 { margin: .2rem 0 0; font-size: .85rem; }
.hint { margin: 0; color: var(--zfy-muted, #5a6472); font-size: .8rem; }
.warnings { margin: 0; padding-left: 1.2rem; display: flex; flex-direction: column; gap: .3rem; font-size: .78rem; color: var(--zfy-warning, #a06a10); }
.error { color: var(--zfy-danger, #c6512f); margin: 0; }
.combined-banner { margin: 0; padding: .45rem .75rem; border-radius: 8px; font-size: .85rem; background: var(--zfy-signal-soft, #f6e5df); color: var(--zfy-danger, #c6512f); }
.combine { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: .3rem; }
.combine li { padding: .3rem .6rem; border-radius: 8px; background: var(--zfy-bg, #f1f4f6); font-size: .875rem; }
.combine label { flex-direction: row; align-items: center; gap: .6rem; }
.combine .name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.empty { color: var(--zfy-muted, #5a6472); margin: 0; padding: 1.5rem; text-align: center; border: 1px dashed var(--zfy-line, #d6dde4); border-radius: 12px; }
.card { border: 1px solid var(--zfy-line, #d6dde4); border-radius: 12px; background: var(--zfy-surface, #fff); padding: .9rem 1rem; display: flex; flex-direction: column; gap: .7rem; }
.card.notice { background: var(--zfy-warning-soft, #fdf3e3); border-color: var(--zfy-warning, #e0a83a); font-size: .85rem; }
.card.notice p { margin: 0; color: var(--zfy-warning-ink, #8a5a1e); }
.docs { display: flex; gap: .5rem; flex-wrap: wrap; }
.fmt { display: flex; align-items: center; gap: .6rem; flex-wrap: wrap; }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr)); gap: .6rem; }
label { display: flex; flex-direction: column; gap: .25rem; font-size: .875rem; }
label > span { font-size: .78rem; color: var(--zfy-muted, #5a6472); }
label.wide { grid-column: 1 / -1; }
dl.codes { margin: .25rem 0 .75rem; display: grid; gap: .5rem; }
dl.codes dt { font-weight: 600; font-family: ui-monospace, monospace; }
dl.codes dt span { font-family: inherit; font-weight: 400; color: var(--zfy-muted, #5a6472); font-size: .85rem; margin-left: .35rem; }
dl.codes dd { margin: 0 0 .25rem; font-size: .875rem; }
.mono { font-family: ui-monospace, monospace; font-size: .85rem; }
.checklist { margin: 0; padding-left: 1.2rem; display: flex; flex-direction: column; gap: .4rem; font-size: .875rem; }

.sheet-head { display: flex; align-items: center; justify-content: space-between; gap: .5rem; flex-wrap: wrap; }
.ghost { background: transparent; border: 1px solid var(--zfy-line, #d6dde4); color: var(--zfy-muted, #5a6472); }
.chevron { background: transparent; border: 1px solid var(--zfy-line, #d6dde4); color: var(--zfy-muted, #5a6472); line-height: 1; padding: .3rem .6rem; min-height: 2.2rem; }
.chevron > * { display: inline-block; transition: transform .15s ease; }
.chevron.open > * { transform: rotate(90deg); }
.table-scroll { overflow-x: auto; }
table.boxes, table.goods-table { width: 100%; border-collapse: collapse; font-size: .8rem; }
table.boxes td { border: 1px solid var(--zfy-line, #d6dde4); padding: .4rem .55rem; vertical-align: top; }
table.boxes td.no { width: 3em; font-weight: 600; color: var(--zfy-muted, #5a6472); background: var(--zfy-bg, #f3f5f7); text-align: center; }
table.boxes td.label { width: 12em; color: var(--zfy-muted, #5a6472); }
table.boxes em.missing { color: var(--zfy-danger, #c6512f); font-style: normal; }
table.goods-table th { background: var(--zfy-bg, #f1f4f6); color: var(--zfy-muted, #5a6472); font-weight: 600; padding: .35rem .5rem; text-align: left; font-size: .72rem; white-space: nowrap; }
table.goods-table th.r { text-align: right; }
table.goods-table td { border-bottom: 1px solid var(--zfy-line, #d6dde4); padding: .35rem .5rem; }
table.goods-table tbody tr:nth-child(even) td { background: var(--zfy-bg, #f3f5f7); }
table.goods-table tfoot td { background: var(--zfy-bg, #f3f5f7); font-weight: 600; border-top: 2px solid var(--zfy-line, #d6dde4); }
table.goods-table .empty-row { text-align: center; padding: .6rem; color: var(--zfy-muted, #5a6472); }
.r { text-align: right; }
.output { min-height: 60vh; width: 100%; border: 1px solid var(--zfy-line, #d6dde4); border-radius: 8px; background: #fff; }
</style>
