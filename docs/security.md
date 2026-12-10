# Security notes

What the server guarantees, and the settings that matter for it. Regression tests for each point are in `packages/server-core/src/__tests__/security.test.ts` and `apps/server/src/__tests__/tax-endpoints.test.ts`.

## Accounts and sessions

- **Tokens are checked against the database on every request.** A removed person's token stops at once, and the role is always the current one, never the one from when they signed in.
- **Shared tills**: a person unlocked at a till gets a token tied to that device. It works only while they are unlocked there. It cannot:
  - create invites, API tokens or webhooks
  - change 2FA, manage sessions or devices
  - switch modules or change integration keys
  - delete anything account-wide
- **PIN guessing**: each guess is counted, and the lock set, in one database statement before the PIN is checked, so guesses sent in parallel cannot slip past the lockout.
- **Sale attribution**: a sale is credited to a colleague only when the push comes from a till they are added to and the pusher really has a session on that till.
- **2FA**: setting up a new authenticator while 2FA is on takes the current code. Recovery codes are single-use, also under races.
- **Account deletion and wiping a store's data**: only the store's lead admin (its longest-standing admin), with their password, never from a shared till. The server owner's own account only by the server owner. Other admins and staff get 403. Tests: `store-roles`.
- **First-run setup** ("first visitor becomes the server owner") never reopens once anyone has signed up.
- **Refresh tokens** go in the response body only for the native app (Capacitor origins). A script in the browser always gets the HttpOnly cookie instead.

## People on an account

Code: `packages/server-core/src/team-rules.ts`, `routes/team.ts`, `routes/password.ts`, `sessions.ts`, `audit-log.ts`. Tests: `team-remove`, `team-role`, `password`, `sign-out-everywhere`, `audit-log` in `packages/server-core/src/__tests__`, and `apps/server/src/__tests__/staff-removal.test.ts`.

