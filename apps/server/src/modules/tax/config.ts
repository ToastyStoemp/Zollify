/**
 * The per-account integration configuration. Each field is one setting the
 * clients read; `secret: true` fields are stored encrypted, masked in the UI
 * and never sent back to a browser.
 *
 * Ported from ZollTax's config-schema. The ZollTool group is gone: events and
 * sales now come straight from the account's own op-log.
 */

export interface ConfigField {
  key: string;
  label: string;
  secret?: boolean;
  placeholder?: string;
  hint?: string;
  /** Value is a template with [placeholders]. */
  template?: boolean;
  select?: { value: string; label: string }[];
}

export interface ConfigGroup {
  id: string;
  label: string;
  hint: string;
  fields: ConfigField[];
}

const MODE_OPTIONS = [
  { value: '', label: 'Auto (detect from credentials)' },
  { value: 'live', label: 'Live' },
  { value: 'mock', label: 'Mock (test data)' },
];

export const CONFIG_GROUPS: ConfigGroup[] = [
  {
    id: 'lexware',
    label: 'Lexware Office',
    hint: 'Books revenue and fee vouchers. Titles and descriptions accept placeholders - [sales_platform], [event_name], [event_country], [month], [year], [vat_rate], [cluster_id], [total]. Blank = built-in default.',
    fields: [
      { key: 'LEXWARE_API_KEY', label: 'API key', secret: true },
      { key: 'LEXWARE_API_URL', label: 'API URL', placeholder: 'https://api.lexoffice.io/v1' },
      { key: 'LEXWARE_FEE_CATEGORY', label: 'Fee category UUID', hint: 'Expense account for the monthly fees voucher.' },
      { key: 'LEXWARE_DOMESTIC_VAT', label: 'Domestic VAT % (Germany)', placeholder: '19', hint: 'Applied when the event country is Germany; foreign events book at 0%.' },
      { key: 'LEXWARE_EVENT_TITLE_TEMPLATE', label: 'Event revenue - voucher title', template: true, placeholder: 'Revenue - [event_name]' },
      { key: 'LEXWARE_EVENT_DESC_TEMPLATE', label: 'Event revenue - description', template: true, placeholder: 'Point of Sales - [event_name] - [event_country]' },
      { key: 'LEXWARE_ONLINE_TITLE_TEMPLATE', label: 'Online sales - voucher title', template: true, placeholder: 'Revenue - Online Sales' },
      { key: 'LEXWARE_ONLINE_DESC_TEMPLATE', label: 'Online sales - description', template: true, placeholder: '[sales_platform] - [month]' },
      { key: 'LEXWARE_FEE_DESC_TEMPLATE', label: 'Fees - description', template: true, placeholder: '[sales_platform] fees [month]' },
    ],
  },
  {
    id: 'mypos',
    label: 'myPOS Banking API',
    hint: 'Pulls and verifies card transactions against settled data. Credentials come from the myPOS Partner Portal.',
    fields: [
      {
        key: 'MYPOS_GATEWAY_URL',
        label: 'Gateway',
        select: [
          { value: '', label: 'Production' },
          { value: 'https://demo-api-gateway.mypos.com', label: 'Demo / sandbox' },
        ],
        hint: 'Production with live Partner Portal credentials; Demo only for sandbox testing.',
      },
      { key: 'MYPOS_CLIENT_ID', label: 'Integration client ID' },
      { key: 'MYPOS_CLIENT_SECRET', label: 'Integration client secret', secret: true },
      { key: 'MYPOS_MERCHANT_CLIENT_ID', label: 'Merchant client ID' },
      { key: 'MYPOS_MERCHANT_CLIENT_SECRET', label: 'Merchant client secret', secret: true },
      { key: 'MYPOS_PARTNER_ID', label: 'Partner ID', placeholder: 'mps-p-…' },
      { key: 'MYPOS_APPLICATION_ID', label: 'Application ID', placeholder: 'mps-app-…' },
      { key: 'MYPOS_MODE', label: 'Mode', select: MODE_OPTIONS, hint: 'Leave on Auto unless you want to force mock test data.' },
      { key: 'MYPOS_ACCOUNT', label: 'Default account (optional)' },
    ],
  },
  {
    id: 'shopify',
    label: 'Shopify orders',
    hint: 'Pulls online and Shopify POS orders. A custom app with read_orders and read_locations.',
    fields: [
      { key: 'SHOPIFY_SHOP', label: 'Shop domain', placeholder: 'mystore.myshopify.com' },
      { key: 'SHOPIFY_CLIENT_ID', label: 'Client ID' },
      { key: 'SHOPIFY_CLIENT_SECRET', label: 'Client secret', secret: true },
      { key: 'SHOPIFY_ACCESS_TOKEN', label: 'Static access token (optional)', secret: true },
      { key: 'SHOPIFY_API_VERSION', label: 'API version', placeholder: '2024-10' },
      { key: 'SHOPIFY_MODE', label: 'Mode', select: MODE_OPTIONS, hint: 'Leave on Auto unless you want to force mock test data.' },
    ],
  },
  {
    id: 'sumup',
    label: 'SumUp API',
    hint: 'Pulls POS and online transactions. An API key with transactions.history.',
    fields: [
      { key: 'SUMUP_API_KEY', label: 'API key', secret: true },
      { key: 'SUMUP_MERCHANT_CODE', label: 'Merchant code' },
      { key: 'SUMUP_API_URL', label: 'API URL', placeholder: 'https://api.sumup.com' },
      { key: 'SUMUP_MODE', label: 'Mode', select: MODE_OPTIONS, hint: 'Leave on Auto unless you want to force mock test data.' },
    ],
  },
  {
    id: 'ai',
    label: 'Invoice scanning (AI)',
    hint: 'Reads an uploaded invoice PDF to prefill an expense and match its event. The PDF is sent to Anthropic when you scan one; the daily caps bound the cost.',
    fields: [
      { key: 'ANTHROPIC_API_KEY', label: 'Anthropic API key', secret: true, placeholder: 'sk-ant-…' },
      { key: 'ZOLLIFY_AI_MODEL', label: 'Model', placeholder: 'claude-haiku-4-5', hint: 'Cheap and capable. Change only if you know the model id.' },
      { key: 'ZOLLIFY_AI_DAILY_CALLS', label: 'Daily scan limit', placeholder: '100' },
      { key: 'ZOLLIFY_AI_DAILY_TOKENS', label: 'Daily token limit', placeholder: '2000000' },
    ],
  },
];

