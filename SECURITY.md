# Security baseline

Status of the twenty-point checklist against what is actually in the repository.
Each item says **where** it is enforced, so a claim can be checked rather than
taken on trust. Items that are only partly done say so - an overstated control
is worse than a missing one, because nobody goes back to finish it.

Legend: **Done** · **Partial** - works but has a named gap · **Open** - not built yet.

---

## 1. Hide API keys - Done (by architecture)

No integration key ever reaches a browser. Tenant credentials (Lexware, Shopify,
myPOS, SumUp, Anthropic) live server-side and are used only by server module
halves, which is one of the reasons server modules are **deployed with the
gateway rather than loaded at runtime**: downloaded code must never run in the
process that holds them.

`apps/server/.env.example` documents every variable; `.env` is gitignored.

## 2. Purge Git secrets - Done (for this repo)

Zollify starts as a fresh repository with no imported history, so there is no
secret-bearing past to purge. `.gitignore` excludes `.env*` (except the example),
`*.pem`, `*.key`, `secrets.json`, and the server's `data/` directory.

> **Carry-over task:** the old Zoll* repositories are *not* covered by this. Scan
> those before archiving, and rotate anything found. Zollify re-enters all keys
> fresh, so rotation costs nothing here.

## 3. Use public DB key - Done (not applicable in this shape)

There is no browser-accessible database. The client holds no database
credentials at all; it reaches SQLite only through authenticated gateway routes.
The equivalent risk - a privileged key shipped to the client - cannot occur.

## 4. Row-level security - Done

`accountId` is the row-level boundary and is taken from the **verified token**,
never from a request body or query:

- `packages/server-core/src/app.ts` → `identityOf()` derives `{ userId, accountId, role, allowedEventIds }` from JWT claims.
- Every module route receives that identity via `ModuleContext.identity(req)`.
- Queries filter on it - see `apps/server/src/modules/tax.ts`, where both routes scope by `accountId`.

Helper scoping (`allowedEventIds`) rides along in the same object.

## 5. Encrypt sensitive data - Done

`packages/server-core/src/secretbox.ts` (AES-256-GCM, key derived from the JWT
secret) encrypts secrets at rest. Password hashes are argon2id, not encryption,
which is correct.

`makeSecretBox` now takes a salt, so each domain derives a **different key from
the same secret** - the TOTP key and a module's credential key are not the same
key. The default salt is the original one, since changing it would make existing
TOTP blobs undecryptable.

The first module to hold a real credential uses it: Shopify's Admin API token is
stored as an encrypted blob under the `zollify-module-credentials-v1` salt, is
never returned to the client, and never leaves the server process.

> **Standing rule:** anything credential-shaped a server module stores goes
> through `secretbox`. Plain config (a shop domain, an API version) does not.

## 6. Enforce server-side auth - Done

Authentication is a gateway-level hook, not a per-route decision:

```
app.register(async (api) => {
  api.addHook('onRequest', app.authenticate);   // every /api route
  registerModuleRoutes(...);
  mountServerModules(...);
}, { prefix: '/api' });
```

The client's route guards (`apps/web/src/router.ts`) exist for UX. They are not
a control, and the code says so.

## 7. Lock record access - Done

`packages/server-core/src/modules/mount.ts` gates every module route **once,
centrally**, before any module code runs:

1. Authenticated (inherited from the gateway hook).
2. The account has the module enabled → otherwise `402 module_not_enabled`.
3. The caller meets the module's `minRole` → otherwise `403`.

A module physically cannot forget these, which is the only way the property
survives new modules being added.

## 8. Block field tampering - Done

- Input is parsed with zod schemas (`routes/modules.ts`, `modules/tax.ts`); unknown fields are dropped rather than trusted.
- Identity fields (`accountId`, `role`, `userId`) are never read from client input.
- The module-toggle route additionally requires `admin`, so a helper cannot enable a module for themselves.
- Client-declared module ids are validated against the server's published store - a request cannot invent one.

## 9. Secure session cookies - Done

The access token is held in memory only and never written to `localStorage`.
The refresh token never reaches JavaScript: `refresh-cookie.ts` moves it out of
the response body into an **httpOnly, Secure, SameSite=Strict** cookie scoped to
`/api/auth`, and injects it back on the way in so the ported route still sees
the field it expects.

Adapting the transport rather than rewriting `auth.ts` keeps single-use
rotation, per-flavor TTLs and device carry-forward exactly as they were proven
in ZollTool. The hooks are registered on the instance, not per route, so a new
auth route cannot forget to participate.

On the client, `credentials: 'same-origin'` is forced on every request so the
cookie can never be attached cross-origin, and concurrent refreshes are
coalesced - otherwise a page load firing six requests would rotate the token six
times and invalidate its own session.

