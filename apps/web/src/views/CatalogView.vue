<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import type { MergeSource, Product, ProductMerge, SalesPeriod, SalesTally, Variant } from '@zollify/shared';
import { HS_CODES, checkPickedFile, cleanTags, crossesCustomsBorder, csvCell, editionLabelOf, fmtPrice, fmtRevenue, knownTags, localIsoDay, suggestTags, sumTallies } from '@zollify/shared';
import { CountryPicker, Icon, ModalShell, TypeaheadPicker, ZButton, errorText, typeColor, useAsyncAction } from '@zollify/ui';
import { contributions } from '../boot';
import {
  activeEventId,
  allDiscounts,
  allProducts,
  availabilityFor,
  currentAccount,
  deleteImage,
  eventIsOver,
  deleteProduct,
  freeFor,
  mergeProducts,
  productSales,
  refreshSalesRates,
  countedAt,
  inStockFor,
  saveProductImage,
  setOnHand,
  shellConfirm,
  soldTotal,
  tagGroups,
  upsertProduct,
  saveFile,
  visibleEvents,
} from '@zollify/platform';
import ProductThumb from '../components/ProductThumb.vue';
import TagChips from '../components/TagChips.vue';
import TagsModal from '../components/TagsModal.vue';

/**
 * The catalogue - ZollTool's, grouped by type, edited in a sheet.
 *
 * Stock here is what the booth owns; Inventory is where events claim a share
 * of it. Editing a product and counting it are one form because that is how
 * a box gets unpacked: title, price, how many.
 */

const account = currentAccount;
const currency = computed(() => account.value?.profile.defaultCurrency ?? 'CHF');
const canEdit = computed(() => account.value?.role === 'owner' || account.value?.role === 'admin');
const search = ref('');
const error = ref<string | null>(null);

// ── Low stock: what needs restocking at the active event ───────────────────
const lowThreshold = ref('3');
const availability = computed(() => (activeEventId.value ? availabilityFor(activeEventId.value) : []));
function lowRows(p: Product): { variant: string; left: number }[] {
  const thr = Math.max(0, parseInt(lowThreshold.value) || 0);
  // Never counted and not claimed: its stock is unknown, not low.
  return availability.value.filter((a) => a.productId === p.id && a.available <= thr && (a.source === 'claim' || countedAt(a.productId, a.variantId) > 0)).map((a) => ({ variant: a.variantId ? (p.variants.find((v) => v.id === a.variantId)?.name ?? a.variantId) : '', left: a.available }));
}

const isArtwork = (type: string): boolean => /print|art/i.test(type);

// ── HS code lookup: search by code or description, as the old customs tool did ──
const HS_OPTIONS = HS_CODES.map((h) => ({ code: h.code, name: `${h.desc} · ${h.rate}%${h.permit ? ' · permit' : ''}` }));
const hsHint = computed(() => HS_CODES.find((h) => h.code === form.tariffNo.trim())?.desc ?? '');

// ── SKU generator ──────────────────────────────────────────────────────────
// PN-2604-SB-PIC-02: booth initials, year+month introduced, type initials,
// first three letters of the variant (or title), then the edition - one more
// than any SKU already using that stem.
const initials = (text: string, single = 2): string => {
  const words = text.trim().split(/[\s-]+/).filter(Boolean);
  const raw = words.length > 1 ? words.map((w) => w[0]).join('') : (words[0] ?? '').slice(0, single);
  return raw.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
};
const boothCode = computed(() => initials(account.value?.profile.artist.companyName || account.value?.profile.artist.fullName || account.value?.accountName || 'ZF'));
function generateSku(variantName?: string): string {
  const now = new Date();
  const yy = String(form.year && form.year.length === 4 ? form.year.slice(2) : now.getFullYear() % 100).padStart(2, '0');
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const type = initials(form.type || 'XX');
  const name = initials(variantName || form.title || 'XXX', 3).slice(0, 3);
  const stem = `${boothCode.value}-${yy}${mm}-${type}-${name}-`;
  const taken = allProducts.value.flatMap((p) => [p.sku, ...p.variants.map((v) => v.sku)]).concat(form.sku, ...form.variants.map((v) => v.sku));
  const edition = taken.reduce((max, sku) => (sku?.startsWith(stem) ? Math.max(max, parseInt(sku.slice(stem.length), 10) || 0) : max), 0) + 1;
  return `${stem}${String(edition).padStart(2, '0')}`;
}

// ── Filter ─────────────────────────────────────────────────────────────────
type Filter = 'all' | 'low' | 'customs' | 'notForSale' | 'unlisted';
const filter = ref<Filter>('all');
const lowOnly = computed(() => filter.value === 'low');

/**
 * What the customs paperwork would trip over: the goods lists leave out any
 * product without a tariff no. or VAT rate, and weigh nothing without a weight.
 * Unlisted products are never declared, so they cannot have issues.
 */
function customsIssues(p: Product): string[] {
  if (p.unlisted) return [];
  const out: string[] = [];
  if (!p.tariffNo?.trim() && p.vatRate == null) out.push('no HS code');
  const weighed = p.variants.length ? p.variants.filter((v) => !v.unlisted).every((v) => (v.weightG ?? p.weightG) != null) : p.weightG != null;
  if (!weighed) out.push('no weight');
  if (!p.originCountry) out.push('no origin');
  // Art prints are declared as artworks by title and year; everything else is identified by SKU.
  const skuMissing = p.variants.length ? p.variants.some((v) => !v.unlisted && !(v.sku ?? p.sku)?.trim()) : !p.sku?.trim();
  if (!isArtwork(p.type ?? '') && skuMissing) out.push('no SKU');
  // Same exemption as SKU: art prints are paper, not a material declaration.
  const materialMissing = p.variants.length ? p.variants.some((v) => !v.unlisted && !(v.material ?? p.material)?.trim()) : !p.material?.trim();
  if (!isArtwork(p.type ?? '') && materialMissing) out.push('no material');
  return out;
}

/** Customs fields and checks only exist for a business with a customs module switched on. */
const customsOn = computed(() => contributions.routes.some((r) => r.moduleId === 'customs-ch' || r.moduleId === 'customs-de' || r.moduleId === 'customs-fr'));

// ── Artists: whose product is this ──────────────────────────────────────────
// A consigned product carries its artist on itself (consignorId/-Name), so
// the badge needs nothing from the module; the list to pick from does, and
// comes through the consignor sources modules contribute - core never
// imports a module.
const consignmentOn = computed(() => contributions.routes.some((r) => r.moduleId === 'consignment'));
const artists = computed(() => (consignmentOn.value ? contributions.consignors() : []));
const anyConsigned = computed(() => allProducts.value.some((p) => p.consignorId));
const artistName = (p: Pick<Product, 'consignorId' | 'consignorName'>): string => artists.value.find((a) => a.id === p.consignorId)?.name ?? p.consignorName ?? 'Artist';
const hasRoute = (name: string): boolean => contributions.routes.some((r) => r.name === name);
/** Where the module lists this artist's items, when it is on. */
const artistItemsLink = (consignorId: string): string | null => (hasRoute('consignment:items') ? `/m/consignment/items?consignor=${encodeURIComponent(consignorId)}` : null);
/** Group by type as the till does, or by artist when there are artists to tell apart. */
const groupBy = ref<'type' | 'artist'>('type');
/**
 * Issues are only worth flagging on every row when stock is about to cross a
 * customs border: an event still to come in a country outside the home
 * country's customs union. Otherwise they wait under the Customs issues filter.
 */