- **Server owner and lead admin.** Role `owner` is the server owner: the person who runs the server, made at first start (`OWNER_EMAIL`, or the very first sign-up) and never handed out by any route - role changes and invites offer admin and staff only, and every later sign-up is an admin or staff. It is the only role that opens `/api/admin/*` (accounts, settings, logs, feedback, sessions, deploys) across every account. A store is led by its longest-standing admin, its **lead admin**, who runs that store and its staff and nothing of the server: every `/api/admin` route answers them 403 (`store-roles` test reads the routes from the router).
- **Who may manage whom.** Staff nobody. An admin: staff only. The lead admin (or the server owner in their own account): everyone in the store, and only they add an admin, by role change or invite. Nobody manages themselves through these routes, the last server owner (or last admin) cannot be removed or demoted, and none of it works from a shared till.
- **Removing a person** (the Remove dialog says how many of their API tokens and unused invites stop working) ends, in one transaction, their login (password, 2FA, PIN, badge, Google link), sessions, trusted devices, till grants, waiting sign-ins and resets, their devices' push tokens, and the invites they made; API tokens they made are revoked. What happens to each table that names a user is declared next to the table (`user` in `account-data.ts`), and a test fails for a table that names a user without a decision. Their sales stay as written, with `soldBy` (user id and email); so do expenses they entered. Their tokens stop with the request and their sockets are closed.
- **Role and event restriction** apply from the person's next request: nothing about them is cached in a token.
- **Signing out everywhere** (yourself elsewhere, a colleague, the whole account) also ends access tokens already out and locks shared tills: each user has a session epoch that every token carries.
- **Changing a password** takes the current one (and the authenticator code where 2FA is on), and signs every other device out.
- **Forgot password.** By mail where the server can send it: the same answer whether or not the address is a login, a 256-bit secret in the link after the `#`, stored as a hash, single use, 45 minutes, three mails per address per hour, five requests per IP per ten minutes, with the registration proof-of-work. Without mail: an admin issues a one-time code for a colleague (130 bits, shown once, hashed, 30 minutes, with the person's email). Either way every session ends, nobody is signed in, 2FA stays on and trusted devices are forgotten, and the address is told. A server owner on a server without mail who forgets their password has no way back in from the app: set `SMTP_URL` and `MAIL_FROM` and use the mail.
- **Passwords** are hashed with argon2id (64 MiB, 3 passes, 4 lanes, the library's defaults); at least 8 characters.
- **Audit trail** (`audit_log`): sign-ins, people removed, roles, passwords, sessions, invites, API tokens, 2FA, devices, backups, wipes and erasures, with who did it and to whom. Ids, a truncated IP and a device summary; no secrets or bodies; the email of a removed person. Append-only (a trigger refuses updates), kept 18 months, erased with the account, kept on a wipe. Admins read their own account's (`GET /api/team/audit`).
- **Sign in with Google.** The web app's sign-in is tied to its browser by a cookie. An app waits behind a separate browser, so whoever went through Google is shown which device is asking (what, from where, when) and that it is another device, and nothing is signed in until they say yes in that browser. Five minutes, single use.
- **Sign in by QR.** Approving takes the token of the lookup that showed which device is asking, made out to the approver.

## Bots and abuse

- The CAPTCHA key is derived from the server secret. Every challenge must ask for a minimum amount of work, whatever the challenge itself says.
- Invite codes are 16 characters, about 80 bits.
- Requests without a token may not send bodies over 256 KB.
- Log uploads are rate-limited, and each account keeps only its newest 30.

## Public pages with personal data

- **Commission tracking** (`/p/commissions/<token>`): the token is 24 random bytes, one per commission, and an admin can replace it (the old link then answers "not available"). The page is built from a fixed list of fields (title, status, updates written for the customer, due date, amounts, pickup address, and the customer's own brief and pictures); contact details, details and internal notes never leave. It is rendered on the server with every value escaped, runs no inline script (one script file, `/p/commissions/commission.js`, adds the forms and the refresh; without it a meta refresh stands in), is rate limited per IP, and is `noindex`, `no-store` and `no-referrer`. A wrong, malformed or retired token and a disabled module all give the same answer. Customer details live in the module's own server tables, not in the synced op-log, and an admin can erase a commission.
- **The customer's brief and pictures**: posted with the commission's token only, while the commission is open, rate limited. Pictures are PNG, JPEG or WebP only (read from the bytes, 5 MB each, six per commission), count toward the account's storage quota, and are served back with `nosniff` and a sandboxing CSP.
- **Commission request page** (`/p/commissions/request/<token>`): an 18-byte token per account (looked up by its hash; the token itself is kept so an admin can see the link), replaceable by an admin (not from a shared till). Open only while the admin switched requests on. A request costs a proof-of-work, has a honeypot, is rate limited (5 per 10 minutes per IP), and the page stops taking requests while 100 from it wait for an answer. A request always makes a new customer record: a stranger's form never joins someone else's record (the owner is told when it looks like a returning customer).
- **Browser notifications** (Web Push): the server keeps one VAPID key pair, made on first start. A subscription is accepted only for the browsers' own push services (Google, Mozilla, Microsoft, Apple hosts, https on 443, no credentials in the address) - the address comes from a stranger's browser and the server posts to it, so nothing else is reachable that way. At most 5 devices per commission; a device the push service no longer knows is dropped, every device is dropped once the commission closes, and erasure removes them. Notifications carry only the title, status, the message written for the customer and the tracking link.

## Commission customers (personal data, kept only while needed)

A customer's name, email and phone are stored once per customer in `commission_customers` (server only, never in the op-log); commissions point at the customer by id and carry none of these fields. Nothing personal is logged.

- **When details are needed.** While the customer has at least one commission that is not Collected or Cancelled. A closed commission cannot be reopened in the app, and a new commission for the customer makes them needed again; the clock restarts when it closes.
- **Retention.** Admin setting "Keep customer details after the last commission closes", in days, default 30, 0 to 365 (0 erases at the next sweep). The clock starts when the last commission closed, or when the customer was added if they have none.
- **The sweep.** Runs when the server starts and every 3 hours, only for accounts with the Commissions module switched on (a switched-off module is left alone until it is switched on again). It is idempotent. It is the only automatic erasure; the setting is read each time, so lowering it applies at the next run.
- **What erasing does.** Deletes the customer record (name, email, phone). On each of their commissions it deletes their reference pictures and notification devices, and clears the internal notes, the free-text details, the customer's own brief and the messages written for the customer (free text can name or describe a person, and none of it is needed for the books), blanks the customer link, and shows the neutral label "Customer removed". It keeps the title, price, deposit asked, currency, due date, status, the date and step of every timeline entry, the tracking link, and what was paid (derived from sales, which stay in the books). The title is kept as the commission's label in the books, so it should not carry a person's name; the form says it is shown to the customer.
- **Manual erasure.** "Erase now" on a customer and "Erase all closed customers now" are admin only, ask for confirmation that lists what is deleted, are refused for a customer with an open commission, and are denied on a shared till.
- **Existing data.** Commissions made before customer records are moved onto them at startup (same email in any case, else same phone digits, else one customer each), nothing is lost, and the move is idempotent. Migrated customers start their retention clock at the migration, so nothing is erased on the day of deploy; commissions closed long ago are erased once the retention period after the migration has run.
- **Helpers.** A helper tied to events cannot read the customer book (list, search, record, edit: 403). They still see commissions, with the customer's name but no email or phone, and can take one for a customer they type in; the "already exists" answer does not say who a number belongs to.
- **Search.** Name, email or phone, scoped to the caller's account in the query, at least two characters, at most 8 results, rate limited, and it returns contact fields only. A customer id from another account is treated as unknown.
- **Duplicates.** A new customer whose email (any case) or phone digits match an existing one is offered back instead of created; staff choose to use the existing customer or add a new one anyway. Nothing is merged automatically.
- **Email.** Messages to the customer go out only while the customer exists and has an address. The public tracking page never showed contact details and does not need the customer, so it keeps working after erasure (without the customer messages).

## File uploads

One mechanism covers every upload: event files, ledger invoices, invoice scanning, voucher PDFs, sourcing design files and proofs, and the receipt logo. The rules live in `packages/shared/src/upload-limits.ts` (the app checks them before sending) and `packages/server-core/src/upload-limits.ts` (the server enforces them). Tests: `packages/shared/src/__tests__/upload-limits.test.ts`, `packages/server-core/src/__tests__/upload-limits.test.ts`, `apps/server/src/__tests__/uploads.test.ts`.

- **The real type is read from the file's first bytes.** The browser's Content-Type and the file's name are only checked against it: a PDF called `.png`, or an image that says it is a PDF, is refused with a 415, and the type that is stored is the one the bytes prove.
- **HTML, SVG and XML are never accepted**, whatever they are called or labelled, and neither are names ending in `.html`, `.svg`, `.js` or `.exe`.
- **Limits** (a picture 5 MB, a PDF 10 MB, the invoice scanner 5 MB, a design file 25 MB, the receipt logo 256 KB) are checked per type. A request body over its route's limit is refused from its Content-Length, before any of it is read.
- **Storage quota**: event files, ledger invoices and sourcing files together count toward one limit per account, and an event holds a fixed number of files.
- **Errors are readable**: 400 (empty or unreadable), 413 (too large, with the limit), 415 (wrong type, with what is allowed).
- Imports (backups, the ZollTool zip, payments exports) are read in the browser and never uploaded as files; their size caps protect the device.
- A stored file is never served as a raw URL. If a route ever does, `downloadHeaders()` makes it a download, with `nosniff` and a sandboxing CSP.

## Outgoing requests (SSRF)

- **Webhooks**: public https addresses only. Loopback, private, link-local, carrier NAT, benchmark ranges and IPv6 forms that wrap them are refused. The address is checked again when connecting, so DNS rebinding does not help, and only a few KB of the answer is read.
- **Integrations** (Lexware, myPOS, SumUp, Shopify): only the providers' own hosts, and no redirects.
- **Peppol**: Storecove's fixed address only. The Peppol Directory lookup accepts strict identifiers only.
- **Nexi SmartPOS**: Poynt's fixed API host only (services-eu.poynt.net, or services.poynt.net). The terminal's callbacks only count on the per-payment URL Poynt was given (a random secret in the path), only for the exact amount and currency asked, and a final outcome is never overwritten. Each account's own Poynt app key is stored encrypted, never sent back to a browser, and only owners and admins can change it. Connecting a Nexi account takes a one-time context we issued, a fresh code made out to this app (signature checked when `POYNT_AUTH_PUBLIC_KEY` is set), Poynt confirming the app can see that business, and a business links to one account only.

## Output

- CSV exports neutralise spreadsheet formulas (`=`, `+`, `-`, `@`, tab, CR).
- Links that come from account data are rendered only when they are http(s).
- Slack and Discord messages escape link and mention syntax.
- Email links use `PUBLIC_ORIGIN`, or forwarded headers only from a trusted proxy.

## Shared event pool (data that crosses accounts)

Public events lets an account share its events to a pool every account on the server can search and quick-add from. It is the only place event data leaves an account on purpose.

- **Account-level consent, off by default.** One setting, "Help share event information with the community" (setup wizard for accounts that run events, Settings, Event sharing, and the top of Find events). Nothing is shared until an owner or admin turns it on; existing accounts stay off. Turning it off withdraws every contribution of the account at once. A single event can opt out ("Do not share this event with the community") for private or invite-only events.
- **What is shared when it is on.** Only events (never stores) that have a name, valid dates of at most 60 days, and a city or country, from 30 days ago onward. The server reconciles the account's contributions with its op-log whenever its events change, so edits update the listing and a deleted, opted-out or aged-out event is withdrawn.
- **What crosses** (the `PoolListing` shape in `packages/shared/src/event-pool.ts`): name, edition label, venue name, street, postcode, city, country, start and end date, an https link (the event's booth link), and a description of up to 400 characters (the event's note for visitors, which the public page already shows). Nothing else.
- **What never crosses**: costs, sales, stock, notes, attachments, booth hall and number, VAT, customs data, account or user ids, account names, emails.
- **Who goes stays private.** There is no count of accounts, no display names, no contributor ids and no timestamps in any response. The server keeps an account id on each contribution only so the account's own contributions can be updated, withdrawn and deduped; it is never returned. A listing shows the facts of its first contribution, so another account joining or leaving never changes it, and a listing shared by many accounts looks exactly like one shared by a single account. Search order (soonest start, then name), paging and error messages do not depend on how many accounts share a listing. Quick-add is recorded for the adopting account only and no other account can see it. The one thing a caller learns is about itself: its own and already-added listings are left out of its search.
- **Quick-add is open to everyone.** Find events and quick-add work whether or not the account shares; there is no reciprocity requirement.
- **The server picks every field.** Name, dates, address, link and description are read from the contributor's own events in the op-log, never from a request body; each is validated and length-limited.
- **No markup.** Text containing `<` or `>` is refused and control characters are stripped. Links must be https, without credentials. The client renders everything as escaped text.
- **Dedupe.** Listings match on normalised name (case, accents and punctuation ignored), start date and city (or country when there is no city). A match adds a private contribution instead of a second listing.
- **Abuse controls.** 20 consent changes per account per hour, 30 reports per account per day, 200 shared events per account, listings at most 60 days long. Each account can flag a listing once. Three distinct accounts flagging a listing hide it from search. Flags are stored in `event_pool_flags` and there is no admin screen for them yet; the server owner reads them from the database. Three colluding accounts could hide a listing, which is why hiding only affects search and the contributors keep their own copy.
- **Visibility.** Only signed-in accounts with the Public events module switched on can search the pool. It is not on the unauthenticated `/p/` routes.
- **Migration.** Display names from the earlier per-event sharing are dropped. Contributions made under it are withdrawn unless the account has since agreed to the new setting.
- **Known limit.** Contributions stay in the pool while the Public events module is switched off for an account; turn sharing off first to withdraw them.

## Problems (failure alerts)

Quiet failures (a webhook that keeps failing, email that does not go out, a crashed scheduled job, a failed backup or update) are recorded per account in the `problems` table and shown to owners and admins under Settings, Problems. Code: `packages/server-core/src/problems.ts`; tests: `packages/server-core/src/__tests__/problems.test.ts`.

- **What a row holds.** Kind and key (the source, e.g. `webhook` and the webhook id), severity (`warning` or `error`), a short message, a sanitised detail, an in-app link, a count, first seen, last seen, resolved and dismissed times, and when the bell and the digest last mentioned it. Never a secret, token, address, customer name, email or payload. The source passes a status or error class (`HTTP 500`, `Timed out`), never what the other side answered, and `sanitizeText` replaces links, email addresses, bearer tokens and long token-like strings again before anything is stored. Links must be same-app paths.
- **Retention.** An open problem stays until its source succeeds or someone dismisses it. A resolved or dismissed one is deleted 30 days later (an hourly job). A problem that is open and quiet is not deleted.
- **Who sees it.** `GET /api/problems`, dismissing, and the digest switch are for owners and admins of the account; staff get 403 and no bell note (the note is `minRole: admin`). The email-digest switch is the owner's. A shared-till token cannot call them. One account never sees or dismisses another's rows. Server-level problems (backup, update) are written to the account of the server owner.
- **Dedupe and resolve.** The same account, kind and key is one open row: repeats raise the count and last seen. A success of the same source closes it. A failure after it was closed or dismissed is a new row.
- **Thresholds.** Webhooks: 3 failed deliveries in a row open a warning; the automatic switch-off (after 20) makes it an error; delivering again, re-enabling or deleting the webhook closes it. Sync: 3 pushes in a row from one device where a module crashed on the ops open a warning (counted in memory, so a restart only delays it). Email: any failed send to a valid address opens an error, any successful one closes it. Peppol, myPOS, SumUp, Lexware, Nexi/Poynt: one failed call opens a warning, a success closes it. Scheduled jobs: a crash opens an error for that account. Backup or update status written by `deploy.sh` (`apps/server/deploy/status`): a failed backup or update is an error, an update request nobody picked up for 15 minutes is a warning.
- **Noise control.** The bell hears only about a new error or a warning that escalates to an error, and at most once per kind and key per 24 hours, even if it was dismissed and came back. Repeats never notify. The email digest lists errors that opened since the last digest, goes to the owner only, at most once per 24 hours per account, only when SMTP is configured, and the owner can switch it off (Settings, Problems; default on). Warnings are never emailed.
- **Never in the way.** Reporting catches its own errors and runs synchronously against SQLite; it cannot fail or delay a request or a delivery.

## Settings

| Variable | Meaning |
|----------|---------|
| `ZOLLIFY_TRUST_PROXY` | `true` (default) trusts one reverse proxy in front; a number trusts that many hops; `false` trusts none. More than you have lets clients choose their own IP and step around rate limits. |
| `PUBLIC_ORIGIN` | The address people reach the server at (e.g. `https://pos.example.com`), used for links in emails. |
| `WEBHOOK_ALLOW_PRIVATE=1` | Lets webhooks reach private addresses. Only for LAN-only installs. |
| `ZOLLIFY_ACCOUNT_STORAGE_MB` | Stored attachments one account may keep in total, in MB (default 500). |
| `ZOLLIFY_EVENT_FILES_MAX` | Files one event may hold (default 20). |
| `ZOLLIFY_MAX_BODY_MB` | Request body limit for routes that take no file, in MB (default 8). Routes that take a file set their own. |
| `CAPTCHA_BITS`, `SIGNUP_CAPTCHA_BITS`, `RECEIPT_CAPTCHA_BITS` | Proof-of-work difficulty; registration never accepts less than `CAPTCHA_BITS`. |

## On the Android device

Credentials (refresh token, till grants, offline PIN checks) are kept by the
Keystore-backed `SecureStore` plugin; nothing is backed up or transferred;
release builds speak https only; sign-out removes the account's data once it
is synced, and a device an admin removes wipes itself except for unsynced
sales. The full table, residual risks and an operator checklist are in
`SECURITY.md` ("Beyond the checklist: the Android device"); manual device tests
in `docs/android-hardening-test-plan.md`.

## Known limits

- A till's unlock lasts a shift (12 hours). Anyone at an unlocked till can act as that person within the limits above. Lock the till when stepping away.
- A refresh token replayed after its 30-second reuse grace is refused, but this does not end the rest of that session.
- Admins can still credit a sale to any colleague by hand. That is a trust decision, not a technical control.
