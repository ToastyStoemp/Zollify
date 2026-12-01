import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildGateway, setEnabled } from '@zollify/server-core';
import { plateAlerts, printFarmServerModule, REQUEST_TTL_MS } from '../modules/print-farm';

/**
 * Print Farm's server half: settings shared between devices, farm desks reporting their printers
 * and plates, and requests a desk takes once.
 */

const PASSWORD = 'correct horse battery staple';
const SECRET = 'test-secret-value-long-enough-for-signing';
const M = '/api/m/print-farm';
let app: FastifyInstance;
let dataDir: string;
let owner: string;
let staff: string;
let accountId: string;

const as = (t: string) => ({ authorization: `Bearer ${t}` });
const call = (method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, payload?: unknown, token = owner) =>
  app.inject({ method, url: `${M}${url}`, headers: as(token), ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });
const printer = (extra = {}) => ({ id: 'x1c', name: 'X1C', kind: 'bambu', state: 'printing', progress: 40, remainingMin: 55, job: 'Plate 3 · PLA Black · 12 parts', jobId: 'plate-3', ...extra });
const plate = { id: 'plate-3', label: 'Plate 3 · PLA Black · 12 parts', printerId: 'x1c', filament: 'PLA Black', items: { 'frog:green': 12 }, minutes: 95, state: 'printing' };
const status = (extra = {}) => ({ name: 'Print Farm', allowRemote: true, printers: [printer()], plates: [plate], counts: { 'frog:green': 24 }, linked: ['frog:green'], ...extra });

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'zollify-print-farm-'));
  process.env.OWNER_EMAIL = 'owner@example.test';
  process.env.OWNER_PASSWORD = PASSWORD;
  process.env.REQUIRE_CAPTCHA = '0';
  app = await buildGateway({
    dataDir,
    moduleStoreDir: join(dataDir, 'modules'),
    jwtSecret: SECRET,
    serverModules: [printFarmServerModule],
    defaultModules: ['print-farm'],
    allowedOrigins: [],
    requireHttps: false,
    trustProxy: false,
    logLevel: 'silent',
  });
  await app.ready();
  const login = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'owner@example.test', password: PASSWORD, deviceName: 'Test' } })).json();
  owner = login.accessToken;
  accountId = login.user.accountId;
  setEnabled(app.zollify.db, accountId, 'print-farm', true);
  const invite = await app.inject({ method: 'POST', url: '/api/invites', headers: as(owner), payload: { role: 'member' } });
  staff = (await app.inject({ method: 'POST', url: '/api/auth/register', payload: { email: 'helper@example.test', password: PASSWORD, inviteCode: invite.json().code } })).json().accessToken;
});

afterAll(async () => {
  await app.close();
  rmSync(dataDir, { recursive: true, force: true });
  delete process.env.REQUIRE_CAPTCHA;
});

describe('shared settings', () => {
  it('starts empty, and merges what a device changes into what the others set', async () => {
    expect((await call('GET', '/config')).json()).toEqual({ config: {}, updatedAt: 0 });
    await call('PUT', '/config', { target: 5, itemTargets: { 'frog:green': 8 }, spacing: 4 });
    const after = (await call('PUT', '/config', { hidden: ['owl:'], order: ['owl:', 'frog:green'], addToStock: true })).json();
    expect(after.config).toEqual({ target: 5, itemTargets: { 'frog:green': 8 }, spacing: 4, hidden: ['owl:'], order: ['owl:', 'frog:green'], addToStock: true });
    expect(after.updatedAt).toBeGreaterThan(0);
    expect((await call('GET', '/config')).json().config.target).toBe(5);
  });
  it('shares which Sourcing material each filament comes off', async () => {
    const after = (await call('PUT', '/config', { filamentMaterials: { 'pla black': { material: 'mat-pla-black', gramsPerUnit: 1 } } })).json();
    expect(after.config.filamentMaterials).toEqual({ 'pla black': { material: 'mat-pla-black', gramsPerUnit: 1 } });
    expect((await call('PUT', '/config', { filamentMaterials: { 'pla black': { material: 'x', gramsPerUnit: 0 } } })).statusCode).toBe(400);
  });
  it('takes only the settings it knows, in their shape', async () => {
    expect((await call('PUT', '/config', { target: -1 })).statusCode).toBe(400);
    expect((await call('PUT', '/config', { spacing: 80 })).statusCode).toBe(400);
    expect((await call('PUT', '/config', { models: {} })).statusCode).toBe(400);
  });
  it('lets anyone read them, but only owners and admins change them', async () => {
    expect((await call('GET', '/config', undefined, staff)).json().config.target).toBe(5);
    expect((await call('PUT', '/config', { target: 9 }, staff)).statusCode).toBe(403);
  });
});

