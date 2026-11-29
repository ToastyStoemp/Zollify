/**
 * What Reka UI's shipped code calls that the oldest supported WebView (Chrome
 * 89) does not have. Imported first by every file here that imports from
 * `reka-ui`, so this package is safe by itself whatever the shell fills in.
 * Each fill is guarded: a browser that has the real thing keeps it.
 *
 *   Object.hasOwn          Chrome 93 - every Reka primitive, on render
 *   Array.prototype.at     Chrome 92 - arrow-key navigation (tabs, menus,
 *                          the combobox list) and the calendar's month grid
 *   String.prototype.at    Chrome 92 - kept in step with the array one
 *
 * Checked and needing nothing: the calendar's date library uses Intl.Locale
 * (74) and its getWeekInfo only when present, and DateTimeFormat's
 * formatRange (76) behind a check; `:popover-open` is only ever matched
 * inside try/catch.
 */
function define(target: object, name: string, value: unknown): void {
  if (name in target) return;
  Object.defineProperty(target, name, { configurable: true, writable: true, value });
}

/** `at` for anything with a length and indexes: negative counts from the end. */
function at<T>(this: ArrayLike<T>, index: number): T | undefined {
  const length = this.length;
  const i = Math.trunc(index) || 0;
  return this[i < 0 ? i + length : i];
}

define(Object, 'hasOwn', (object: object, key: PropertyKey): boolean => Object.prototype.hasOwnProperty.call(object, key));
define(Array.prototype, 'at', at);
define(String.prototype, 'at', function (this: string, index: number): string | undefined {
  return at.call<ArrayLike<string>, [number], string | undefined>(String(this), index);
});

export {};
