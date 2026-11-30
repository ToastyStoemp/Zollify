import { reactive } from 'vue';
import type { SaleLineDetail, SaleLineRef } from '@zollify/sdk';

/**
 * Who a sale line was for, asked of the module that added it.
 *
 * A sale is a bookkeeping record: kept for years, copied to every device and
 * never erased. So it holds no customer's name - only a `ref` to the module's
 * own record (a loyalty member, a workshop booking). The name is read here,
 * live, for the seller's screen, and is gone the moment the module erased the
 * person. Nothing in this file is ever written to disk.
 */

type Describe = (refs: { kind: string; id: string }[]) => Promise<Record<string, SaleLineDetail>>;

const describers = new Map<string, Describe>();
/** What was learnt this session, by `module kind id`. Reactive, so a list that shows names follows it. */
const known = reactive(new Map<string, { detail: SaleLineDetail | null; at: number }>());
/** An answer is asked again after this long, so an erased person does not linger on an open screen. */
const FRESH_MS = 5 * 60_000;

const keyOf = (ref: SaleLineRef): string => `${ref.moduleId} ${ref.kind} ${ref.id}`;
const isFresh = (ref: SaleLineRef, now: number): boolean => now - (known.get(keyOf(ref))?.at ?? -Infinity) < FRESH_MS;

/** A module says it can describe its own lines. One describer per module. */
export function registerLineDescriber(moduleId: string, describe: Describe): () => void {
  describers.set(moduleId, describe);
  return () => {
    if (describers.get(moduleId) === describe) describers.delete(moduleId);
  };
}

/** Asks one module about its refs; a module that fails or is offline simply says nothing. */
async function askModule(moduleId: string, refs: SaleLineRef[], now: number): Promise<void> {
  const describe = describers.get(moduleId);
  if (!describe) return;
  const answers = await describe(refs.map((r) => ({ kind: r.kind, id: r.id }))).catch(() => null);
  // No answer at all (offline): keep what was known rather than blanking it.
  if (!answers) return;
  for (const ref of refs) known.set(keyOf(ref), { detail: answers[ref.id] ?? null, at: now });
}

/** Brings the details of these lines up to date, asking each module once for all of its refs. */
export async function refreshLineDetails(items: { ref?: SaleLineRef }[], now = Date.now()): Promise<void> {
  const byModule = new Map<string, SaleLineRef[]>();
  for (const { ref } of items) {
    if (!ref || isFresh(ref, now)) continue;
    const list = byModule.get(ref.moduleId) ?? [];
    if (!list.some((r) => keyOf(r) === keyOf(ref))) list.push(ref);
    byModule.set(ref.moduleId, list);
  }
  await Promise.all([...byModule].map(([moduleId, refs]) => askModule(moduleId, refs, now)));
}

/** What is known about a line right now, without asking - for templates. */
export function lineDetailOf(item: { ref?: SaleLineRef }): SaleLineDetail | null {
  return item.ref ? (known.get(keyOf(item.ref))?.detail ?? null) : null;
}

/** The details of these lines, by index, asked fresh where needed. */
export async function lineDetails(items: { ref?: SaleLineRef }[]): Promise<(SaleLineDetail | null)[]> {
  await refreshLineDetails(items);
  return items.map(lineDetailOf);
}

/** Signing out or switching account: nothing learnt about one account's customers stays in memory. */
export function forgetLineDetails(): void {
  known.clear();
}
