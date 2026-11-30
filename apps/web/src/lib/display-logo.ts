/**
 * The booth's logo for the customer display, kept on this device.
 *
 * It comes from the server (POS → Receipts), so a display started in a hall
 * with no connection showed the name alone. The last logo read is kept per
 * account and shown at once; the server's answer replaces it when it comes.
 * A logo is the business's own, nothing personal.
 */

const keyOf = (accountId: string): string => `zollify.display.logo.${accountId}`;

export function keptLogo(accountId: string): string | undefined {
  try {
    return localStorage.getItem(keyOf(accountId)) ?? undefined;
  } catch {
    return undefined;
  }
}

/** `logo` is base64 PNG from the server; null means none is set any more, so none is kept. */
export function keepLogo(accountId: string, logo: string | null): void {
  try {
    if (logo) localStorage.setItem(keyOf(accountId), logo);
    else localStorage.removeItem(keyOf(accountId));
  } catch {
    // Storage full: the display shows the logo while online, the name otherwise.
  }
}