export const GROUP_IDS = CONFIG_GROUPS.map((g) => g.id);
export const CONFIG_KEYS = new Set(CONFIG_GROUPS.flatMap((g) => g.fields.map((f) => f.key)));
export const SECRET_KEYS = new Set(CONFIG_GROUPS.flatMap((g) => g.fields.filter((f) => f.secret).map((f) => f.key)));
const GROUP_KEYS = Object.fromEntries(CONFIG_GROUPS.map((g) => [g.id, g.fields.map((f) => f.key)])) as Record<string, string[]>;

/**
 * The settings that go into the account export (data/tax_settings.json): an
 * allow-list. A field that is not named here does not leave the server -
 * so a field added to a group later is withheld until someone decides, and
 * config-export.test.ts fails until they have: every field must be here, be
 * `secret`, or be in WITHHELD_FROM_EXPORT.
 */
export const EXPORTED_SETTINGS: ReadonlySet<string> = new Set([
  // Lexware: how vouchers are booked.
  'LEXWARE_API_URL',
  'LEXWARE_FEE_CATEGORY',
  'LEXWARE_DOMESTIC_VAT',
  'LEXWARE_EVENT_TITLE_TEMPLATE',
  'LEXWARE_EVENT_DESC_TEMPLATE',
  'LEXWARE_ONLINE_TITLE_TEMPLATE',
  'LEXWARE_ONLINE_DESC_TEMPLATE',
  'LEXWARE_FEE_DESC_TEMPLATE',
  // Which myPOS environment and account the statements come from.
  'MYPOS_GATEWAY_URL',
  'MYPOS_MODE',
  'MYPOS_ACCOUNT',
  // Which shop, read how.
  'SHOPIFY_SHOP',
  'SHOPIFY_API_VERSION',
  'SHOPIFY_MODE',
  // Which SumUp merchant.
  'SUMUP_MERCHANT_CODE',
  'SUMUP_API_URL',
  'SUMUP_MODE',
  // Invoice scanning: the model and its daily caps.
  'ZOLLIFY_AI_MODEL',
  'ZOLLIFY_AI_DAILY_CALLS',
  'ZOLLIFY_AI_DAILY_TOKENS',
]);

/**
 * Not marked secret (the settings page shows them), yet not exported: the
 * identifying half of a credential pair. With its secret it signs in; in an
 * archive kept for ten years it helps nobody but someone who found the file.
 */
export const WITHHELD_FROM_EXPORT: ReadonlySet<string> = new Set(['MYPOS_CLIENT_ID', 'MYPOS_MERCHANT_CLIENT_ID', 'MYPOS_PARTNER_ID', 'MYPOS_APPLICATION_ID', 'SHOPIFY_CLIENT_ID']);

/** One connected service in the export: its settings, and of its credentials only whether any is saved. */
export interface ExportedService {
  label: string;
  enabled: boolean;
  credentialsSaved: boolean;
  settings: Record<string, string>;
}