describe('desks reporting', () => {
  it('lists each desk with what it reported, online while it keeps reporting', async () => {
    expect((await call('PUT', '/status/farm-1', status())).statusCode).toBe(200);
    const { desks } = (await call('GET', '/status', undefined, staff)).json();
    expect(desks).toHaveLength(1);
    expect(desks[0]).toMatchObject({ deviceId: 'farm-1', online: true, name: 'Print Farm', allowRemote: true, counts: { 'frog:green': 24 }, linked: ['frog:green'], printers: [{ id: 'x1c', state: 'printing' }], plates: [{ id: 'plate-3' }] });
    app.zollify.db.prepare('UPDATE print_farm_status SET updatedAt = ? WHERE deviceId = ?').run(Date.now() - 60_000, 'farm-1');
    expect((await call('GET', '/status')).json().desks[0].online).toBe(false);
  });
  it("keeps a printer's own errors, with where to look them up", async () => {
    const errors = [{ code: '0700_2000_0002_0001', text: 'AMS: error HMS 0700_2000_0002_0001', level: 'serious', url: 'https://wiki.bambulab.com/en/hms/home' }];
    expect((await call('PUT', '/status/farm-1', status({ printers: [printer({ state: 'paused', errors })] }))).statusCode).toBe(200);
    expect((await call('GET', '/status')).json().desks[0].printers[0].errors).toEqual(errors);
    expect((await call('PUT', '/status/farm-1', status({ printers: [printer({ errors: [{ text: 'x', url: 'not a url' }] })] }))).statusCode).toBe(400);
    await call('PUT', '/status/farm-1', status());
  });
  it('keeps what plates cost, in the account currency', async () => {
    expect((await call('PUT', '/status/farm-1', status({ currency: 'EUR', plates: [{ ...plate, grams: 120.5, cost: 2.41 }] }))).statusCode).toBe(200);
    const { desks } = (await call('GET', '/status')).json();
    expect(desks[0]).toMatchObject({ currency: 'EUR', plates: [{ grams: 120.5, cost: 2.41 }] });
    expect((await call('PUT', '/status/farm-1', status({ currency: 'euro' }))).statusCode).toBe(400);
    await call('PUT', '/status/farm-1', status());
  });
  it('notifies once when a plate is done, again for the next one, and when a print fails', async () => {
    const notes = () => app.inject({ method: 'GET', url: '/api/notifications', headers: as(owner) }).then((r) => r.json().notifications.filter((n: { kind: string }) => n.kind === 'print-farm'));
    const report = (p = {}) => call('PUT', '/status/farm-1', status({ printers: [printer(p)] }));
    await report({ state: 'finished', progress: 100 });
    await report({ state: 'finished', progress: 100 });
    // The printer dropped off the network a moment and came back with the same plate on the bed.
    await report({ state: 'offline' });
    await report({ state: 'finished', progress: 100 });
    expect(await notes()).toHaveLength(1);
    expect((await notes())[0]).toMatchObject({ title: 'Plate done on X1C - clear the bed', body: 'Plate 3 · PLA Black · 12 parts', level: 'low', link: '/m/print-farm' });
    // The next plate, finished without the printer going idle between: told again.
    await report({ state: 'finished', job: 'Plate 4 · PLA Black · 12 parts', jobId: 'plate-4' });
    expect(await notes()).toHaveLength(2);
    await report({ state: 'printing', jobId: 'plate-5' });
    await report({ state: 'failed', jobId: 'plate-5', message: 'Spaghetti detected' });
    await report({ state: 'failed', jobId: 'plate-5', message: 'Spaghetti detected' });
    expect(await notes()).toHaveLength(3);
    expect((await notes())[0]).toMatchObject({ title: 'Print failed on X1C', body: 'Spaghetti detected', level: 'normal' });
  });
  it('remembers what it told per printer, and forgets once the printer works again', () => {
    const told: string[] = [];
    const doc = (state: string, jobId = 'p1') => status({ printers: [printer({ state, jobId })] }) as unknown as Parameters<typeof plateAlerts>[0];
    const first = plateAlerts(doc('finished'), null, (n) => told.push(n.title));
    expect(first).toEqual({ x1c: 'finished:p1' });
    expect(plateAlerts(doc('finished'), { ...doc('finished'), plateAlerts: first }, (n) => told.push(n.title))).toEqual(first);
    // A report without that printer forgets nothing.
    expect(plateAlerts({ ...doc('idle'), printers: [] }, { ...doc('finished'), plateAlerts: first }, (n) => told.push(n.title))).toEqual(first);
    expect(plateAlerts(doc('idle'), { ...doc('finished'), plateAlerts: first }, (n) => told.push(n.title))).toEqual({});
    expect(told).toHaveLength(1);
  });
  it('turns away a report it does not understand', async () => {
    expect((await call('PUT', '/status/farm-1', { name: 'x' })).statusCode).toBe(400);
    expect((await call('PUT', '/status/farm-1', status({ printers: [printer({ kind: 'octoprint' })] }))).statusCode).toBe(400);
    expect((await call('PUT', '/status/farm-1', status({ plates: [{ ...plate, state: 'melted' }] }))).statusCode).toBe(400);
    expect((await call('PUT', '/status/farm-1', status({ printer: 'X1C' }))).statusCode).toBe(400);
  });
  it('lets only owners and admins remove a desk', async () => {
    expect((await call('DELETE', '/status/farm-1', undefined, staff)).statusCode).toBe(403);
    expect((await call('DELETE', '/status/farm-1')).statusCode).toBe(200);
    expect((await call('GET', '/status')).json().desks).toEqual([]);
  });
});