const borderAhead = computed(() => {
  const home = currentAccount.value?.profile.artist.countryOfOrigin;
  return visibleEvents.value.some((e) => !e.deletedAt && e.status !== 'closed' && !eventIsOver(e) && crossesCustomsBorder(home, e.venue?.country));
});

const filtered = computed(() => {
  const q = search.value.trim().toLowerCase();
  let list = allProducts.value;
  if (q) list = list.filter((p) => [p.title, p.sku, p.type, ...(p.tags ?? []), ...p.variants.flatMap((v) => [v.name, v.sku, ...(v.tags ?? [])])].filter(Boolean).join(' ').toLowerCase().includes(q));
  if (filter.value === 'low' && activeEventId.value) list = list.filter((p) => lowRows(p).length > 0);
  if (filter.value === 'customs') list = list.filter((p) => customsIssues(p).length > 0);
  if (filter.value === 'notForSale') list = list.filter((p) => !p.forSale);
  if (filter.value === 'unlisted') list = list.filter((p) => p.unlisted);
  return list;
});

/** The low-stock list as a restock CSV. */
function exportRestockCsv(): void {
  const rows = [['Product', 'Variant', 'Type', 'SKU', 'Left']];
  for (const p of filtered.value) for (const r of lowRows(p)) rows.push([p.title, r.variant, p.type ?? '', p.sku ?? '', String(r.left)]);
  const csv = rows.map((r) => r.map(csvCell).join(',')).join('\r\n');
  void saveFile(`restock_${localIsoDay()}.csv`, csv, 'text/csv;charset=utf-8');
}

// ── Merge: fold plain products into one product with a variant each ─────────
// Only variant-less products qualify: each becomes one variant of the merged
// product, and its sales history re-attaches to that variant.
const merging = ref(false);
const mergeSel = ref<Set<string>>(new Set());
const mergePrimary = ref('');
const mergeTitle = ref('');
const mergeNames = ref<Record<string, string>>({});
const mergeCandidates = computed(() => allProducts.value.filter((p) => p.variants.length === 0));
const mergeSelected = computed(() => mergeCandidates.value.filter((p) => mergeSel.value.has(p.id)));
function openMerge(): void {
  mergeSel.value = new Set();
  mergePrimary.value = '';
  mergeTitle.value = '';
  mergeNames.value = {};
  merging.value = true;
}
function toggleMerge(pid: string): void {
  const s = new Set(mergeSel.value);
  if (s.has(pid)) s.delete(pid);
  else s.add(pid);
  mergeSel.value = s;
  const sel = mergeSelected.value;
  if (!mergePrimary.value || !s.has(mergePrimary.value)) mergePrimary.value = sel[0]?.id ?? '';
  const primary = sel.find((p) => p.id === mergePrimary.value);
  if (!mergeTitle.value.trim() && primary) mergeTitle.value = primary.title;
  for (const p of sel) if (!(p.id in mergeNames.value)) mergeNames.value[p.id] = p.title || '(untitled)';
}
async function runMerge(): Promise<void> {
  const sel = mergeSelected.value;
  if (sel.length < 2) return;
  const primary = sel.find((p) => p.id === mergePrimary.value) ?? sel[0]!;
  const title = mergeTitle.value.trim() || primary.title;
  const ok = await shellConfirm(`Fold ${sel.length} products into "${title}", one variant each? Their sales history moves with them. This cannot be undone.`, 'Merge products?');
  if (!ok) return;
  const variants: Variant[] = [];
  const sources: MergeSource[] = [];
  for (const p of sel) {
    const vid = crypto.randomUUID();
    const label = (mergeNames.value[p.id] || p.title || '(untitled)').trim();
    variants.push({ id: vid, name: label, sku: p.sku, price: p.price, cost: p.cost, weightG: p.weightG, imageId: p.imageId, tags: p.tags });
    sources.push({ fromKey: p.id, toPid: primary.id, toVid: vid, title, variantLabel: label });
  }
  const merged: Product = { ...primary, title, variants, updatedAt: Date.now() };
  const merge: ProductMerge = { id: crypto.randomUUID(), intoId: primary.id, sources, updatedAt: Date.now() };
  try {
    await mergeProducts(merged, merge, sel.filter((p) => p.id !== primary.id).map((p) => p.id));
    merging.value = false;
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Could not merge those products.';
  }
}

// ── Reorder: the global sortOrder drives the till grid ──────────────────────
const reordering = ref(false);
/** The catalogue with one product moved a place up or down, or null when it is already at that end. */
function reordered(pid: string, dir: -1 | 1): Product[] | null {
  const list = [...allProducts.value];
  const i = list.findIndex((p) => p.id === pid);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= list.length) return null;
  const [moved] = list.splice(i, 1);
  list.splice(j, 0, moved!);
  return list;
}
/** Renumbers to match the list; only products whose position changed are written. */
async function writeOrder(list: Product[]): Promise<void> {
  for (const [k, p] of list.entries()) if (p.sortOrder !== k) await upsertProduct({ ...p, sortOrder: k });
}
// One move at a time: a second tap while the first was still writing started
// a second renumbering from a half-written list, and the two interleaved.
const moving = useAsyncAction(
  async (pid: string, dir: -1 | 1) => {
    const list = reordered(pid, dir);
    if (list) await writeOrder(list);
  },
  { fallback: 'Could not save the new order.', onError: (message) => (error.value = message) },
);
const move = moving.run;

const OWN_STOCK = 'Own stock';
/** Grouped by type, matching the till - or by artist, with the store's own stock as one group. */
const groups = computed(() => {
  const map = new Map<string, Product[]>();
  const byArtist = groupBy.value === 'artist' && consignmentOn.value;
  for (const p of filtered.value) {
    const key = byArtist ? (p.consignorId ? artistName(p) : OWN_STOCK) : p.type?.trim() || 'Other';
    (map.get(key) ?? map.set(key, []).get(key)!).push(p);
  }
  // Own stock first when grouped by artist: it is the one group that is not an artist.
  return [...map.entries()]
    .sort((a, b) => (byArtist && (a[0] === OWN_STOCK || b[0] === OWN_STOCK) ? (a[0] === OWN_STOCK ? -1 : 1) : a[0].localeCompare(b[0])))
    .map(([type, products]) => ({ type, products }));
});
const types = computed(() => [...new Set(['Art Print', 'Purse', ...allProducts.value.map((p) => p.type).filter((t): t is string => !!t)])].sort());

const onHandOf = (p: Product): number => (p.variants.length ? p.variants.reduce((s, v) => s + inStockFor(p.id, v.id), 0) : inStockFor(p.id, ''));
/** Free stock of the counted sizes: an item nobody counted yet is unknown, never "oversold". */
const freeOf = (p: Product): number => {
  const keys = p.variants.length ? p.variants.map((v) => v.id) : [''];
  return keys.filter((vid) => countedAt(p.id, vid) > 0).reduce((s, vid) => s + freeFor(p.id, vid), 0);
};

