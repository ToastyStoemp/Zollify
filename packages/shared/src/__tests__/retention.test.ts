import { describe, expect, it } from 'vitest';
import { DEFAULT_RETENTION, RETENTION_BY_COUNTRY, retentionCountries, retentionCutoff, retentionYears } from '../retention';

describe('how long books are kept', () => {
  it('is the conservative ten years when the country is unknown or not listed', () => {
    expect(retentionYears([])).toBe(10);
    expect(retentionYears([''])).toBe(10);
    expect(retentionYears(['XX'])).toBe(10);
  });

  it('is the period of the country, and the longest when a business answers to several', () => {
    expect(retentionYears(['DK'])).toBe(5);
    expect(retentionYears(['nl'])).toBe(7);
    expect(retentionYears(['DK', 'AT'])).toBe(7);
    expect(retentionYears(['DK', 'XX'])).toBe(10);
  });

  it('never goes below the longer figure where sources disagree', () => {
    expect([RETENTION_BY_COUNTRY.DE!.years, RETENTION_BY_COUNTRY.BE!.years, RETENTION_BY_COUNTRY.FR!.years]).toEqual([10, 10, 10]);
  });

  it('says for every entry where the figure comes from, and that no lawyer has confirmed it yet', () => {
    for (const rule of [DEFAULT_RETENTION, ...Object.values(RETENTION_BY_COUNTRY)]) {
      expect(rule.source.length).toBeGreaterThan(10);
      expect(rule.confirmedByLawyer).toBe(false);
    }
  });

  it('reads the countries from the business profile: home, and every VAT registration', () => {
    expect(retentionCountries({ artist: { countryOfOrigin: 'Belgium' }, vat: { vatNumbers: [{ country: 'NL' }, { country: 'BE' }] } })).toEqual(['BE', 'NL']);
    expect(retentionCountries(null)).toEqual([]);
  });

  it('counts from the start of the calendar year that many years back', () => {
    expect(retentionCutoff(10, new Date(Date.UTC(2026, 10, 28)))).toBe(Date.UTC(2016, 0, 1));
  });
});
