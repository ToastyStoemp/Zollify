import type { LoyaltyReward, LoyaltyScheme, LoyaltySettings, LoyaltyStanding } from '@zollify/shared';
import { sdk } from './runtime';

/** The server half's records, as the screens get them. */

export interface MemberView {
  id: string;
  code: string;
  email: string;
  name: string;
  joinedAt: number;
  lastEarnedAt: number | null;
  standing: LoyaltyStanding;
}
export interface LedgerRow {
  id: string;
  saleId: string | null;
  amount: number;
  at: number;
  note: string;
  /** Who made a hand entry; null on a sale's row. */
  by: { userId: string; email: string | null } | null;
}
export interface GoogleView {
  issuerId: string;
  clientEmail: string;
  logoUrl: string;
  updatedAt: number;
}
export interface SettingsView {
  settings: LoyaltySettings;
  joinUrl: string;
  currency: string;
  emailEnabled: boolean;
  google: GoogleView | null;
  members: number;
}
/** What the till gets for a scanned card. */
export interface Lookup {
  member: { id: string; code: string; name: string; standing: LoyaltyStanding };
  settings: { programme: string; scheme: LoyaltyScheme; rewardCost: number; reward: LoyaltyReward; stampEvery: number; pointsPerUnit: number; minSpend: number };
  /** Whether this person may set the card's balance (admins always; staff when the settings allow). */
  maySet: boolean;
}

export const api = {
  settings: () => sdk().http.get<SettingsView>('settings'),
  saveSettings: (settings: LoyaltySettings) => sdk().http.put<{ settings: LoyaltySettings }>('settings', settings),
  newJoinLink: () => sdk().http.post<{ joinUrl: string }>('settings/join-token'),
  saveGoogle: (body: { issuerId: string; serviceAccountJson: string; logoUrl: string }) => sdk().http.put<{ ok: boolean; clientEmail: string }>('google', body),
  removeGoogle: () => sdk().http.del<{ ok: boolean }>('google'),
  members: () => sdk().http.get<{ members: MemberView[] }>('members'),
  member: (id: string) => sdk().http.get<{ member: MemberView; ledger: LedgerRow[] }>(`members/${encodeURIComponent(id)}`),
  adjust: (id: string, delta: number, note: string) => sdk().http.post<{ member: MemberView }>(`members/${encodeURIComponent(id)}/adjust`, { delta, note }),
  /** The card set to a balance - moving a customer over from an old card. */
  setBalance: (id: string, balance: number, note: string) => sdk().http.post<{ member: Lookup['member'] }>(`members/${encodeURIComponent(id)}/set`, { balance, note }),
  editLedger: (id: string, amount: number, note: string) => sdk().http.put<{ ledger: LedgerRow[]; standing: LoyaltyStanding }>(`ledger/${encodeURIComponent(id)}`, { amount, note }),
  removeLedger: (id: string) => sdk().http.del<{ ledger: LedgerRow[]; standing: LoyaltyStanding }>(`ledger/${encodeURIComponent(id)}`),
  /** Names for sale lines that refer to members by id; an erased member is simply absent. */
  names: (ids: string[]) => sdk().http.post<{ names: Record<string, string> }>('members/names', { ids }),
  erase: (id: string) => sdk().http.del<{ ok: boolean }>(`members/${encodeURIComponent(id)}`),
  recount: () => sdk().http.post<{ members: number }>('recount'),
  /** `signal` lets the till drop a read it no longer waits for (see card-read.ts). */
  lookup: (code: string, signal?: AbortSignal) => sdk().http.get<Lookup>(`lookup?code=${encodeURIComponent(code)}`, signal ? { signal } : undefined),
};

export const errorText = (err: unknown, fallback: string): string => (err instanceof Error && err.message ? err.message : fallback);