// ── Sales: the row's lifetime count and the editor's table (more under Analytics) ──
const lastCon = computed(() => productSales.value.lastEvent);
const lastConName = computed(() => (lastCon.value ? [lastCon.value.name, editionLabelOf(lastCon.value)].filter(Boolean).join(' ') : ''));
/** Every key a product's sales are filed under: itself (sales before it had variants) and each variant. */
const salesKeysOf = (p: Product): string[] => [`${p.id}:`, ...p.variants.map((v) => `${p.id}:${v.id}`)];
const soldOf = (p: Product): number => sumTallies(productSales.value.byKey.all, salesKeysOf(p)).units;

// Customs wants title + year for art prints.

// ── Editor ──────────────────────────────────────────────────────────────────
interface VariantForm extends Variant {
  onHand: number;
  newImage?: File;
  previewUrl?: string;
  removeImage?: boolean;
  /** The tags row is open: it shows by itself once the variant has a tag. */
  showTags?: boolean;
}
const editing = ref(false);
const editId = ref<string | null>(null);
const imageFile = ref<File | null>(null);
const imagePreview = ref<string | null>(null);
const removeImage = ref(false);
/** Set while duplicating: the source product, so its photo carries over without a real `existing` row. */
const duplicateFrom = ref<Product | null>(null);
const form = reactive({
  title: '',
  sku: '',
  type: '',
  price: '',
  priceNote: '',
  weightG: '',
  tariffNo: '',
  originCountry: '',
  year: '',
  material: '',
  taxClass: 'standard' as 'standard' | 'reduced',
  forSale: true,
  unlisted: false,
  onHand: 0,
  variants: [] as VariantForm[],
  /** Tags the whole product carries; a variant's own are on the variant. */
  tags: [] as string[],
  /** The artist this is consigned by; '' = the store's own stock. */
  consignorId: '',
});
const existing = computed(() => (editId.value ? allProducts.value.find((p) => p.id === editId.value) : undefined));
const PERIODS: SalesPeriod[] = ['last', 'year', 'all'];
/** The editor's sales table: one row per variant, then the product as a whole. */
const salesRows = computed(() => {
  const p = existing.value;
  if (!p) return [];
  const byKey = productSales.value.byKey;
  const row = (key: string, label: string, keys: string[], total = false) => ({ key, label, total, tallies: Object.fromEntries(PERIODS.map((per) => [per, sumTallies(byKey[per], keys)])) as Record<SalesPeriod, SalesTally> });
  const variants = p.variants.map((v) => row(v.id, v.name || '(unnamed)', [`${p.id}:${v.id}`]));
  return p.variants.length ? [...variants, row('total', 'Total', salesKeysOf(p), true)] : [row('total', 'Total', salesKeysOf(p), true)];
});
/**
 * An item a linked artist shares from their own catalogue is the server's to
 * write: the artist owns it, so the store cannot hand it to someone else here.
 * Imported copies and tagged products are the store's and can be retagged.
 */
const sharedByArtist = computed(() => Boolean(existing.value?.consignorProductId && existing.value.consignorProductId === existing.value.id));
/** The picker needs the module's list; a product tagged with an artist no longer in it (archived, module off) is shown, not edited. */
/** The picked artist's name; falls back to the name kept on the product when the module cannot say. */
const formArtist = computed(() => artistName({ consignorId: form.consignorId, consignorName: existing.value?.consignorName }));
const canPickArtist = computed(() => consignmentOn.value && artists.value.length > 0 && !sharedByArtist.value && (!form.consignorId || artists.value.some((a) => a.id === form.consignorId)));
const hasPhoto = computed(() => Boolean(imagePreview.value || ((existing.value?.imageId || duplicateFrom.value?.imageId) && !removeImage.value)));

function resetForm(p?: Product): void {
  if (imagePreview.value) URL.revokeObjectURL(imagePreview.value);
  for (const v of form.variants) if (v.previewUrl) URL.revokeObjectURL(v.previewUrl);
  imageFile.value = null;
  imagePreview.value = null;
  removeImage.value = false;
  duplicateFrom.value = null;
  Object.assign(form, {
    title: p?.title ?? '',
    sku: p?.sku ?? '',
    type: p?.type ?? '',
    price: p ? String(p.price ?? '') : '',
    priceNote: p?.priceNote ?? '',
    weightG: p?.weightG != null ? String(p.weightG) : '',
    tariffNo: p?.tariffNo ?? '',
    originCountry: p?.originCountry ?? '',
    year: p?.year != null ? String(p.year) : '',
    material: p?.material ?? '',
    taxClass: p?.taxClass ?? 'standard',
    forSale: p?.forSale ?? true,
    unlisted: p?.unlisted ?? false,
    onHand: p ? inStockFor(p.id, '') : 0,
    variants: (p?.variants ?? []).map((v) => ({ ...v, onHand: inStockFor(p!.id, v.id) })),
    tags: [...(p?.tags ?? [])],
    consignorId: p?.consignorId ?? '',
  });
}
function openNew(): void {
  editId.value = null;
  resetForm();
  error.value = null;
  editing.value = true;
}
function openEdit(p: Product): void {
  editId.value = p.id;
  // Its sales table counts in the base currency; sales elsewhere may need the day's rate.
  void refreshSalesRates();
  resetForm(p);
  error.value = null;
  editing.value = true;
}
/** Prefills a new product from an existing one - own id, own (zero) stock, own SKU to fill in. */
function duplicate(p: Product): void {
  editId.value = null;
  resetForm(p);
  duplicateFrom.value = p;
  form.title = `${p.title} (copy)`;
  form.sku = '';
  form.onHand = 0;
  form.variants = form.variants.map((v) => ({ ...v, id: crypto.randomUUID(), sku: '', onHand: 0 }));
  error.value = null;
  editing.value = true;
}
onUnmounted(() => resetForm());

/**
 * "New item for Lotte" on the consignment module's items page lands here as
 * ?new=1&consignor=<id>: the editor opens with the artist already picked.
 * The query is dropped so a reload does not open a second new product.
 */
const route = useRoute();
const router = useRouter();
onMounted(() => {
  if (route.query.new !== '1' || !canEdit.value) return;
  openNew();
  if (typeof route.query.consignor === 'string') form.consignorId = route.query.consignor;
  void router.replace({ query: {} });
});

async function pickImage(e: Event): Promise<void> {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  const problem = await checkPickedFile('pickedImage', file);
  if (problem) {
    error.value = problem;
    return;
  }
  if (imagePreview.value) URL.revokeObjectURL(imagePreview.value);
  imageFile.value = file;
  removeImage.value = false;
  imagePreview.value = URL.createObjectURL(file);
}
function dropImage(): void {
  if (imagePreview.value) URL.revokeObjectURL(imagePreview.value);
  imageFile.value = null;
  imagePreview.value = null;
  removeImage.value = true;
}
function addVariant(): void {
  form.variants.push({ id: crypto.randomUUID(), name: '', onHand: 0 });
}