This matters more here than in a typical app: runtime-loaded modules execute in
this origin. An XSS bug can at worst borrow a 15-minute access token; it cannot
read an httpOnly cookie at all.

**Covered by tests** that drive the real gateway: no `refreshToken` in any auth
response body, correct cookie attributes, refresh working from the cookie alone,
rotation on every refresh, replay of a rotated token refused, and the `Secure`
flag following the HTTPS setting.

> A native shell opts out with `x-zollify-client: native` and keeps the token on
> the device: from app 6.0 in the Keystore-backed `SecureStore` plugin (see
> "The Android device" below); an APK before 6.0 kept it in `localStorage`.

## 10. Hash passwords - Done

argon2id via the `argon2` package, ported unchanged. Login verifies against a
constant dummy hash when the email is unknown, so a missing user costs the same
time as a wrong password and the timing side-channel that would reveal which
emails exist stays closed.

## 11. Rate limit login - Done

`@fastify/rate-limit` is registered globally (300/min) with `keyGenerator` set to
the real client IP - behind a proxy, the default would put every request in one
bucket and the limiter would protect nothing. `trustProxy` is configurable so the
forwarded address is only believed when a proxy is genuinely in front.

> Auth routes should carry a tighter bucket than the global one; the ported
> `auth.ts` has its own attempt handling, which should be reviewed against the
> new limiter rather than assumed to compose.

## 12. Bot protection - Done

`packages/server-core/src/captcha.ts` is ported and issues/verifies challenges on
the auth paths.

## 13. Parameterise queries - Done

Every query uses `better-sqlite3` prepared statements with bound parameters.
There is no string-concatenated SQL anywhere in the repository, including the
new entitlements and Tax code.

## 14. Validate all input - Done (new code) / ongoing

zod schemas guard new route boundaries. The default `bodyLimit` is 8 MB (`ZOLLIFY_MAX_BODY_MB`); routes that take files set their own, see §16. Module ids are
constrained by pattern (`/^[a-z][a-z0-9-]*$/`) both in `defineModule` and at the
toggle route.

> Ported routes (`sync`, `devices`, `admin`) carry ZollTool's own validation;
> they should be re-reviewed as each is brought into use.

## 15. Escape user content - Done

- Vue escapes interpolated text; there is no `v-html` anywhere in the repository.
- Toast messages come from modules and are bound as text, never markup.
- Generated customs documents are rendered in a **sandboxed iframe** via `srcdoc`
  (`modules/customs-ch/src/views/DocumentsView.vue`, `modules/customs-de/src/views/DocumentsView.vue`)
  rather than injected into the shell's DOM - so even self-generated HTML cannot reach the session.

## 16. Restrict file uploads - Done

One mechanism, used by every path that takes file content. What a purpose may
be is defined once in `packages/shared/src/upload-limits.ts` (`UPLOAD_PURPOSES`:
allowed types, a size cap per type), so the app and the server refuse the same
files; the server half is `packages/server-core/src/upload-limits.ts`.

- **The type comes from the bytes.** `sniffFileKind()` reads magic bytes (PNG,
  JPEG, WebP, GIF, HEIC, PDF, zip, old Excel, PSD, TIFF, EPS, and text). The
  client's Content-Type and the filename are never believed: a claim the bytes
  contradict is a `415 type_mismatch`, and the stored type is the proven one.
- **No markup, ever.** HTML, SVG and XML (anything that opens with a tag) are
  refused for every purpose, even labelled `image/png`; names ending `.html`,
  `.svg`, `.js`, `.exe` and similar are refused over any bytes. Files are not
  served raw today (they come back as base64 JSON for the app to open as a
  blob); `downloadHeaders()` gives any future raw route `Content-Disposition:
  attachment`, `nosniff` and a sandboxing CSP.
- **Clear errors.** `400` empty or unreadable, `413` too large (names the
  limit), `415` wrong type (names what is allowed), each with a `message` the
  UI shows as it stands. A body over its route limit gets the same shape.
- **Caps** (defaults): pictures 5 MB, PDFs 10 MB, the invoice scanner 5 MB,
  design files 25 MB, receipt logo 256 KB; event text files 2 MB.
- **Body limits match, and bite early.** Every route that takes a file sets its
  Fastify `bodyLimit` from the file cap (`base64BodyLimit`); Fastify refuses a
  larger `Content-Length` before reading any of it, and counts streamed bytes
  otherwise. The default for everything else is 8 MB (`ZOLLIFY_MAX_BODY_MB`),
  the sync push is 8 MB (devices batch under 4 MB), and unauthenticated
  requests stay capped at 256 KB. There is no multipart parser registered, so
  there is no multipart surface (`fileSize`, `files`, `fields` limits would
  need setting if one is ever added).
