import { computed, reactive, ref } from 'vue';
import { farmHourly, fullCopyCost, pricePerGram, type CopyCost, type FilamentLink, type MaterialAccess } from '../electron/cost';
import { failureStats } from '../electron/stats';
import type { CatalogRow, Model, Plate, PrinterState, Session, Settings } from '../electron/shared';

/** The window's state, shared by its views: what the main process last sent, the catalogue, messages. */

export const api = window.printFarm;
/**
 * A plain copy for IPC. Anything read from `settings` is a Vue reactive proxy, which Electron
 * cannot send ("An object could not be cloned"); every object argument goes through this.
 */
export const plain = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export const settings = ref<Settings | null>(null);
export const session = ref<Session | null>(null);
export const states = reactive<Record<string, PrinterState>>({});
export const rows = ref<CatalogRow[]>([]);
export const busy = ref('');
/** What the main process is busy with (slicing), apart from what this window waits for. */
export const farmBusy = ref('');
export const error = ref('');
export const notice = ref('');
/** The plate or model shown in 3D, if any. */
export const preview = ref<{ kind: 'plate' | 'model'; id: string } | null>(null);

export const account = computed(() => session.value?.accountId ?? '');
export const models = computed<Model[]>(() => settings.value?.models[account.value] ?? []);
export const plates = computed<Plate[]>(() => settings.value?.plates[account.value] ?? []);
export const counts = computed<Record<string, number>>(() => settings.value?.counts[account.value] ?? {});
/** Sourcing's materials and the account's currency, as last read. */
export const access = ref<MaterialAccess | null>(null);
export const links = computed<Record<string, FilamentLink>>(() => settings.value?.filamentMaterials[account.value] ?? {});
/** What a gram of a filament costs now; null when that isn't known. */
export const perGram = (filament: string): number | null => pricePerGram(filament, links.value, access.value?.materials ?? []);
export const currency = computed(() => access.value?.currency ?? 'CHF');
export async function loadMaterials(): Promise<void> {
  access.value = await api.materials.list().catch((err: unknown) => ({ materials: [], currency: currency.value, note: err instanceof Error ? err.message : String(err) }));
}
/** Per linked item: its picture and the cost Zollify has now. */
export const itemInfo = ref<Record<string, { image?: string; cost?: number }>>({});
export async function loadItemInfo(): Promise<void> {
  itemInfo.value = await api.library.itemInfo().catch(() => itemInfo.value);
}
/** Failure rates over every plate kept. */
export const stats = computed(() => failureStats(settings.value?.history[account.value] ?? []));
/** An hour of printer time, the farm's average; null when no printer has a rate. */
export const hourly = computed(() => farmHourly(settings.value?.printers ?? []));
/** What one copy of a model costs: filament, printer time, and its share of failed prints. */
export const copyCostOf = (m: Model): CopyCost => fullCopyCost(m, perGram(m.filament), hourly.value, stats.value.byModel[m.id]?.rate ?? null);
export const rowByKey = computed(() => new Map(rows.value.map((r) => [r.key, r])));

/** "Poster · A3" for a stock key, the model's name for a model's own key. */
export function itemName(key: string): string {
  if (key.startsWith('model:')) return models.value.find((m) => m.id === key.slice(6))?.name ?? 'Model';
  const r = rowByKey.value.get(key);
  return r ? [r.title, r.variant].filter(Boolean).join(' · ') : key;
}

export async function guard<T>(what: string, fn: () => Promise<T>): Promise<T | undefined> {
  busy.value = what;
  error.value = '';
  try {
    return await fn();
  } catch (err) {
    error.value = (err instanceof Error ? err.message : String(err)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
    return undefined;
  } finally {
    busy.value = '';
  }
}

export async function save(patch: Partial<Settings>): Promise<void> {
  settings.value = await api.settings.set(plain(patch));
}

/** Changes one account-keyed map (models, counts...) for the signed-in account. */
export async function saveForAccount<K extends 'models' | 'counts' | 'itemTargets' | 'hidden' | 'order' | 'filamentMaterials'>(key: K, value: Settings[K][string]): Promise<void> {
  if (!settings.value) return;
  await save({ [key]: { ...settings.value[key], [account.value]: value } } as Partial<Settings>);
}

let noticeTimer: ReturnType<typeof setTimeout> | undefined;
export function say(text: string): void {
  notice.value = text;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => (notice.value = ''), 12_000);
}
