import { countryCodeOf } from './vat';

/**
 * How long a business must keep its bookkeeping records, per country.
 *
 * Used for one thing: the server will not let a merchant erase records that
 * are still inside this period without first taking a complete export along
 * (account-retention.ts in server-core). It is a guard against losing books
 * by accident, not a lock - the merchant is the controller and may erase
 * after exporting.
 *
 * NONE of these values has been confirmed by a lawyer. They are what an
 * engineering review found the periods to appear to be; `confirmedByLawyer`
 * says so in the data, and stays false until someone qualified signs an
 * entry off. Where sources disagree the longer period is used: keeping an
 * export a few years too long costs the merchant nothing, losing books does.
 */

export interface RetentionRule {
  /** Years, counted from the end of the calendar year the record belongs to. */
  years: number;
  /** Where the figure comes from, and what was rounded up. */
  source: string;
  confirmedByLawyer: boolean;
}

/** Used when the country is unknown or not listed: the longest period of the countries served. */
export const DEFAULT_RETENTION: RetentionRule = {
  years: 10,
  source: 'Conservative default: the longest period among the countries listed here. Also what EU OSS records need (Reg. (EU) 904/2010 Art. 63c / VAT Directive Art. 369k: 10 years).',
  confirmedByLawyer: false,
};

export const RETENTION_BY_COUNTRY: Record<string, RetentionRule> = {
  // Books and annual accounts 10 years; vouchers (Buchungsbelege) 8 since 2025. One period is applied to everything, so 10.
  DE: { years: 10, source: 'HGB § 257, AO § 147: books 10 years, vouchers 8 - the longer is used', confirmedByLawyer: false },
  // Accounting law says 7 since 2019; some official pages and the VAT code for certain records still say 10. The longer is used until confirmed.
  BE: { years: 10, source: 'WER/CDE art. III.88 says 7 years; some official guidance still reads 10 - the longer is used', confirmedByLawyer: false },
  NL: { years: 7, source: 'AWR art. 52 (fiscale bewaarplicht): 7 years', confirmedByLawyer: false },
  DK: { years: 5, source: 'Bogføringsloven § 12: 5 years from the end of the financial year', confirmedByLawyer: false },
  CH: { years: 10, source: 'OR Art. 958f: 10 years', confirmedByLawyer: false },
  AT: { years: 7, source: 'BAO § 132, UGB § 212: 7 years', confirmedByLawyer: false },
  // Tax records 6 years (LPF art. L102 B); accounting records 10. The longer is used.
  FR: { years: 10, source: 'Code de commerce art. L123-22: accounting records 10 years (tax: 6) - the longer is used', confirmedByLawyer: false },
};

const ruleFor = (country: string): RetentionRule => RETENTION_BY_COUNTRY[country.trim().toUpperCase()] ?? DEFAULT_RETENTION;

/**
 * The period for a business that answers to these countries (where it is
 * established and where it is registered for VAT): the longest of them, and
 * the default when none is known.
 */
export function retentionYears(countries: readonly string[]): number {
  const known = countries.filter((c) => c && c.trim());
  if (!known.length) return DEFAULT_RETENTION.years;
  return Math.max(...known.map((c) => ruleFor(c).years));
}

/**
 * The countries an account's books answer to, from its business profile: the
 * home country and every country it holds a VAT number in.
 */
export function retentionCountries(profile: { vat?: { vatNumbers?: { country: string }[] }; artist?: { countryOfOrigin?: string } } | null | undefined): string[] {
  const home = countryCodeOf(profile?.artist?.countryOfOrigin);
  const registered = (profile?.vat?.vatNumbers ?? []).map((v) => v.country);
  return [...new Set([home, ...registered].filter(Boolean))];
}

/** The first moment (ms, UTC) still inside the period: 1 January of the year `years` back. */
export function retentionCutoff(years: number, now = new Date()): number {
  return Date.UTC(now.getUTCFullYear() - years, 0, 1);
}