- **Account quota.** `checkQuota()` counts event files, ledger invoices and
  sourcing files together against `ZOLLIFY_ACCOUNT_STORAGE_MB` (default 500);
  a replaced file frees its own bytes first. A module that stores files adds
  its table with `addStorageSource()`. Events hold at most
  `ZOLLIFY_EVENT_FILES_MAX` files (default 20).
- **Enforced at:** event files `packages/server-core/src/routes/event-files.ts`;
  ledger invoices, invoice scanning and voucher PDFs `apps/server/src/modules/tax/index.ts`;
  design files and proofs `apps/server/src/modules/sourcing.ts`; receipt logo
  `apps/server/src/modules/receipts.ts`. A new upload route calls
  `decodeUpload()` and `checkQuota()` and sets its `bodyLimit`.
- **In the browser** the same rules run before anything is read or sent
  (`checkPickedFile()`): event attachments, ledger invoices and scans, the
  logo, product photos, design files, the backup restore, the ZollTool zip
  import, payments exports, booth layouts and key files. Imports are parsed on
  the device and never uploaded as files; their caps bound memory, not storage.
- Stored files are kept as BLOBs or under the data directory by account and
  generated id, never on the served static root and never by a caller-chosen
  filename. Product photos reach the server only as small re-encoded thumbnails
  in sync ops.

> **Known limits:** zip-based types (docx, xlsx, pkpass) are verified as zip
> archives, not opened to confirm their inner structure. Event files stored
> before this change keep the type the client claimed then.

## 17. Trim API responses - Partial

`toAuthUser()` maps database rows to a narrow shape, so `passwordHash`,
`totpSecret` and `recoveryCodes` never leave the server. `PublishedModule.filePath`
is stripped by `toDescriptor()` so server paths are not disclosed. Logs redact
`authorization`, `cookie`, `password`, `totp`, `recoveryCode` and `apiKey`.

> **Gap:** there are no response schemas yet. Adding Fastify serialiser schemas
> would make trimming structural instead of a convention each route must follow.

## 18. Security headers - Done

`@fastify/helmet` in `app.ts` sets CSP, HSTS, referrer policy, COOP and CORP.
The CSP is worth reading closely:

```
scriptSrc: ["'self'", 'blob:']
```

`blob:` is required because runtime modules are executed as ES modules from a
blob URL. It is deliberately the **only** relaxation - no CDNs, no `unsafe-inline`
script, no `unsafe-eval`. Combined with §20 below, the only code that can run is
code this server published and the client hash-verified.

## 19. Force HTTPS - Done

An `onRequest` hook rejects non-HTTPS requests (honouring `x-forwarded-proto`
when behind a proxy), and HSTS is set with `includeSubDomains` and `preload`.
Disabling it is an explicit opt-out (`ZOLLIFY_REQUIRE_HTTPS=0`) intended only for
local HTTP development.

## 20. Scan dependencies - Done

`npm run audit:deps` runs `npm audit --audit-level=moderate`, and
`.github/workflows/ci.yml` runs it on every push and pull request as its own
job - so a newly-disclosed advisory reports as an audit failure rather than
masking a real regression in the build.

CI also typechecks, tests, and builds both the module bundles and the web app.
Building the modules in CI is deliberate: a module that compiles but fails to
bundle would otherwise only be discovered when someone tried to publish it.

This matters more than usual here - a compromised dependency inside a module
bundle executes in the user's session, in the same origin as their access
token.

---

## Beyond the checklist: runtime module integrity

Runtime loading introduces a risk the twenty points do not cover, so it gets its
own controls:

1. **Published hash.** The server hashes each bundle at boot (`modules/registry.ts`) and publishes the SHA-256.
2. **Verify before store.** `putCached()` refuses to write a bundle whose content does not match the published hash.
3. **Verify before execute.** `verifyCached()` re-checks on every load, so tampering with IndexedDB after the fact is caught too.
4. **Immutable per version.** Cache keys are `<moduleId>@<version>` and are never overwritten, so a half-written update cannot replace a working module mid-convention.
5. **Identity check.** The loader refuses a bundle whose declared `id` differs from the one the registry served it as - otherwise a swapped bundle could mount under another module's namespace, and therefore its database and HTTP prefix.
6. **No traversal.** Bundle file paths are resolved from the in-memory store, never from the request URL.

**Known and accepted:** a loaded module runs with full application privileges,
including the user's session. That is acceptable while every module is
first-party. It becomes the central problem the day the SDK is published to
third parties, and would need real isolation (a worker or iframe boundary with a
message-passing SDK) before that happens.

---

