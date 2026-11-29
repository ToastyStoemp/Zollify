import type { ModuleBackup } from '@zollify/sdk';
import { sdk } from './runtime';
import { LATE_APPROVALS_KEY, loadLateApprovals, type LateApproval } from './lib/late-approvals';

/**
 * The till's part of a backup beyond its settings (backup-keys.ts, copied by
 * the shell): the warnings about cards charged without a sale. They must
 * not be lost with the phone, and a restore adds every one this device does
 * not have yet - never drops one. Sales, products and events are core's and
 * come back with core's part.
 */

const isApproval = (a: unknown): a is LateApproval =>
  !!a && typeof a === 'object' && typeof (a as LateApproval).id === 'string' && typeof (a as LateApproval).amount === 'number' && typeof (a as LateApproval).currency === 'string';

const posBackup: ModuleBackup = {
  version: 1,
  async export(out) {
    const late = (await sdk().config.get<LateApproval[]>(LATE_APPROVALS_KEY)) ?? [];
    await out.rows('lateApprovals', Array.isArray(late) ? late.filter(isApproval) : []);
  },
  async restore(input) {
    const stored = (await sdk().config.get<LateApproval[]>(LATE_APPROVALS_KEY)) ?? [];
    const here = Array.isArray(stored) ? stored : [];
    const known = new Set(here.map((a) => a.id));
    const back = input.rows('lateApprovals').filter(isApproval).filter((a) => !known.has(a.id));
    if (back.length) {
      await sdk().config.set(LATE_APPROVALS_KEY, [...here, ...back].map((a) => ({ ...a })));
      // On the till's screen at once.
      await loadLateApprovals();
    }
    return { restored: back.length };
  },
};

export default posBackup;