// ── Tags ────────────────────────────────────────────────────────────────────
// A name the account's tag groups recognise fills its tag in as it is typed -
// "A3" becomes a Large print - where it can be seen and taken off again. Only
// ever added: a tag set or removed by hand is not second-guessed on each save.
const managingTags = ref(false);
const tagOptions = computed(() => knownTags(tagGroups.value, allProducts.value, allDiscounts.value));
const withTags = (have: string[] | undefined, add: string[]): string[] => cleanTags([...(have ?? []), ...add]) ?? [];
function tagVariant(v: VariantForm): void {
  const add = suggestTags(tagGroups.value, form.type, v.name, 'variant').filter((t) => !form.tags.includes(t));
  if (add.length) v.tags = withTags(v.tags, add);
}
function tagProduct(): void {
  form.tags = withTags(form.tags, suggestTags(tagGroups.value, form.type, form.title, 'title'));
}
/** A group can be for some types only, so a new type can make the names mean something. */
function tagAll(): void {
  tagProduct();
  form.variants.forEach(tagVariant);
}
async function pickVariantImage(v: VariantForm, e: Event): Promise<void> {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  const problem = await checkPickedFile('pickedImage', file);
  if (problem) {
    error.value = problem;
    return;
  }
  if (v.previewUrl) URL.revokeObjectURL(v.previewUrl);
  v.newImage = file;
  v.previewUrl = URL.createObjectURL(file);
  v.removeImage = false;
}
function dropVariantImage(v: VariantForm): void {
  if (v.previewUrl) URL.revokeObjectURL(v.previewUrl);
  v.newImage = undefined;
  v.previewUrl = undefined;
  v.removeImage = true;
}
function removeVariant(i: number): void {
  const v = form.variants[i];
  if (v?.previewUrl) URL.revokeObjectURL(v.previewUrl);
  form.variants.splice(i, 1);
}

const num = (s: string | number | undefined): number | undefined => {
  const n = typeof s === 'number' ? s : parseFloat(String(s ?? ''));
  return Number.isFinite(n) ? n : undefined;
};

/** Every image id a product carries, on itself and on its variants. */
const imageIdsOf = (p: Product | undefined): string[] => (p ? [p.imageId, ...(p.variants ?? []).map((v) => v.imageId)].filter((id): id is string => Boolean(id)) : []);

/**
 * Deletes the given images unless something in the catalogue still points
 * at them - a duplicated product shares its original's photo, and a product
 * turned into variants copies its photo onto each of them.
 */
async function dropUnusedImages(ids: string[]): Promise<void> {
  const used = new Set(allProducts.value.flatMap(imageIdsOf));
  for (const id of new Set(ids)) if (!used.has(id)) await deleteImage(id).catch(() => {});
}

/**
 * The artist fields as the form leaves them. Own stock carries none; a
 * retagged product keeps the name on itself for the till and labels (they
 * work offline) and loses the link to the copy it was imported from, which
 * belonged to the previous artist.
 */
function consignorFields(prior: Product | undefined): Pick<Product, 'consignorId' | 'consignorName' | 'consignorProductId'> {
  const id = form.consignorId;
  if (!id) return { consignorId: undefined, consignorName: undefined, consignorProductId: undefined };
  const unchanged = prior?.consignorId === id;
  return {
    consignorId: id,
    consignorName: artists.value.find((a) => a.id === id)?.name ?? (unchanged ? prior?.consignorName : undefined),
    consignorProductId: unchanged ? prior?.consignorProductId : undefined,
  };
}

async function save(): Promise<void> {
  if (!form.title.trim()) {
    error.value = 'Give the product a title before saving.';
    return;
  }
  error.value = null;
  const prior = existing.value;
  const productId = editId.value ?? crypto.randomUUID();
  try {
    let imageId = removeImage.value ? undefined : (prior?.imageId ?? duplicateFrom.value?.imageId);
    if (imageFile.value) imageId = await saveProductImage(productId, imageFile.value);

    const variants: Variant[] = [];
    for (const { onHand: _o, newImage, previewUrl: _p, removeImage: rm, showTags: _s, ...v } of form.variants) {
      variants.push({
        ...v,
        name: v.name.trim(),
        sku: v.sku?.trim() || undefined,
        material: v.material?.trim() || undefined,
        price: num(v.price),
        tags: cleanTags(v.tags),
        imageId: rm ? undefined : newImage ? await saveProductImage(productId, newImage) : v.imageId,
      });
    }
    const product: Product = {
      ...prior,
      id: productId,
      title: form.title.trim(),
      sku: form.sku.trim() || undefined,
      type: form.type.trim() || undefined,
      forSale: form.forSale,
      unlisted: form.unlisted,
      price: num(form.price) ?? 0,
      priceNote: form.priceNote.trim() || undefined,
      weightG: num(form.weightG),
      tariffNo: form.tariffNo.trim() || undefined,
      originCountry: form.originCountry.trim() || undefined,
      year: form.year ? parseInt(form.year, 10) || undefined : undefined,
      material: form.material.trim() || undefined,
      // Standard is the default, so only "reduced" is stored.
      taxClass: form.taxClass === 'reduced' ? 'reduced' : undefined,
      variants,
      tags: cleanTags(form.tags),
      imageId,
      sortOrder: prior?.sortOrder ?? allProducts.value.length,
      updatedAt: Date.now(),
      ...consignorFields(prior),
    };
    await upsertProduct(product);
    // Photos this save replaced or removed would otherwise sit in the database forever.
    await dropUnusedImages(imageIdsOf(prior));

    // Stock is written only where it changed, so a plain title edit stays one op.
    if (variants.length) {
      for (const v of form.variants) if (v.onHand !== inStockFor(productId, v.id)) await setOnHand(productId, v.id, v.onHand);
    } else if (form.onHand !== inStockFor(productId, '')) {
      await setOnHand(productId, '', form.onHand);
    }
    editing.value = false;
  } catch (err) {
    error.value = errorText(err, 'Could not save that product.');
  }
}

async function remove(product: Product): Promise<void> {
  const ok = await shellConfirm(`Remove "${product.title}" from the catalogue? Past sales of it stay in History.`, 'Remove this product');
  if (!ok) return;
  try {
    await deleteProduct(product.id);
    await dropUnusedImages(imageIdsOf(product));
    if (editId.value === product.id) editing.value = false;
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Could not remove that product.';
  }
}
</script>