describe('requests', () => {
  it('queues a request that one desk takes, once, and says how it went', async () => {
    const made = await call('POST', '/requests', { kind: 'counts', counts: { 'frog:green': 4 } });
    expect(made.statusCode).toBe(201);
    const id = made.json().request.id;
    expect((await call('GET', '/requests?deviceId=farm-1')).json().requests.map((r: { id: string }) => r.id)).toEqual([id]);
    expect((await call('POST', `/requests/${id}/claim`, { deviceId: 'farm-1' })).statusCode).toBe(200);
    expect((await call('POST', `/requests/${id}/claim`, { deviceId: 'farm-2' })).statusCode).toBe(409);
    expect((await call('GET', '/requests?deviceId=farm-2')).json().requests).toEqual([]);
    expect((await call('POST', `/requests/${id}/outcome`, { status: 'done', result: 'Copies set: 4 of 1 item.' })).statusCode).toBe(200);
    expect((await call('POST', `/requests/${id}/outcome`, { status: 'done' })).statusCode).toBe(409);
    expect((await call('GET', '/requests')).json().requests[0]).toMatchObject({ id, kind: 'counts', status: 'done', takenBy: 'farm-1', payload: { counts: { 'frog:green': 4 } } });
  });
  it('keeps a request for one desk away from the others', async () => {
    const id = (await call('POST', '/requests', { kind: 'start', deviceId: 'farm-1', printerId: 'x1c' })).json().request.id;
    expect((await call('GET', '/requests?deviceId=farm-2')).json().requests).toEqual([]);
    expect((await call('POST', `/requests/${id}/claim`, { deviceId: 'farm-2' })).statusCode).toBe(409);
    expect((await call('POST', `/requests/${id}/claim`, { deviceId: 'farm-1' })).statusCode).toBe(200);
    expect((await call('POST', `/requests/${id}/outcome`, { status: 'refused', result: 'Starting prints from Zollify is off on this desk.' })).statusCode).toBe(200);
  });
  it('lets a request nobody took expire, rather than print late', async () => {
    const id = (await call('POST', '/requests', { kind: 'start' })).json().request.id;
    app.zollify.db.prepare('UPDATE print_farm_requests SET createdAt = ? WHERE id = ?').run(Date.now() - REQUEST_TTL_MS - 1000, id);
    expect((await call('GET', '/requests?deviceId=farm-1')).json().requests).toEqual([]);
    expect((await call('POST', `/requests/${id}/claim`, { deviceId: 'farm-1' })).statusCode).toBe(409);
    expect((await call('GET', '/requests')).json().requests.find((r: { id: string }) => r.id === id).status).toBe('expired');
  });
  it('takes requests from owners and admins only, and only ones it understands', async () => {
    expect((await call('POST', '/requests', { kind: 'plan' }, staff)).statusCode).toBe(403);
    expect((await call('POST', '/requests', { kind: 'reboot' })).statusCode).toBe(400);
    expect((await call('POST', '/requests', { kind: 'plan', deviceId: null })).json().request).toMatchObject({ kind: 'plan', deviceId: null, payload: {} });
    expect((await call('POST', '/requests', { kind: 'fill', how: 'target' })).json().request.payload).toEqual({ how: 'target' });
    expect((await call('POST', '/requests', { kind: 'fill', how: 'forecast' })).json().request.payload).toEqual({ how: 'forecast' });
    expect((await call('POST', '/requests', { kind: 'fill', how: 'everything' })).statusCode).toBe(400);
    expect((await call('POST', '/requests', { kind: 'counts', counts: { 'frog:green': -2 } })).statusCode).toBe(400);
    expect((await call('POST', `/requests/nope/claim`, {})).statusCode).toBe(400);
    expect((await call('POST', `/requests/nope/outcome`, { status: 'maybe' })).statusCode).toBe(400);
  });
});
