import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { erased, type ModuleContext, type ServerModule, withUser } from '@zollify/server-core';

/**
 * Print Farm - the server half. Print Farm is the desktop app that runs the 3D printers
 * (apps/print-farm); this module lets the account see and steer it from any device:
 *
 * - **Shared settings** (one document per account): targets, hidden items, order, the spacing
 *   between parts on a plate. A change is a patch of top-level fields merged into the document,
 *   so two devices changing different settings never overwrite each other. The model library is
 *   not here: its files only mean something on the computer they are on.
 * - **Status** (one row per farm desk): what a desk reports every few seconds - its printers,
 *   the plates queued, the copies wanted. A desk that stops reporting shows as offline.
 * - **Requests**: what someone asks a desk to do from another device - set the copies wanted,
 *   fill them to target, plan plates, or start a plate. A desk claims a request (one desk, once),
 *   does it and says how it went. Starting a print on request is the desk's to allow: a desk that
 *   has not switched it on refuses.
 *
 * Nothing pushes to a desk: it polls, and so does the web module while it is open.
 */

export const PRINT_FARM_MODULE_ID = 'print-farm';
/** A desk that has not reported for this long shows as offline. */
export const ONLINE_MS = 45_000;
/** A request nobody took within this long expires: the desk was off, and printing later would surprise. */
export const REQUEST_TTL_MS = 10 * 60_000;

