import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { collectAccountData, type AccountTable } from '@zollify/server-core';
import { CONFIG_GROUPS, EXPORTED_SETTINGS, SECRET_KEYS, WITHHELD_FROM_EXPORT, exportedSettings } from '../modules/tax/config';
import { OWNER_EMAIL, closeServers, downloadExport, server, signIn, type Session } from './account-fixture';

/**
 * The tax module's settings in the account export. They live in one
 * encrypted record together with the keys of the connected services, so the
 * record itself is never exported; the module writes the settings out on
 * their own, from an allow-list. What is not on the list stays on the server.
 */

afterEach(closeServers);

const ALL_KEYS = CONFIG_GROUPS.flatMap((g) => g.fields.map((f) => f.key));

/** A value for every field: real-looking ones where the server checks them, a marked one for everything that must not leave. */
const VALID: Record<string, string> = {
  LEXWARE_API_URL: 'https://api.lexoffice.io/v1',
  MYPOS_GATEWAY_URL: 'https://demo-api-gateway.mypos.com',
  SUMUP_API_URL: 'https://api.sumup.com',
  SHOPIFY_SHOP: 'booth-example.myshopify.com',
  SHOPIFY_API_VERSION: '2024-10',
};
const valueFor = (key: string): string => {
  if (SECRET_KEYS.has(key)) return `CANARY-SECRET-${key}`;
  if (WITHHELD_FROM_EXPORT.has(key)) return `CANARY-ID-${key}`;
  return VALID[key] ?? `setting ${key.toLowerCase()}`;
};
const EVERY_FIELD = Object.fromEntries(ALL_KEYS.map((key) => [key, valueFor(key)]));

async function ownerWithTax(app: FastifyInstance): Promise<Session> {
  const owner = await signIn(app, OWNER_EMAIL, 'owner-till');
  app.zollify.db.prepare("INSERT INTO account_modules (accountId, moduleId, enabled, updatedAt) VALUES (?, 'tax', 1, 1) ON CONFLICT (accountId, moduleId) DO UPDATE SET enabled = 1").run(owner.accountId);
  return owner;
}

async function saveConfig(app: FastifyInstance, s: Session, patch: object): Promise<void> {
  const res = await app.inject({ method: 'PUT', url: '/api/m/tax/config', headers: s.headers, payload: patch });
  expect(res.statusCode).toBe(200);
}

interface Manifest {
  views: { table: string; view: string; file: string | null; status: string }[];
  omitted: { table: string; reason: string }[];
  files: { path: string }[];
}
const manifestOf = (zip: Record<string, Buffer>): Manifest => JSON.parse(zip['manifest.json']!.toString('utf8')) as Manifest;
const everyByte = (zip: Record<string, Buffer>): Buffer => Buffer.concat(Object.entries(zip).flatMap(([path, bytes]) => [Buffer.from(path), bytes]));

describe('which tax settings may leave the server', () => {
  it('is decided for every field: exported, secret, or withheld - a new field fails here until someone decides', () => {
    const decisions = (key: string): string[] => [EXPORTED_SETTINGS.has(key) && 'exported', SECRET_KEYS.has(key) && 'secret', WITHHELD_FROM_EXPORT.has(key) && 'withheld'].filter((d): d is string => !!d);
    expect(ALL_KEYS.filter((key) => decisions(key).length !== 1).map((key) => `${key}: ${decisions(key).join(' and ') || 'undecided'}`)).toEqual([]);
    // The lists name nothing that is not a field: a typo would silently withhold a setting.
    expect([...EXPORTED_SETTINGS, ...WITHHELD_FROM_EXPORT].filter((key) => !ALL_KEYS.includes(key))).toEqual([]);
  });

  it('is an allow-list: a value under a name nobody listed is not exported', () => {
    const view = exportedSettings({ values: { ...EVERY_FIELD, LEXWARE_REFRESH_TOKEN: 'CANARY-NEW-FIELD', SOME_NEW_SETTING: 'CANARY-NEW-FIELD' }, enabled: {} });
    expect(JSON.stringify(view)).not.toContain('CANARY');
    expect(Object.values(view.services).flatMap((s) => Object.keys(s.settings)).sort()).toEqual([...EXPORTED_SETTINGS].sort());
  });

  it('never exports a field named like a credential', () => {
    // The daily token limit counts AI tokens; it is a number, not a credential.
    const onlySoundsLikeOne = new Set(['ZOLLIFY_AI_DAILY_TOKENS']);
    expect([...EXPORTED_SETTINGS].filter((key) => /KEY|SECRET|TOKEN|PASSWORD|CLIENT_ID/.test(key) && !onlySoundsLikeOne.has(key))).toEqual([]);
  });
});