## Beyond the checklist: the Android device

### What is on the device and how it is protected (app 6.0)

| What | Where | Holds | Protection |
|---|---|---|---|
| Refresh token, till grants, offline PIN and badge checks | `SecureStore` plugin (`SecureStorePlugin.kt`, `secure-store.ts`) | credentials | AES-256-GCM, key non-exportable in the Android Keystore, ciphertext in a private file; no backup, no device transfer |
| Catalogue, sales, outbox, customers, module data | WebView IndexedDB `zollify_<account>_*` | business and customer personal data | app-private storage; device encryption; no backup; removed on sign-out once synced |
| Who signed in, settings, cached module list, server address | WebView `localStorage` | ids, role, profile (no token) | app-private; no backup; account keys removed on sign-out |
| Module bundles | IndexedDB `zollify_module_cache` | code (SHA-256 checked before store and before run) | removed when the last account leaves |
| Shared receipts and exports | `cache/shared/` | customer personal data | only this folder is shareable (`file_paths.xml`); dropped after a day and on sign-out |
| Downloaded APK | `cache/updates/` | code | https only, SHA-256 checked at download and again before install |
| Content (web) updates | Capgo bundle store | code | checksum enforced by the plugin; only a path on the device's own https server |

**Sign-out and removal.** Signing out removes the account's credentials and -
once nothing waits to be synced - its data. When an admin removes the device
(the server answers `removed: "device"`), the credentials go at once and the
data too, *unless unsynced sales wait*: those are the merchant's bookkeeping
records and are never deleted by a remote action. The app is then locked
behind sign-in and says how many changes wait; signing in to the same account
sends them. Signing one colleague out of a shared till drops only their grant.

**Network.** Release builds refuse cleartext (`network_security_config.xml`);
the sign-in screen refuses plain http to a public host and asks before using
it for a server on the local network (debug builds and APKs before 6.0 only -
a 6.0 release build cannot use http at all). The ISRG roots are bundled for
Android 7 and the Carbon.

**Backups.** None: `allowBackup="false"` plus explicit rules for Android 11-
and 12+ (where device transfer ignores `allowBackup`). A new tablet signs in
and syncs. The in-app Backup & restore export is a deliberate file and is
unaffected.

**Offline PIN.** PBKDF2-SHA256, 210,000 iterations, 16-byte random salt; PINs
are 4-8 digits (`device-users.ts`). Five wrong PINs in a row turn offline
unlocking off until the next online unlock - but that counter lives in the
same record as the hash, so someone who has the record can guess without
limit: about 10^4 x 210,000 HMAC-SHA256 for a 4-digit PIN, seconds to minutes
on a GPU. A slower KDF would not change that order of magnitude for a 4-digit
space and would make unlocking slow on a Carbon, so it is not raised; the
record is protected by the Keystore store instead, and an offline-unlocked
person never acts with more than the device's own role. Next step if wanted:
mix a Keystore-held HMAC key into the check, so a copied record cannot be
attacked off the device.

### Residual risks

- **A hostile module.** Code running in the page can call the `SecureStore`
  plugin exactly as the app does: same-origin modules are trusted by design.
  The store protects against backups, other apps, forensic copies and
  accidental exposure, not against code the app chose to run.
- **A rooted or compromised device** can read the app's memory and run code as
  the app; nothing on the device survives that.
- **An unlocked tablet** is the account, as far as the device knows. Use a
  screen lock; devices that ship with Android 10 or later must encrypt
  storage (most from Android 7 already do). The till lock (PINs) limits who acts as whom.
- **A device removed while it is off** learns it at its next start (the
  server remembers the removed tokens); until then its data stays on it.
- **Fine location** is still declared on every flavour: `MyPosPlugin.kt` asks
  for it on every Android version. Once that plugin asks for coarse location
  only, cap `ACCESS_FINE_LOCATION` at `maxSdkVersion="30"` (the label
  printer's BLE scan uses `neverForLocation` from Android 12).
- **No code shrinking** (`minifyEnabled false`): the APK is easy to read.
  Turning on R8 needs keep rules for the payment SDKs (SumUp, myPOS) and for
  Capacitor plugins found by reflection, and a test pass on every flavour.

### Operator checklist

1. Serve the app's server over https with a real certificate (Let's Encrypt is fine).
2. Turn on a screen lock on every tablet and phone; keep Android updated.
3. Lost or stolen device: remove it under Settings -> Devices at once. It wipes itself the next time it reaches the server, keeping only unsynced sales.
4. Before handing a device on, sign out (sync first when asked).
5. Shared till: give each person their own PIN; lock the till when stepping away.
6. Install updates only from your own server; the app refuses an APK whose SHA-256 does not match.

