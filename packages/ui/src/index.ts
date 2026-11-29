/**
 * @zollify/ui - the shared visual layer.
 *
 * Components read `--zfy-*` tokens from tokens.css and never hard-code a
 * colour - that is the whole mechanism by which a restyle stays a token
 * change rather than a component rewrite.
 */

export const UI_TOKEN_PREFIX = '--zfy-';

/** Semantic intents components accept, so callers never pass raw colours. */
export type Intent = 'neutral' | 'primary' | 'success' | 'warning' | 'danger';

export type Size = 'sm' | 'md' | 'lg';

/** Resolves a design token to its CSS custom-property reference. */
export function token(name: string, fallback?: string): string {
  const ref = `var(${UI_TOKEN_PREFIX}${name}`;
  return fallback ? `${ref}, ${fallback})` : `${ref})`;
}

export { Icon, ICON_PATHS } from './icon';
export { typeColor } from './type-color';
export { errorText, useAsyncAction } from './async-action';
export type { AsyncAction, AsyncActionOptions, AsyncResult } from './async-action';
export { DialogHeading, DialogLayer, DialogPanel, DialogSummary } from './dialog';
export { ZSheet } from './sheet';
export { ZToggle } from './toggle';
export { ZCollapsible, ZCollapsibleContent, ZCollapsibleTrigger } from './collapsible';
export { default as ZButton } from './ZButton.vue';
export { ZTabPanel } from './tabs';
export { default as ZTabs } from './ZTabs.vue';
export type { ChoiceOption } from './tabs';
export { default as ZTabList } from './ZTabList.vue';
export { default as ZSegmented } from './ZSegmented.vue';
export { default as ZMenu } from './ZMenu.vue';
export type { MenuItem } from './ZMenu.vue';
export { default as ModalShell } from './ModalShell.vue';
export { default as ZCombobox } from './ZCombobox.vue';
/** The ZCombobox under its first name: the app and published modules still import it so. */
export { default as TypeaheadPicker } from './ZCombobox.vue';
export type { PickerOption } from './picker';
export { default as CountryPicker } from './CountryPicker.vue';
export { default as CurrencyPicker } from './CurrencyPicker.vue';
export { default as ZDateRange } from './ZDateRange.vue';
/** The ZDateRange under its first name, which the app and published modules still import. */
export { default as DateRangePicker } from './ZDateRange.vue';
export { default as DeclarantForm } from './DeclarantForm.vue';
export type { DeclarantFormModel } from './DeclarantForm.vue';
export { htmlDocsToPdf, htmlToPdf } from './pdf';
export { default as QrCode } from './QrCode.vue';
export { default as AfterSalePanel } from './AfterSalePanel.vue';
export { default as BrandLogo } from './BrandLogo.vue';
export { isDarkInk, logoIsDarkInk } from './logo-tone';
export { qrPngBase64 } from './qr-raster';
