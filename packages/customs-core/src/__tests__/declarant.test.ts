import { describe, expect, it } from 'vitest';
import { CUSTOMS_DECLARANT_KEY, loadCustomsDeclarant, ownOnly, stripEmpty, type StoredCustomsDeclarant } from '../declarant';

function fakeSdk(settings: Record<string, unknown>, legacy?: Record<string, string>) {
  return {
    data: { settings: { get: async <T>(k: string) => settings[k] as T | undefined, set: async (k: string, v: unknown) => void (settings[k] = v) } },
    config: { get: async <T>() => legacy as T | undefined },
  };
}

describe('loadCustomsDeclarant', () => {
  it('copies each module’s old declarant in once, without overwriting what is there', async () => {
    const settings: Record<string, unknown> = {};
    const ch = await loadCustomsDeclarant(fakeSdk(settings, { companyName: 'Fox Prints', phone: '' }), 'ch');
    expect(ch.companyName).toBe('Fox Prints');

    const de = await loadCustomsDeclarant(
      fakeSdk(settings, { companyName: 'Other GmbH', phone: '+49 1', eori: 'DE123', precheckOffice: 'HZA Berlin' }),
      'de',
      ['precheckOffice'],
    );
    expect(de).toMatchObject({ companyName: 'Fox Prints', phone: '+49 1', eori: 'DE123', precheckOffice: 'HZA Berlin' });

    const stored = settings[CUSTOMS_DECLARANT_KEY] as StoredCustomsDeclarant;
    expect(stored.migrated).toEqual(['ch', 'de']);

    // Already migrated: an edit in the hub wins over the old module setting.
    stored.companyName = 'Edited';
    const again = await loadCustomsDeclarant(fakeSdk(settings, { companyName: 'Other GmbH' }), 'de', ['precheckOffice']);
    expect(again.companyName).toBe('Edited');
  });

  it('gives a country only its own extra fields', async () => {
    const settings = { [CUSTOMS_DECLARANT_KEY]: { companyName: 'A', countries: { fr: { deco: 'X1' }, de: { precheckOffice: 'HZA' } }, migrated: ['fr'] } };
    const fr = await loadCustomsDeclarant(fakeSdk(settings), 'fr', ['deco', 'exportOffice']);
    expect(fr).toMatchObject({ companyName: 'A', deco: 'X1', exportOffice: '' });
    expect(fr.precheckOffice).toBeUndefined();
  });
});

describe('stripEmpty', () => {
  it('keeps the second address line with its own street', () => {
    const profile = { street: 'Main 1', street2: 'Unit 4', city: 'Gent' };
    // The declarant's own street brings its own (blank) second line, not the profile's.
    expect({ ...stripEmpty(profile), ...stripEmpty({ street: 'Other 9', street2: '', city: '' }) }).toEqual({ street: 'Other 9', street2: '', city: 'Gent' });
    // No own street: the profile's address stays whole.
    expect({ ...stripEmpty(profile), ...stripEmpty({ street: '', street2: '' }) }).toEqual(profile);
  });

  it('clears the profile unit when an older override has a street but no street2 key', () => {
    const profile = { street: 'Main 1', street2: 'Unit 4', city: 'Gent' };
    // Saved before the second address line existed: the key is absent, not blank.
    const override: { street: string; street2?: string } = { street: 'Other 9' };
    expect('street2' in override).toBe(false);
    expect({ ...stripEmpty(profile), ...stripEmpty(override) }).toEqual({ street: 'Other 9', street2: '', city: 'Gent' });
    // No street in the layer: nothing is added, the profile's line stays.
    expect(stripEmpty({ city: 'Brugge' })).toEqual({ city: 'Brugge' });
  });
});

describe('ownOnly', () => {
  it('stores nothing for a value that is just the account default', () => {
    // Saved blank, the event keeps following the default when it later changes.
    expect(ownOnly('DE123456789', 'DE123456789')).toBe('');
    expect(ownOnly(' DE123456789 ', 'DE123456789')).toBe('');
    expect(ownOnly('', undefined)).toBe('');
  });

  it("keeps the event's own value", () => {
    expect(ownOnly('DE999', 'DE123456789')).toBe('DE999');
    expect(ownOnly('DE999', undefined)).toBe('DE999');
  });
});
