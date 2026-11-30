export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function fmtAmount(n: number | null | undefined): string {
  if (n == null || Number.isNaN(n)) return '-';
  return n.toFixed(2);
}

/**
 * "1234567.5" as "1,234,567.50": two decimals, the thousands grouped. A comma,
 * matching the decimal point used everywhere else (and the tax module's
 * figures) - and plain ASCII, so PDFs and receipt printers print it as it is.
 */
export function groupThousands(n: number, decimals = 2): string {
  const [int, frac] = n.toFixed(decimals).split('.');
  const grouped = int!.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return frac ? `${grouped}.${frac}` : grouped;
}

export function fmtPrice(n: number | null | undefined, currency: string): string {
  if (n == null || Number.isNaN(n)) return '-';
  // Codes are upper case however they were stored (an import once wrote "Eur").
  return `${currency.toUpperCase()} ${groupThousands(n)}`;
}

/** Rounds to the nearest `increment` (e.g. 5/10/20/50). 0/negative falls back to cents. */
export function roundToIncrement(n: number, increment: number): number {
  if (!increment || increment <= 0) return round2(n);
  return Math.round(n / increment) * increment;
}

/** Converts a base-currency amount to a local currency, rounded to `increment`. */
export function toLocalPrice(baseAmount: number, rate: number, increment: number): number {
  return roundToIncrement(baseAmount * rate, increment);
}
