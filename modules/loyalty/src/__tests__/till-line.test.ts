import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Sdk, TillLine } from '@zollify/sdk';
import module from '../index';
import { describeMemberLines, forgetMember, memberTillLine } from '../line-people';
import { KNOWN_CARDS_KEY } from '../lib/known-cards';
import { resetCardReads } from '../card-read';

/**
 * A sale is kept for years, copied to every device and never erased, so the
 * member's line must not name the member: only `person`, which the cart shows
 * the seller and never writes into the sale, may.
 */

const MEMBER = { id: 'mem-7f3a', code: 'LY-0123456789ABCDEF', name: 'Annelies Vandenberghe', standing: { balance: 3, rewards: 0, toNext: 7 } };
const SETTINGS = { programme: 'Ink Club' };

/** What the till writes into the sale: everything but the seller-only `person`. */
const stored = ({ person: _person, ...line }: TillLine): string => JSON.stringify(line);

let online = true;
let erased = false;
const added: TillLine[] = [];
let lookup: ((code: string) => Promise<unknown>) | null = null;
let describe_: ((refs: { kind: string; id: string }[]) => Promise<Record<string, { person?: string }>>) | null = null;

const http = {
  get: async () => {
    if (!online) throw new Error('offline');
    return { member: MEMBER, settings: SETTINGS, maySet: false };
  },
  post: async () => {
    if (!online) throw new Error('offline');
    return { names: erased ? {} : { [MEMBER.id]: MEMBER.name } };
  },
};
const noop = (): void => {};
/** The module's device-local config, where the cards this till has read are kept. */
const config = new Map<string, unknown>();
const handlers: Record<string, (payload: never) => void> = {};
const fake = {
  http,
  config: {
    get: async (key: string) => config.get(key),
    set: async (key: string, value: unknown) => void config.set(key, value),
    remove: async (key: string) => void config.delete(key),
  },
  events: { on: (name: string, handler: (payload: never) => void) => ((handlers[name] = handler), noop) },
  routes: { add: noop },
  nav: { add: noop },
  settings: { panel: noop },
  log: { info: noop },
  till: {
    action: noop,
    addLine: (line: TillLine) => (added.push(line), true),
    onLookup: (h: typeof lookup) => ((lookup = h), noop),
    describeLines: (h: typeof describe_) => ((describe_ = h), noop),
  },
} as unknown as Sdk;

beforeEach(async () => {
  online = true;
  erased = false;
  added.length = 0;
  config.clear();
  forgetMember(MEMBER.id);
  resetCardReads();
  await module.setup(fake);
});

describe('the loyalty line on a sale', () => {
  it('names the programme, never the member', async () => {
    await lookup!(`https://shop.example/p/loyalty/c/${MEMBER.code}`);
    expect(added).toHaveLength(1);
    expect(added[0]!.name).toBe('Loyalty card - Ink Club');
    expect(stored(added[0]!)).not.toContain('Annelies');
    expect(stored(added[0]!)).not.toContain('Vandenberghe');
    // Nor the card's code, which is the whole secret of the card.
    expect(stored(added[0]!)).not.toContain(MEMBER.code);
    expect(added[0]!.ref).toEqual({ kind: 'member', id: MEMBER.id });
  });

  it('still shows the seller whose card it is', async () => {
    await lookup!(MEMBER.code);
    expect(added[0]!.person).toBe('Annelies Vandenberghe');
    expect(memberTillLine('', { ...MEMBER, name: '' }).person).toBe('CDEF');
  });

  it('resolves the name for History while the member exists, and not once erased', async () => {
    expect(await describe_!([{ kind: 'member', id: MEMBER.id }])).toEqual({ [MEMBER.id]: { person: MEMBER.name } });
    erased = true;
    expect(await describeMemberLines([{ kind: 'member', id: MEMBER.id }])).toEqual({});
  });

  it('offline, knows the cards read this session and nobody else', async () => {
    await lookup!(MEMBER.code);
    online = false;
    expect(await describeMemberLines([{ kind: 'member', id: MEMBER.id }, { kind: 'member', id: 'someone-else' }])).toEqual({ [MEMBER.id]: { person: MEMBER.name } });
  });
});

describe('a member erased on another device', () => {
  it('is forgotten on this till when the redaction of their sales arrives: the read card and the name', async () => {
    await lookup!(MEMBER.code);
    // rememberCard runs in the background after a live read, and hashes the
    // card with WebCrypto - off the main thread in Node, so no fixed number of
    // ticks is enough on a busy CI runner. Wait for it to land instead.
    await vi.waitFor(() => expect(config.get(KNOWN_CARDS_KEY)).toHaveLength(1));
    handlers['sale:lines-redacted']!({ refs: [{ moduleId: 'commissions', kind: 'member', id: MEMBER.id }] } as never);
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Another module's record of the same id is not this member.
    expect(config.get(KNOWN_CARDS_KEY)).toHaveLength(1);
    handlers['sale:lines-redacted']!({ refs: [{ moduleId: 'loyalty', kind: 'member', id: MEMBER.id }] } as never);
    await vi.waitFor(() => expect(config.has(KNOWN_CARDS_KEY)).toBe(false));
    online = false;
    expect(await describeMemberLines([{ kind: 'member', id: MEMBER.id }])).toEqual({});
  });
});