describe('the tax settings in the export', () => {
  it('are what was saved, per service, with of the credentials only whether one is saved', async () => {
    const { app } = await server();
    const owner = await ownerWithTax(app);
    await saveConfig(app, owner, { set: { LEXWARE_API_KEY: 'CANARY-SECRET-LEXWARE_API_KEY', LEXWARE_DOMESTIC_VAT: '19', LEXWARE_EVENT_TITLE_TEMPLATE: 'Umsatz - [event_name]', SUMUP_MERCHANT_CODE: 'MC4711', SHOPIFY_SHOP: 'booth-example.myshopify.com' }, enabled: { shopify: false } });

    const zip = await downloadExport(app, owner);

    const settings = JSON.parse(zip['data/tax_settings.json']!.toString('utf8')) as ReturnType<typeof exportedSettings>;
    expect(settings.services.lexware).toEqual({ label: 'Lexware Office', enabled: true, credentialsSaved: true, settings: { LEXWARE_DOMESTIC_VAT: '19', LEXWARE_EVENT_TITLE_TEMPLATE: 'Umsatz - [event_name]' } });
    expect(settings.services.sumup).toMatchObject({ enabled: true, credentialsSaved: false, settings: { SUMUP_MERCHANT_CODE: 'MC4711' } });
    expect(settings.services.shopify).toMatchObject({ enabled: false, credentialsSaved: false, settings: { SHOPIFY_SHOP: 'booth-example.myshopify.com' } });
    expect(Object.keys(settings.services)).toEqual(CONFIG_GROUPS.map((g) => g.id));
    // The manifest and the README say where they are; the record itself stays out.
    const manifest = manifestOf(zip);
    expect(manifest.views).toContainEqual(expect.objectContaining({ table: 'tax_config', view: 'tax_settings', file: 'data/tax_settings.json', status: 'written' }));
    expect(manifest.files.map((f) => f.path)).toContain('data/tax_settings.json');
    expect(manifest.omitted.find((o) => o.table === 'tax_config')!.reason).toContain('data/tax_settings.json');
    expect(zip['data/tax_config.ndjson']).toBeUndefined();
    expect(zip['README.txt']!.toString('utf8')).toContain('data/tax_settings.json');
  });

  it('carry no key, secret, token or client id, with every field of the config filled in', async () => {
    const { app } = await server();
    const owner = await ownerWithTax(app);
    await saveConfig(app, owner, { set: EVERY_FIELD });

    const zip = await downloadExport(app, owner);

    expect(everyByte(zip).includes('CANARY')).toBe(false);
    // Nothing was lost on the way either: every allowed setting is there as saved.
    const settings = JSON.parse(zip['data/tax_settings.json']!.toString('utf8')) as ReturnType<typeof exportedSettings>;
    const exported = Object.assign({}, ...Object.values(settings.services).map((s) => s.settings)) as Record<string, string>;
    expect(exported).toEqual(Object.fromEntries([...EXPORTED_SETTINGS].map((key) => [key, EVERY_FIELD[key]])));
    expect(Object.values(settings.services).map((s) => s.credentialsSaved)).toEqual(CONFIG_GROUPS.map(() => true));
  });

  it('do not stop the export when the record cannot be decrypted: the manifest says they could not be read', async () => {
    const { app } = await server();
    const owner = await ownerWithTax(app);
    await saveConfig(app, owner, { set: { LEXWARE_DOMESTIC_VAT: '19' } });
    // What a changed server secret leaves behind.
    app.zollify.db.prepare("UPDATE tax_config SET blob = 'v1.not-what-this-server-encrypted' WHERE accountId = ?").run(owner.accountId);

    const zip = await downloadExport(app, owner);

    expect(zip['data/tax_settings.json']).toBeUndefined();
    expect(manifestOf(zip).views).toContainEqual(expect.objectContaining({ view: 'tax_settings', file: null, status: 'could not be read' }));
    expect(zip['data/users.ndjson']).toBeDefined();
    // The export still counts as made.
    expect(app.zollify.db.prepare('SELECT COUNT(*) AS n FROM account_exports WHERE completedAt IS NOT NULL').get()).toEqual({ n: 1 });
  });

  it('are simply absent, and said to be, for an account that saved none', async () => {
    const { app } = await server();
    const owner = await ownerWithTax(app);

    const zip = await downloadExport(app, owner);

    expect(zip['data/tax_settings.json']).toBeUndefined();
    expect(manifestOf(zip).views).toContainEqual(expect.objectContaining({ view: 'tax_settings', status: 'nothing saved' }));
  });
});

describe('an export view in the registry', () => {
  const table = (view: object): AccountTable => ({ table: 'things', holds: 'Things', personal: 'none', onDelete: 'erase', onWipe: 'erase', export: { omit: 'Encrypted' }, exportView: view } as AccountTable);
  const read = (): null => null;

  it('needs a plain file name and a word on what it holds', () => {
    expect(() => collectAccountData([{ id: 'm', accountData: [table({ as: '../etc', holds: 'Settings', read })] }])).toThrow(/things has an export view without a plain file name/);
    expect(() => collectAccountData([{ id: 'm', accountData: [table({ as: 'thing_settings', holds: ' ', read })] }])).toThrow(/export view without/);
  });

  it('cannot take the name of a table', () => {
    expect(() => collectAccountData([{ id: 'm', accountData: [table({ as: 'users', holds: 'Settings', read })] }])).toThrow(/export view users of things has the name of a table/);
  });
});