function migrate(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS print_farm_config (
      accountId TEXT PRIMARY KEY,
      doc       TEXT NOT NULL,
      updatedAt INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS print_farm_status (
      accountId TEXT NOT NULL,
      deviceId  TEXT NOT NULL,
      doc       TEXT NOT NULL,
      updatedAt INTEGER NOT NULL,
      PRIMARY KEY (accountId, deviceId)
    );
    CREATE TABLE IF NOT EXISTS print_farm_requests (
      accountId TEXT NOT NULL,
      id        TEXT NOT NULL,
      deviceId  TEXT,
      kind      TEXT NOT NULL,
      payload   TEXT NOT NULL,
      status    TEXT NOT NULL,
      result    TEXT NOT NULL DEFAULT '',
      takenBy   TEXT,
      createdBy TEXT NOT NULL,
      createdAt INTEGER NOT NULL,
      updatedAt INTEGER NOT NULL,
      PRIMARY KEY (accountId, id)
    );
    CREATE INDEX IF NOT EXISTS idx_print_farm_requests_open ON print_farm_requests(accountId, status, createdAt);
  `);
}

const Count = z.number().int().min(0).max(999);
/** An item: "productId:variantId". */
const Key = z.string().min(1).max(120);
/** The settings that are shared. Each is optional: a patch names only what changed. */
export const ConfigPatch = z
  .object({
    target: Count,
    itemTargets: z.record(Key, Count),
    hidden: z.array(Key).max(5000),
    order: z.array(Key).max(5000),
    addToStock: z.boolean(),
    /** Millimetres between parts on a plate. */
    spacing: z.number().min(0).max(50),
    /** Per filament (its name in lower case): the Sourcing material it comes off, and grams per unit of that material. */
    filamentMaterials: z.record(z.string().max(80), z.object({ material: z.string().min(1).max(120), gramsPerUnit: z.number().positive().max(100_000) }).strict()),
  })
  .partial()
  .strict();
export type PrintFarmConfig = z.infer<typeof ConfigPatch>;

const Printer = z.object({
  id: z.string().min(1).max(60),
  name: z.string().max(80),
  kind: z.enum(['bambu', 'prusalink', 'moonraker']),
  state: z.enum(['offline', 'idle', 'busy', 'printing', 'paused', 'finished', 'failed']),
  progress: z.number().min(0).max(100).optional(),
  remainingMin: z.number().int().min(0).max(100_000).optional(),
  /** The plate's label ("Plate 3 · PLA Black · 12 parts"). */
  job: z.string().max(160).optional(),
  /** The plate's id, so a finished plate is told once. */
  jobId: z.string().max(80).optional(),
  /** The printer's error, or what it waits for. */
  /** The printer's own errors: its code, in words where it gives some, how serious, where the maker explains it. */
  errors: z
    .array(z.object({ text: z.string().max(200), code: z.string().max(40).optional(), level: z.enum(['fatal', 'serious', 'common', 'info']).optional(), url: z.string().url().max(200).optional() }).strict())
    .max(8)
    .optional(),
  message: z.string().max(300).optional(),
  /** What is loaded, as the user named it. */
  filament: z.string().max(80).optional(),
  nozzle: z.number().optional(),
  bed: z.number().optional(),
});

const Plate = z.object({
  id: z.string().min(1).max(80),
  label: z.string().max(160),
  printerId: z.string().max(60).nullable(),
  filament: z.string().max(80),
  items: z.record(Key, Count),
  minutes: z.number().int().min(0).max(100_000).optional(),
  /** Filament it takes (the slicer's figure), and what that costs at its material's price. */
  grams: z.number().min(0).max(1_000_000).optional(),
  cost: z.number().min(0).max(1_000_000).optional(),
  state: z.enum(['queued', 'slicing', 'sliced', 'sending', 'printing', 'done', 'failed']),
  message: z.string().max(300).optional(),
});

/** What a desk reports: free-form for the web module to show, bounded in size. */
const Status = z
  .object({
    name: z.string().max(80),
    version: z.string().max(40).optional(),
    email: z.string().max(200).optional(),
    allowRemote: z.boolean(),
    /** The account's currency the costs are in. */
    currency: z.string().regex(/^[A-Z]{3}$/).optional(),
    printers: z.array(Printer).max(50),
    /** The queue of generated plates. */
    plates: z.array(Plate).max(300),
    /** Copies wanted per item. */
    counts: z.record(Key, Count).default({}),
    /** The items that have a model in this desk's library. */
    linked: z.array(Key).max(5000).default([]),
    busy: z.string().max(200).optional(),
    error: z.string().max(500).optional(),
  })
  .strict();
type StatusDoc = z.infer<typeof Status> & { plateAlerts?: Record<string, string> };

/**
 * Tells the account when a printer finishes a plate (the bed waits to be cleared) or a print
 * fails, once per plate (`plateAlerts` remembers what was told per printer, over restarts and
 * reports without that printer). A printer that goes back to work forgets it. The alerts to keep.
 */
export function plateAlerts(now: StatusDoc, was: StatusDoc | null, notify: (n: { title: string; body: string; link: string; kind: string; level: 'low' | 'normal' }) => void): Record<string, string> {
  const alerts = { ...(was?.plateAlerts ?? {}) };
  for (const p of now.printers) {
    if (p.state !== 'finished' && p.state !== 'failed') {
      // Offline says nothing new: a finished plate seen again after a blip is not told twice.
      if (p.state !== 'offline') delete alerts[p.id];
      continue;
    }
    const told = `${p.state}:${p.jobId ?? ''}`;
    if (alerts[p.id] === told) continue;
    alerts[p.id] = told;
    if (p.state === 'finished') {
      notify({ title: `Plate done on ${p.name} - clear the bed`, body: p.job || 'The plate is finished.', link: '/m/print-farm', kind: 'print-farm', level: 'low' });
    } else {
      notify({ title: `Print failed on ${p.name}`, body: p.message || p.job || 'The printer stopped with an error.', link: '/m/print-farm', kind: 'print-farm', level: 'normal' });
    }
  }
  return alerts;
}

const DeviceId = z.string().max(120).nullable().optional();
const RequestBody = z.discriminatedUnion('kind', [
  /** Set the copies wanted; items not named go to 0. */
  z.object({ kind: z.literal('counts'), deviceId: DeviceId, counts: z.record(Key, Count) }),
  /** Fill the copies wanted up to target from stock, as the desk's own Fill button does. */
  z.object({ kind: z.literal('fill'), deviceId: DeviceId, how: z.enum(['target', 'last-event', 'forecast']) }),
  /** Generate build plates from the copies wanted. */
  z.object({ kind: z.literal('plan'), deviceId: DeviceId }),
  /** Start the next queued plate on that printer, or on every idle printer. */
  z.object({ kind: z.literal('start'), deviceId: DeviceId, printerId: z.string().max(60).optional() }),
]);
const Outcome = z.object({ status: z.enum(['done', 'failed', 'refused']), result: z.string().max(500).default('') });
const Claim = z.object({ deviceId: z.string().min(1).max(120) });

const RANK: Record<string, number> = { member: 0, admin: 1, owner: 2 };
const isAdmin = (role: string): boolean => (RANK[role] ?? 0) >= RANK.admin!;

export function readConfig(db: Database.Database, accountId: string): { config: PrintFarmConfig; updatedAt: number } {
  const row = db.prepare('SELECT doc, updatedAt FROM print_farm_config WHERE accountId = ?').get(accountId) as { doc: string; updatedAt: number } | undefined;
  return row ? { config: JSON.parse(row.doc) as PrintFarmConfig, updatedAt: row.updatedAt } : { config: {}, updatedAt: 0 };
}

interface RequestRow {
  id: string;
  deviceId: string | null;
  kind: string;
  payload: string;
  status: string;
  result: string;
  takenBy: string | null;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}
const requestView = (r: RequestRow) => ({ ...r, payload: JSON.parse(r.payload) as Record<string, unknown> });

function routes(ctx: ModuleContext): FastifyPluginAsync {
  return async (app) => {
    const { db } = ctx;
    const forbidden = { error: 'forbidden', message: 'Only owners and admins can change Print Farm or send it requests.' };
    /** Requests left untaken too long, closed as expired rather than printed late. */
    const expire = (accountId: string): void => {
      const now = Date.now();
      db.prepare("UPDATE print_farm_requests SET status = 'expired', result = 'No desk took it in time.', updatedAt = ? WHERE accountId = ? AND status = 'pending' AND createdAt < ?").run(now, accountId, now - REQUEST_TTL_MS);
    };

    app.get('/config', async (req) => readConfig(db, ctx.identity(req).accountId));

    /** Merges the named settings into the account's document, the rest as it was. */
    app.put('/config', async (req, reply) => {
      const who = ctx.identity(req);
      if (!isAdmin(who.role)) return reply.code(403).send(forbidden);
      const patch = ConfigPatch.safeParse(req.body);
      if (!patch.success) return reply.code(400).send({ error: 'invalid_request', message: 'Check the Print Farm settings.' });
      const merge = db.transaction(() => {
        const { config } = readConfig(db, who.accountId);
        const next = { ...config, ...patch.data };
        const now = Date.now();
        db.prepare('INSERT INTO print_farm_config (accountId, doc, updatedAt) VALUES (?, ?, ?) ON CONFLICT(accountId) DO UPDATE SET doc = excluded.doc, updatedAt = excluded.updatedAt').run(who.accountId, JSON.stringify(next), now);
        return { config: next, updatedAt: now };
      });
      return merge();
    });

    app.put<{ Params: { deviceId: string } }>('/status/:deviceId', async (req, reply) => {
      const who = ctx.identity(req);
      const body = Status.safeParse(req.body);
      if (!body.success || req.params.deviceId.length > 120) return reply.code(400).send({ error: 'invalid_request', message: 'Check the status report.' });
      const before = db.prepare('SELECT doc FROM print_farm_status WHERE accountId = ? AND deviceId = ?').get(who.accountId, req.params.deviceId) as { doc: string } | undefined;
      const was = before ? (JSON.parse(before.doc) as StatusDoc) : null;
      // A plate done (the bed to clear) or a print failed: tell the devices that asked.
      const alerts = plateAlerts(body.data, was, (n) => ctx.notify(who.accountId, n));
      db.prepare('INSERT INTO print_farm_status (accountId, deviceId, doc, updatedAt) VALUES (?, ?, ?, ?) ON CONFLICT(accountId, deviceId) DO UPDATE SET doc = excluded.doc, updatedAt = excluded.updatedAt').run(who.accountId, req.params.deviceId, JSON.stringify({ ...body.data, plateAlerts: alerts }), Date.now());
      return { ok: true };
    });

    /** Every desk that ever reported, newest first, with whether it is online now. */
    app.get('/status', async (req) => {
      const rows = db.prepare('SELECT deviceId, doc, updatedAt FROM print_farm_status WHERE accountId = ? ORDER BY updatedAt DESC').all(ctx.identity(req).accountId) as { deviceId: string; doc: string; updatedAt: number }[];
      const now = Date.now();
      return { now, desks: rows.map((r) => ({ deviceId: r.deviceId, updatedAt: r.updatedAt, online: now - r.updatedAt < ONLINE_MS, ...(JSON.parse(r.doc) as object) })) };
    });

    app.delete<{ Params: { deviceId: string } }>('/status/:deviceId', async (req, reply) => {
      const who = ctx.identity(req);
      if (!isAdmin(who.role)) return reply.code(403).send(forbidden);
      db.prepare('DELETE FROM print_farm_status WHERE accountId = ? AND deviceId = ?').run(who.accountId, req.params.deviceId);
      return { ok: true };
    });

    /** Asks a desk (or whichever desk takes it first) to set its counts, fill, plan or start. */
    app.post('/requests', async (req, reply) => {
      const who = ctx.identity(req);
      if (!isAdmin(who.role)) return reply.code(403).send(forbidden);
      const body = RequestBody.safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: 'invalid_request', message: 'Say what the desk should do.' });
      const { kind, deviceId, ...payload } = body.data;
      const now = Date.now();
      const id = randomUUID();
      db.prepare('INSERT INTO print_farm_requests (accountId, id, deviceId, kind, payload, status, createdBy, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        who.accountId, id, deviceId ?? null, kind, JSON.stringify(payload), 'pending', who.userId, now, now,
      );
      return reply.code(201).send({ request: requestView(db.prepare('SELECT * FROM print_farm_requests WHERE accountId = ? AND id = ?').get(who.accountId, id) as RequestRow) });
    });

    /** The latest requests, for the web module; with `deviceId`, the ones still waiting for that desk. */
    app.get<{ Querystring: { deviceId?: string } }>('/requests', async (req) => {
      const who = ctx.identity(req);
      expire(who.accountId);
      const rows = req.query.deviceId
        ? (db.prepare("SELECT * FROM print_farm_requests WHERE accountId = ? AND status = 'pending' AND (deviceId IS NULL OR deviceId = ?) ORDER BY createdAt").all(who.accountId, req.query.deviceId) as RequestRow[])
        : (db.prepare('SELECT * FROM print_farm_requests WHERE accountId = ? ORDER BY createdAt DESC LIMIT 20').all(who.accountId) as RequestRow[]);
      return { requests: rows.map(requestView) };
    });

    /** A desk takes a request: only one desk, once. 409 when another took it or it is no longer open. */
    app.post<{ Params: { id: string } }>('/requests/:id/claim', async (req, reply) => {
      const who = ctx.identity(req);
      const body = Claim.safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: 'invalid_request' });
      expire(who.accountId);
      const res = db
        .prepare("UPDATE print_farm_requests SET status = 'taken', takenBy = ?, updatedAt = ? WHERE accountId = ? AND id = ? AND status = 'pending' AND (deviceId IS NULL OR deviceId = ?)")
        .run(body.data.deviceId, Date.now(), who.accountId, req.params.id, body.data.deviceId);
      if (!res.changes) return reply.code(409).send({ error: 'not_open', message: 'Another desk took it, or it is no longer open.' });
      return { ok: true };
    });

    /** The desk that took a request says how it went. */
    app.post<{ Params: { id: string } }>('/requests/:id/outcome', async (req, reply) => {
      const who = ctx.identity(req);
      const body = Outcome.safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: 'invalid_request' });
      const res = db
        .prepare("UPDATE print_farm_requests SET status = ?, result = ?, updatedAt = ? WHERE accountId = ? AND id = ? AND status = 'taken'")
        .run(body.data.status, body.data.result, Date.now(), who.accountId, req.params.id);
      if (!res.changes) return reply.code(409).send({ error: 'not_taken', message: 'That request is not being worked on.' });
      return { ok: true };
    });
  };
}

export const printFarmServerModule: ServerModule = {
  id: PRINT_FARM_MODULE_ID,
  // Anyone may see the desks; changing settings and sending requests is checked per route (admins).
  minRole: 'member',
  migrate,
  routes,
  accountData: [
    erased('print_farm_config', 'Print farm settings', 'none', 'rows'),
    erased('print_farm_status', 'What each print farm desk last reported (printers, plates, copies wanted)', 'none', 'rows'),
    withUser(
      erased('print_farm_requests', 'Requests sent to a print farm desk, with who sent and who took them', 'staff', 'rows'),
      { retain: { reason: 'A request belongs to the farm and must still be carried out; the id names nobody once the user is gone', period: 'until the account is deleted or wiped' } },
      'createdBy = @userId',
    ),
  ],
};