<template>
  <section class="page catalog">
    <!-- .tools holds the search/filter/secondary-action row; the primary
         "New X" button is its own sibling here, same as every other list
         page (Events, ...) - so it stays put beside the title instead of
         being dragged onto .tools's own wrapped row on a phone (that row is
         forced full-width by the search input inside it; a button along for
         that ride would move every time the row's other contents change). -->
    <header>
      <h1>Products</h1>
      <div class="tools">
        <input v-model="search" type="search" placeholder="Search products…" aria-label="Search products" />
        <!-- The select itself stays the real control at every width (native
             popups read better than anything we'd build) - on a phone its
             own text just goes transparent behind an icon glyph and a dot
             for "something other than All products is picked", since there's
             no room here to spell that out. -->
        <div class="filterwrap" :class="{ active: filter !== 'all' }">
          <Icon name="filter" :size="16" />
          <select v-model="filter" aria-label="Show">
            <option value="all">All products</option>
            <option value="low" :disabled="!activeEventId">Low stock at the event</option>
            <option v-if="customsOn" value="customs">Customs issues</option>
            <option value="notForSale">Not for sale</option>
            <option value="unlisted">Left off lists</option>
          </select>
        </div>
        <!-- Only once there is an artist to tell apart from own stock; a store with no consigned work never sees it. -->
        <div v-if="consignmentOn && anyConsigned" class="filterwrap" :class="{ active: groupBy !== 'type' }">
          <Icon name="users" :size="16" />
          <select v-model="groupBy" aria-label="Group by">
            <option value="type">By type</option>
            <option value="artist">By artist</option>
          </select>
        </div>
        <button v-if="canEdit && mergeCandidates.length > 1" type="button" class="quiet" aria-label="Merge products" @click="openMerge"><Icon name="layers" :size="14" /> <span class="label">Merge</span></button>
        <button v-if="canEdit && allProducts.length" type="button" class="quiet" aria-label="Tags" @click="managingTags = true"><Icon name="tag" :size="14" /> <span class="label">Tags</span></button>
        <button v-if="canEdit && allProducts.length > 1" type="button" class="quiet" aria-label="Reorder products" @click="reordering = true"><Icon name="list-ordered" :size="14" /> <span class="label">Reorder</span></button>
      </div>
      <button v-if="canEdit" type="button" class="primary" @click="openNew"><Icon name="plus" :size="16" /> New product</button>
    </header>

    <p v-if="error && !editing" class="error" role="alert">{{ error }}</p>

    <!-- Only exists when there's a left side to it - Merge/Reorder moved into
         the header's own tools row, so this no longer needs to render just
         to hold two buttons flush right with nothing beside them. -->
    <div v-if="lowOnly && activeEventId" class="toolbar">
      <label class="inline thr">≤ <input v-model="lowThreshold" type="number" min="0" inputmode="numeric" aria-label="Threshold" /> left</label>
      <button type="button" class="quiet" :disabled="!filtered.length" @click="exportRestockCsv"><Icon name="download" :size="14" /> Restock CSV</button>
    </div>
    <p v-if="!activeEventId" class="hint">No active event - open one under Events to see what is running low there.</p>
    <p v-if="filter === 'customs'" class="hint">These would be left off or mis-weighed on customs documents. Set the tariff no., weight and origin under each product's Customs details.</p>

    <p v-if="!filtered.length" class="empty">{{ search || filter !== 'all' ? 'Nothing matches.' : 'No products yet.' }}</p>

    <section v-for="group in groups" :key="group.type" class="group">
      <h2><span class="swatch" :style="{ background: typeColor(group.type) }"></span><span :style="{ color: typeColor(group.type) }">{{ group.type }}</span><small>{{ group.products.length }}</small></h2>
      <ul>
        <li v-for="p in group.products" :key="p.id">
          <button type="button" class="row" @click="canEdit ? openEdit(p) : undefined">
            <ProductThumb :image-id="p.imageId" :alt="p.title" :size="40" />
            <span class="main">
              <span class="title">{{ p.title || '(untitled)' }} <em v-if="consignmentOn && p.consignorId && groupBy !== 'artist'" class="artist" :title="`Consigned by ${artistName(p)}`">{{ artistName(p) }}</em><em v-if="!p.forSale">not for sale</em><em v-if="p.unlisted">off lists</em><em v-if="customsOn && (borderAhead || filter === 'customs') && customsIssues(p).length" class="issue">{{ customsIssues(p).join(' · ') }}</em></span>
              <span class="sub">{{ p.sku }}<template v-if="p.sku && p.variants.length"> · </template><template v-if="p.variants.length">{{ p.variants.length }} variant{{ p.variants.length === 1 ? '' : 's' }}</template></span>
            </span>
            <span class="side">
              <strong>{{ fmtPrice(p.price, currency) }}</strong>
              <span class="sub" :class="{ bad: freeOf(p) < 0 }" :title="freeOf(p) < 0 ? 'Oversold: more claimed or sold than counted in' : undefined">{{ onHandOf(p) }} on hand · {{ soldOf(p) }} sold</span>
            </span>
          </button>
        </li>
      </ul>
    </section>

    <ModalShell v-if="merging" title="Merge products" @close="merging = false">
      <div class="form">
        <p class="hint">Combine plain products into one product with a variant each - keychain designs into "Keychain", say. Sales history re-attaches to the variants; nothing is lost.</p>
        <fieldset class="variants">
          <legend>Products to fold together</legend>
          <div class="picks">
            <label v-for="p in mergeCandidates" :key="p.id" class="inline"><input type="checkbox" :checked="mergeSel.has(p.id)" @change="toggleMerge(p.id)" /> <span>{{ p.title || '(untitled)' }}</span><small v-if="p.type" :style="{ color: typeColor(p.type) }">{{ p.type }}</small></label>
          </div>
        </fieldset>
        <template v-if="mergeSelected.length >= 2">
          <div class="two">
            <label>
              <span>Keep as container</span>
              <select v-model="mergePrimary"><option v-for="p in mergeSelected" :key="p.id" :value="p.id">{{ p.title || '(untitled)' }}</option></select>
              <small>Its photo, SKU and type carry over; the others are removed.</small>
            </label>
            <label><span>Merged title</span><input v-model="mergeTitle" type="text" /></label>
          </div>
          <fieldset class="variants">
            <legend>Variant names</legend>
            <div v-for="p in mergeSelected" :key="p.id" class="mrow">
              <span class="main"><span class="title">{{ p.title || '(untitled)' }}</span><small>{{ soldTotal(p.id, '') }} sold</small></span>
              <input v-model="mergeNames[p.id]" type="text" aria-label="Variant name" />
            </div>
          </fieldset>
        </template>
      </div>
      <template #footer>
        <div class="actions"><span class="spacer"></span><button type="button" @click="merging = false">Cancel</button><button type="button" class="primary" :disabled="mergeSelected.length < 2" @click="runMerge">Merge {{ mergeSelected.length || '' }}</button></div>
      </template>
    </ModalShell>

    <ModalShell v-if="reordering" title="Reorder products" @close="reordering = false">
      <p class="hint">This order is used by the till and the catalogue. Changes sync to every device.</p>
      <ul class="reorder">
        <li v-for="(p, i) in allProducts" :key="p.id">
          <ProductThumb :image-id="p.imageId" :alt="p.title" :size="32" />
          <span class="main"><span class="title">{{ p.title || '(untitled)' }}</span><small v-if="p.type" :style="{ color: typeColor(p.type) }">{{ p.type }}</small></span>
          <button type="button" class="quiet" :disabled="i === 0" :aria-busy="moving.busy.value || undefined" aria-label="Move up" @click="move(p.id, -1)"><Icon name="arrow-up" :size="14" /></button>
          <button type="button" class="quiet" :disabled="i === allProducts.length - 1" :aria-busy="moving.busy.value || undefined" aria-label="Move down" @click="move(p.id, 1)"><Icon name="arrow-down" :size="14" /></button>
        </li>
      </ul>
    </ModalShell>

    <ModalShell v-if="editing" :title="editId ? 'Edit product' : 'New product'" wide @close="editing = false">
      <div class="form">
        <p v-if="error" class="error" role="alert">{{ error }}</p>
        <div class="photo">
          <div class="frame">
            <img v-if="imagePreview" :src="imagePreview" alt="" />
            <ProductThumb v-else-if="hasPhoto" :image-id="existing?.imageId || duplicateFrom?.imageId" :alt="form.title || 'Product'" :size="80" />
            <Icon v-else name="package" :size="28" />
          </div>
          <div class="photo-actions">
            <!-- capture opens the camera directly on a phone; desktops ignore it -->
            <label class="btn"><Icon name="scan" :size="14" /> Take photo<input type="file" accept="image/*" capture="environment" hidden @change="pickImage" /></label>
            <label class="btn"><Icon name="upload" :size="14" /> {{ hasPhoto ? 'Replace photo' : 'Add photo' }}<input type="file" accept="image/*" hidden @change="pickImage" /></label>
            <button v-if="hasPhoto" type="button" class="quiet danger" @click="dropImage">Remove</button>
          </div>
        </div>

        <label><span>Title</span><input v-model="form.title" type="text" required @change="tagProduct" /></label>
        <div class="two">
          <label><span>SKU</span><span class="withbtn"><input v-model="form.sku" type="text" /><button type="button" class="quiet gen" title="Generate a SKU" @click="form.sku = generateSku()"><Icon name="sparkles" :size="14" /></button></span></label>
          <label>
            <span>Type</span>
            <input v-model="form.type" type="text" list="zfy-type-suggestions" placeholder="Art Print" @change="tagAll" />
            <datalist id="zfy-type-suggestions"><option v-for="t in types" :key="t" :value="t" /></datalist>
          </label>
        </div>
        <div class="three">
          <label><span>Price ({{ currency }})</span><input v-model="form.price" type="number" step="0.05" min="0" inputmode="decimal" /></label>
          <label><span>Weight (g)</span><input v-model="form.weightG" type="number" min="0" inputmode="numeric" /></label>
          <label v-if="!form.variants.length"><span>On hand</span><input v-model.number="form.onHand" type="number" min="0" inputmode="numeric" /></label>
        </div>
        <div class="field">
          <span>Tags</span>
          <TagChips v-model="form.tags" :options="tagOptions" label="Add a tag to the product" />
          <small class="hint">What kind of item this is, for discounts across products - "Deskmat", say. {{ form.variants.length ? 'These apply to every variant; a size goes on the variant itself.' : '' }}</small>
        </div>
        <label><span>Price note</span><input v-model="form.priceNote" type="text" placeholder="Shown on the price sheet, e.g. “signed”" /></label>
        <label>
          <span>VAT rate</span>
          <select v-model="form.taxClass">
            <option value="standard">Standard</option>
            <option value="reduced">Reduced (e.g. books, some original art)</option>
          </select>
          <small class="hint">The actual rate follows each event's country - see Settings → VAT.</small>
        </label>

        <label v-if="canPickArtist">
          <span>Artist</span>
          <select v-model="form.consignorId">
            <option value="">Your own stock</option>
            <option v-for="a in artists" :key="a.id" :value="a.id">{{ a.name }}</option>
          </select>
          <small class="hint">{{ form.consignorId ? `Sold on ${formArtist}'s behalf - the sale is split with them on the Statement.` : 'Pick an artist when you sell this on their behalf.' }}</small>
        </label>
        <p v-else-if="form.consignorId" class="consigned">
          <Icon name="users" :size="14" />
          <span>Consigned by <strong>{{ formArtist }}</strong><template v-if="sharedByArtist"> - shared from their own catalogue, so they manage it</template></span>
          <router-link v-if="artistItemsLink(form.consignorId)" :to="artistItemsLink(form.consignorId)!">Their items</router-link>
        </p>

        <section v-if="existing" class="sales" aria-label="Sales">
          <table>
            <thead>
              <tr>
                <th>Sold</th>
                <th class="num">{{ lastConName ? `Last con · ${lastConName}` : 'Last con' }}</th>
                <th class="num">{{ productSales.year }}</th>
                <th class="num">All time</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in salesRows" :key="row.key" :class="{ total: row.total }">
                <td>{{ row.label }}</td>
                <td v-for="per in PERIODS" :key="per" class="num">
                  <template v-if="!(per === 'last' && !lastCon)"><strong>{{ row.tallies[per].units }}</strong><small v-if="fmtRevenue(row.tallies[per])">{{ fmtRevenue(row.tallies[per]) }}</small></template>
                  <template v-else>-</template>
                </td>
              </tr>
            </tbody>
          </table>
          <router-link :to="{ name: 'analytics', query: { q: existing.title } }" class="more">More in Analytics</router-link>
        </section>

        <details v-if="customsOn" class="customs" :open="Boolean(form.tariffNo || form.originCountry || form.year || form.material)">
          <summary>Customs details</summary>
          <p class="hint">Only needed for paperwork when crossing a border with stock.</p>
          <div class="two">
            <label><span>Tariff no. (HS code)</span><TypeaheadPicker v-model="form.tariffNo" :options="HS_OPTIONS" placeholder="4911.91.00 or “stickers”" /><small v-if="hsHint">{{ hsHint }}</small></label>
            <label><span>{{ isArtwork(form.type) ? 'Artist country' : 'Origin country' }}</span><CountryPicker v-model="form.originCountry" store="code" placeholder="CH" /></label>
          </div>
          <label v-if="isArtwork(form.type)">
            <span>Year produced</span>
            <input v-model="form.year" type="number" inputmode="numeric" placeholder="2024" />
            <small>Listed on customs documents as “{{ form.title || 'Title' }}{{ form.year ? ` (${form.year})` : '' }}”.</small>
          </label>
          <label v-if="!isArtwork(form.type)">
            <span>Material</span>
            <input v-model="form.material" type="text" placeholder="Polyester, 100%" />
            <small>Specific composition, not a category - “vegan leather” isn’t enough, say “polyester” or “PU”; for enamel pins say whether it’s a precious metal, e.g. “zinc alloy, no precious metal”. Shown in its own Material column on customs documents.</small>
          </label>
        </details>

        <div class="toggles">
          <label class="inline"><input v-model="form.forSale" type="checkbox" /> <span>For sale</span></label>
          <label class="inline"><input v-model="form.unlisted" type="checkbox" /> <span>{{ customsOn ? 'Leave off price sheets, labels and customs papers' : 'Leave off price sheets and labels' }}</span></label>
        </div>

        <fieldset class="variants">
          <legend>Variants <button type="button" class="quiet add" @click="addVariant">+ Add variant</button></legend>
          <p v-if="!form.variants.length" class="hint">No variants - the product sells as-is.</p>
          <div v-for="(v, i) in form.variants" :key="v.id" class="variant">
            <label class="vphoto">
              <img v-if="v.previewUrl" :src="v.previewUrl" alt="" />
              <ProductThumb v-else-if="v.imageId && !v.removeImage" :image-id="v.imageId" :alt="v.name || 'Variant'" :size="40" />
              <span v-else class="ph"><Icon name="upload" :size="14" /></span>
              <input type="file" accept="image/*" hidden @change="pickVariantImage(v, $event)" />
              <button v-if="v.previewUrl || (v.imageId && !v.removeImage)" type="button" class="rm" aria-label="Remove photo" @click.prevent.stop="dropVariantImage(v)"><Icon name="x" :size="10" /></button>
            </label>
            <input v-model="v.name" type="text" placeholder="Name (A3)" aria-label="Variant name" @change="tagVariant(v)" />
            <span class="withbtn"><input v-model="v.sku" type="text" placeholder="SKU" aria-label="Variant SKU" /><button type="button" class="quiet gen" title="Generate a SKU" @click="v.sku = generateSku(v.name)"><Icon name="sparkles" :size="14" /></button></span>
            <input v-model="v.price" type="number" step="0.05" min="0" placeholder="Price" aria-label="Variant price" inputmode="decimal" />
            <input v-model.number="v.onHand" type="number" min="0" placeholder="On hand" aria-label="On hand" inputmode="numeric" />
            <span class="vbtns">
              <label class="vunlisted" :title="`Leave ${v.name || 'this variant'} off price sheets and labels${customsOn ? ' and customs papers' : ''}`">
                <input v-model="v.unlisted" type="checkbox" :aria-label="`Leave ${v.name || 'this variant'} off price sheets and labels${customsOn ? ' and customs papers' : ''}`" />
              </label>
              <button type="button" class="quiet" :class="{ on: v.tags?.length }" title="Tag this variant" :aria-label="`Tag ${v.name || 'this variant'}`" :aria-expanded="Boolean(v.showTags || v.tags?.length)" @click="v.showTags = !v.showTags"><Icon name="tag" :size="12" /></button>
              <button v-if="customsOn && !isArtwork(form.type) && v.material === undefined" type="button" class="quiet" title="Override material for this variant" :aria-label="`Override material for ${v.name || 'this variant'}`" @click="v.material = ''"><Icon name="plus" :size="12" /></button>
              <button type="button" class="quiet" :aria-label="`Remove variant ${v.name || i + 1}`" @click="removeVariant(i)"><Icon name="x" :size="14" /></button>
            </span>
            <div v-if="v.showTags || v.tags?.length" class="vtags">
              <Icon name="tag" :size="12" />
              <TagChips v-model="v.tags" :options="tagOptions" :label="`Add a tag to ${v.name || 'this variant'}`" />
            </div>
            <div v-if="customsOn && v.material !== undefined" class="vmaterial">
              <input v-model="v.material" type="text" :placeholder="form.material || 'Material'" :aria-label="`Material override for ${v.name || 'this variant'}`" />
              <button type="button" class="quiet" title="Remove override - use the product's material" :aria-label="`Remove material override for ${v.name || 'this variant'}`" @click="v.material = undefined"><Icon name="x" :size="12" /></button>
            </div>
          </div>
          <p v-if="form.variants.length" class="hint">Leave a variant price blank to use the product price.</p>
        </fieldset>
      </div>
      <template #footer>
        <div class="actions">
          <button v-if="existing" type="button" class="danger" @click="remove(existing)">Remove</button>
          <button v-if="existing" type="button" class="quiet" @click="duplicate(existing)"><Icon name="copy" :size="14" /> Duplicate</button>
          <span class="spacer"></span>
          <button type="button" @click="editing = false">Cancel</button>
          <ZButton variant="primary" :action="save">Save</ZButton>
        </div>
      </template>
    </ModalShell>

    <TagsModal v-if="managingTags" @close="managingTags = false" />
  </section>
</template>

<style scoped>
.title em { font-style: normal; font-weight: 500; font-size: .68rem; color: var(--zfy-muted, #5a6472); background: var(--zfy-bg, #f1f4f6); border-radius: 4px; padding: .05rem .35rem; margin-left: .3rem; vertical-align: middle; }
.title em.issue { color: var(--zfy-danger, #c6512f); background: var(--zfy-signal-soft, #f6e5df); }
.title em.artist { color: var(--zfy-accent-ink, #0a5a4a); background: var(--zfy-accent-soft, #deeee9); }
.consigned { display: flex; align-items: center; gap: .45rem; flex-wrap: wrap; margin: 0; padding: .5rem .7rem; border-radius: 8px; background: var(--zfy-accent-soft, #deeee9); color: var(--zfy-accent-ink, #0a5a4a); font-size: .84rem; }
.consigned span { flex: 1; min-width: 12rem; }
.toolbar { display: flex; align-items: center; gap: .75rem; flex-wrap: wrap; }
.toolbar button { display: inline-flex; align-items: center; gap: .3rem; font-size: .8rem; min-height: 2.2rem; }
.thr input { width: 3.5rem; min-height: 2.2rem; padding: .1rem .4rem; }
.picks { display: grid; grid-template-columns: repeat(auto-fill, minmax(12rem, 1fr)); gap: .25rem; max-height: 14rem; overflow-y: auto; }
.picks small { margin-left: .3rem; font-size: .7rem; }
.mrow { display: grid; grid-template-columns: 1fr 12rem; gap: .5rem; align-items: center; }
.mrow .main { display: flex; flex-direction: column; min-width: 0; }
.mrow small { color: var(--zfy-muted, #5a6472); font-size: .72rem; }
.reorder { list-style: none; margin: .6rem 0 0; padding: 0; border: 1px solid var(--zfy-line, #d6dde4); border-radius: 10px; overflow: hidden; }
.reorder li { display: flex; align-items: center; gap: .6rem; padding: .4rem .6rem; }
.reorder li + li { border-top: 1px solid var(--zfy-line, #d6dde4); }
.reorder .main { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.reorder small { font-size: .7rem; }
.reorder button { min-height: 2.2rem; padding: .1rem .4rem; }
.group { display: flex; flex-direction: column; gap: .4rem; }
.group h2 { margin: 0; display: flex; align-items: center; gap: .5rem; font-size: .9rem; }
.group h2 small { color: var(--zfy-muted, #5a6472); font-weight: 400; }
.swatch { width: .35rem; height: 1rem; border-radius: 999px; }
.group ul { list-style: none; margin: 0; padding: 0; border: 1px solid var(--zfy-line, #d6dde4); border-radius: 12px; background: var(--zfy-surface, #fff); overflow: hidden; }
.group li + li { border-top: 1px solid var(--zfy-line, #d6dde4); }
.row { width: 100%; display: flex; align-items: center; gap: .75rem; padding: .6rem .9rem; text-align: left; border: 0; border-radius: 0; background: none; min-height: 3.5rem; }
.row:hover { background: var(--zfy-bg, #f1f4f6); }
.main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: .1rem; }
.title { font-weight: 600; font-size: .92rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sub { font-size: .76rem; color: var(--zfy-muted, #5a6472); }
.side { display: flex; flex-direction: column; align-items: flex-end; gap: .1rem; flex-shrink: 0; font-variant-numeric: tabular-nums; }
.bad { color: var(--zfy-danger, #c6512f); }
.sales { border: 1px solid var(--zfy-line, #d6dde4); border-radius: 10px; padding: .4rem .6rem; overflow-x: auto; }
.sales table { width: 100%; border-collapse: collapse; font-size: .82rem; }
.sales th, .sales td { padding: .3rem .4rem; text-align: left; vertical-align: top; }
.sales th { font-size: .7rem; font-weight: 600; color: var(--zfy-muted, #5a6472); text-transform: uppercase; letter-spacing: .04em; }
.sales .num { text-align: right; font-variant-numeric: tabular-nums; }
.sales td.num small { display: block; color: var(--zfy-muted, #5a6472); font-size: .72rem; }
.sales .more { display: inline-block; margin: .3rem .4rem .1rem; font-size: .78rem; color: var(--zfy-accent-ink, #0a5a4a); }
.sales tr.total td { border-top: 1px solid var(--zfy-line, #d6dde4); font-weight: 600; }

.form { display: flex; flex-direction: column; gap: .75rem; }
label { display: flex; flex-direction: column; gap: .25rem; font-size: .875rem; }
label small { color: var(--zfy-muted, #5a6472); font-size: .76rem; }
label.inline { flex-direction: row; align-items: center; gap: .4rem; }
.two { display: grid; grid-template-columns: 1fr 1fr; gap: .75rem; }
.three { display: grid; grid-template-columns: repeat(auto-fit, minmax(8rem, 1fr)); gap: .75rem; }
.photo { display: flex; align-items: center; gap: .8rem; }
.frame { width: 5rem; height: 5rem; border-radius: 12px; background: var(--zfy-bg, #f1f4f6); display: grid; place-items: center; overflow: hidden; color: var(--zfy-muted, #5a6472); flex-shrink: 0; }
.frame img { width: 100%; height: 100%; object-fit: cover; }
.photo-actions { display: flex; flex-direction: column; gap: .35rem; align-items: flex-start; }
.btn { display: inline-flex; flex-direction: row; align-items: center; gap: .35rem; cursor: pointer; min-height: 2.2rem; padding: .3rem .8rem; border: 1px solid var(--zfy-line, #d6dde4); border-radius: 8px; background: var(--zfy-surface, #fff); font-size: .82rem; font-weight: 500; }
.customs { border: 1px solid var(--zfy-line, #d6dde4); border-radius: 10px; padding: .6rem .8rem; display: flex; flex-direction: column; gap: .6rem; }
.customs summary { cursor: pointer; font-size: .875rem; font-weight: 600; }
.toggles { display: flex; gap: 1rem; flex-wrap: wrap; }
/* min-width: a fieldset is as wide as its content by default, which pushed the rows out of the sheet. */
.variants { border: 1px solid var(--zfy-line, #d6dde4); border-radius: 10px; padding: .6rem .8rem; display: flex; flex-direction: column; gap: .5rem; background: var(--zfy-bg, #f1f4f6); min-width: 0; }
.variants legend { font-size: .85rem; font-weight: 600; padding: 0 .3rem; display: flex; align-items: center; gap: .6rem; }
.add { color: var(--zfy-accent-ink, #0a5a4a); min-height: 2.2rem; padding: 0 .4rem; font-size: .78rem; }
.variant { display: grid; grid-template-columns: 2.5rem minmax(0, 1fr) 8rem 5.5rem 5rem auto; gap: .4rem; align-items: center; }
.variant > input { min-width: 0; }
.withbtn { display: flex; align-items: center; gap: .2rem; }
.withbtn input { flex: 1; min-width: 0; }
.gen { min-height: 2.2rem; padding: .2rem .4rem; color: var(--zfy-muted, #5a6472); }
.vbtns { display: flex; align-items: center; gap: .1rem; }
.vbtns button { min-height: 2.2rem; min-width: 2.2rem; padding: .2rem; color: var(--zfy-muted, #5a6472); }
.vbtns button.on { color: var(--zfy-accent-ink, #0a5a4a); }
.vunlisted { display: grid; place-items: center; min-height: 2.2rem; min-width: 2.2rem; cursor: pointer; }
.vunlisted input { margin: 0; cursor: pointer; }
/* grid-column: 1/-1 wraps this onto its own full-width row below the rest
   of that variant's fields, instead of adding a permanent 7th column every
   variant carries whether it needs an override or not. */
.vmaterial { grid-column: 1 / -1; display: flex; align-items: center; gap: .3rem; padding-left: 2.9rem; }
.vmaterial input { flex: 1; min-width: 0; }
.vtags { grid-column: 1 / -1; display: flex; align-items: center; gap: .4rem; padding-left: 2.9rem; color: var(--zfy-muted, #5a6472); }
.field { display: flex; flex-direction: column; gap: .25rem; font-size: .875rem; }
.field small { color: var(--zfy-muted, #5a6472); font-size: .76rem; }
.vmaterial button { min-height: 2.2rem; min-width: 2.2rem; padding: .2rem; color: var(--zfy-muted, #5a6472); }
.vphoto { position: relative; width: 2.5rem; height: 2.5rem; cursor: pointer; }
.vphoto img, .vphoto .ph { width: 2.5rem; height: 2.5rem; border-radius: 8px; object-fit: cover; }
.vphoto .ph { display: grid; place-items: center; background: var(--zfy-surface, #fff); border: 1px dashed var(--zfy-line, #d6dde4); color: var(--zfy-muted, #5a6472); }
.rm { position: absolute; top: -.35rem; right: -.35rem; width: 1.1rem; height: 1.1rem; min-height: 0; padding: 0; border-radius: 999px; display: grid; place-items: center; background: var(--zfy-danger, #c6512f); color: #fff; border: 0; }
.actions { display: flex; gap: .5rem; align-items: center; }
.spacer { flex: 1; }
.filterwrap { position: relative; display: inline-flex; align-items: center; }
.filterwrap .zfy-icon { position: absolute; left: .55rem; pointer-events: none; color: var(--zfy-muted, #5a6472); }
@media (min-width: 721px) {
  .filterwrap .zfy-icon { display: none; }
}
@media (max-width: 640px) {
  .variant { grid-template-columns: 2.5rem minmax(0, 1fr) auto; }
  /* SKU lives in a .withbtn span, not a bare input, so name it too. */
  .variant > input:nth-of-type(n + 2), .variant > .withbtn { grid-column: 2 / span 1; }
}
@media (max-width: 720px) {
  /* Merge/Reorder/filter go icon-only here - the same width the search
     input already claims the whole next row for (see styles.css), so
     there's no room left to also spell these three out in words. */
  .tools button .label { display: none; }
  .filterwrap .zfy-icon { left: 50%; transform: translateX(-50%); }
  .filterwrap select {
    appearance: none; -webkit-appearance: none;
    width: 2.4rem; min-height: 2.4rem; padding: 0; color: transparent;
  }
  /* Dot instead of the option text a phone has no room for - same "there's
     a filter/choice active" marker as the sync button's own .dot (App.vue). */
  .filterwrap.active::after {
    content: ''; position: absolute; top: .1rem; right: .1rem; width: .4rem; height: .4rem;
    border-radius: 50%; background: var(--zfy-accent); border: 1.5px solid var(--zfy-surface, #fff);
  }
}
</style>