/** The export's view of a config: what is on the allow-list, per service - and nothing else, whatever the config holds. */
export function exportedSettings(cfg: TaxConfig): { services: Record<string, ExportedService>; notExported: string } {
  const services: Record<string, ExportedService> = {};
  for (const group of CONFIG_GROUPS) {
    const settings: Record<string, string> = {};
    for (const { key } of group.fields) if (EXPORTED_SETTINGS.has(key) && cfg.values[key]) settings[key] = cfg.values[key]!;
    services[group.id] = {
      label: group.label,
      enabled: groupEnabled(cfg, group.id),
      credentialsSaved: group.fields.some((f) => f.secret && !!cfg.values[f.key]),
      settings,
    };
  }
  return { services, notExported: 'API keys, client ids and secrets, and access tokens of these services are not part of an export.' };
}

/** Values keyed by field, plus which groups are switched on. */
export interface TaxConfig {
  values: Record<string, string>;
  enabled: Record<string, boolean>;
}

/**
 * Where the clients may connect. These fields are typed by the account, and
 * the server fetches them with the account's keys and shows what comes back:
 * left open, they would let anyone with the module reach the server's own
 * network (cloud metadata, internal services). Only the providers' own hosts.
 */
const ENDPOINT_RULES: Record<string, (v: string) => boolean> = {
  LEXWARE_API_URL: (v) => httpsHost(v, (h) => h === 'api.lexoffice.io' || h === 'api.lexware.io'),
  MYPOS_GATEWAY_URL: (v) => httpsHost(v, (h) => h === 'api-gateway.mypos.com' || h === 'demo-api-gateway.mypos.com'),
  SUMUP_API_URL: (v) => httpsHost(v, (h) => h === 'api.sumup.com'),
  SHOPIFY_SHOP: (v) => /^[a-z0-9][a-z0-9-]{0,62}\.myshopify\.com$/i.test(v.replace(/^https:\/\//i, '').replace(/\/+$/, '')),
  SHOPIFY_API_VERSION: (v) => /^\d{4}-\d{2}$|^unstable$/.test(v),
};
function httpsHost(v: string, ok: (host: string) => boolean): boolean {
  try {
    const u = new URL(v);
    return u.protocol === 'https:' && !u.username && !u.password && !u.port && ok(u.hostname.toLowerCase()) && !u.search && !u.hash;
  } catch {
    return false;
  }
}
/** Why a value cannot be saved, or null. */
export function endpointProblem(key: string, value: string): string | null {
  const rule = ENDPOINT_RULES[key];
  if (!rule || !value) return null;
  return rule(value) ? null : `${key}: only the provider's own address is accepted.`;
}

export function emptyConfig(): TaxConfig {
  return { values: {}, enabled: {} };
}

export function groupEnabled(cfg: TaxConfig, id: string): boolean {
  return cfg.enabled[id] !== false;
}

/** The values a client reads: a disabled group is as good as unset. */
export function effectiveValues(cfg: TaxConfig): Record<string, string> {
  const out: Record<string, string> = {};
  for (const id of GROUP_IDS) {
    if (!groupEnabled(cfg, id)) continue;
    // A disallowed address saved before the check existed falls back to the default.
    for (const key of GROUP_KEYS[id] ?? []) if (cfg.values[key] && !endpointProblem(key, cfg.values[key]!)) out[key] = cfg.values[key]!;
  }
  return out;
}

/**
 * The browser-safe view: real values for plain keys, and a `<KEY>__set` flag
 * for every secret so the UI can say "saved" without ever seeing it.
 */
export function redactConfig(cfg: TaxConfig): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (const key of CONFIG_KEYS) {
    if (SECRET_KEYS.has(key)) out[`${key}__set`] = Boolean(cfg.values[key]);
    else out[key] = cfg.values[key] ?? '';
  }
  return out;
}

export function enabledMap(cfg: TaxConfig): Record<string, boolean> {
  return Object.fromEntries(GROUP_IDS.map((id) => [id, groupEnabled(cfg, id)]));
}

/** Applies an edit: set overrides, clear removes, enabled toggles groups. */
export function applyConfigPatch(
  cfg: TaxConfig,
  patch: { set?: Record<string, unknown>; clear?: string[]; enabled?: Record<string, unknown> },
): TaxConfig {
  const values = { ...cfg.values };
  for (const [key, raw] of Object.entries(patch.set ?? {})) {
    if (!CONFIG_KEYS.has(key)) continue;
    const value = String(raw ?? '').trim();
    // A blank secret means "keep what is saved"; a blank plain value clears it.
    if (SECRET_KEYS.has(key) && !value) continue;
    if (value) values[key] = value;
    else delete values[key];
  }
  for (const key of patch.clear ?? []) if (CONFIG_KEYS.has(key)) delete values[key];
  const enabled = { ...cfg.enabled };
  for (const [id, on] of Object.entries(patch.enabled ?? {})) if (GROUP_IDS.includes(id)) enabled[id] = on !== false;
  return { values, enabled };
}
