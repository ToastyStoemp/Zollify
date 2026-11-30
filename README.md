# Zollify

One app for your business, assembled from modules loaded at runtime.

Zollify replaces ZollTool, ZollTax and ZollSource with a single multi-tenant
platform. Selling, customs, tax and sourcing are **modules** - they register
themselves against a stable host API, can be switched on and off per account,
and never import one another.

## Why it is built this way

- **A module has two halves.** Tax and Sourcing are mostly backend, so a module
  is a client face *and* a server service. One per-account list drives both.
- **Client modules load at runtime; server modules do not.** A downloaded bundle
  runs in the browser, sandboxed by CSP and verified by hash. It never runs in
  the Node process holding the database and every tenant's API keys.
- **Install online, boot offline.** The network is on the install path only. A
  business with no signal boots every module it already has, out of IndexedDB.
- **Zollify never touches the sale.** myPOS, SumUp and Nexi SmartPOS terminals take the card and
  settle to the vendor's own bank. That keeps PCI scope and money-transmission
  licensing out of the platform - see [SECURITY.md](./SECURITY.md).

## Layout

```
packages/
  sdk/            @zollify/sdk          THE boundary - all a module may import
  shared/         @zollify/shared       sync protocol, types, merge  (ported)
  platform/       @zollify/platform     shell, ModuleLoader, cache, session
  server-core/    @zollify/server-core  gateway, auth, entitlements  (ported)
  ui/             @zollify/ui           design tokens + components
modules/
  pos/            cart, checkout, receipts + nested payment provider plugins
  customs-ch/     Swiss EDEC XML, Forms 1174/1187, proforma, goods lists  (ported)
  customs-de/     German customs paperwork
  customs-hub/    one Customs entry point over the country modules
  sourcing/       suppliers and reorder drafts (client + server half)
  shopify-sync/   catalogue matching against a storefront (client + server half)
  price-cards/    printable price tags from the catalogue
  print-stories/  points of interest on a print's picture, story cards, Shopify hotspots
  print-desk/     the Print Desk app from any device: status, shared targets, requests (client + server half)
  print-farm/     the Print Farm app (3D printers) from any device: printers, plates, shared targets, requests (client + server half)
  label-printer/  Bluetooth label printer for price tags and staff badges
  costs/          per-item cost from shipment batches, margins in the catalogue
  convention-checklist/  packing checklist per convention
  multi-storage/  stock split across storage locations, pick lists per event
  public-events/  public "where to find us" page, shop widget, iCal feed, Instagram bio
  tax/            payment clustering, myPOS verify, Lexware booking, per-event ledger (client + server half)
  consignment/    artists' work sold in your stores, commission and payouts (client + server half)
  consignment-artist/  the artist's own view of the stores that carry their work
  commissions/    custom work for a customer: deposit at the till, QR tracking page (client + server half)
  peppol-be/      Belgian Peppol e-invoices and credit notes (client + server half)
  wholesale/      trade prices and tiers, catalogue, trade customers and orders (client + server half)
  migration/      single-use ZollTool backup importer (.json, or .zip with photos)
apps/
  web/            the shell (first target)
  server/         deployable gateway; mounts server module halves
  print-desk/     desktop app (Electron): prints art prints through PhotoCraft, counts them into stock
  print-farm/     desktop app (Electron): 3D model library, build plates, slicing, Bambu / PrusaLink / Klipper printers
```

`modules/` build to standalone ESM bundles; server halves compile into
`apps/server`.

Publish the bundles into the server's store with:

```bash
npm run publish:modules
```

The gateway reads its module store at boot, so after publishing, hit **Rescan
store** in Modules (or `POST /api/modules/reload` as an owner) rather than
restarting the server and dropping every open connection.

## Getting started

```bash
npm install
```

Configure the server:

```bash
cp apps/server/.env.example apps/server/.env
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
# paste into ZOLLIFY_JWT_SECRET, and set ZOLLIFY_REQUIRE_HTTPS=0 for local HTTP
```

Run both halves:

```bash
npm run dev:server
```

```bash
npm run dev
```

The web app proxies `/api` to the gateway, so cookies and CORS behave the same
locally as in a deployment.

## Checks

```bash
npm run typecheck --workspaces
```

```bash
npm run test --workspaces
```

The customs suite includes **golden-file tests that diff the ported engine's
output against the original legacy implementation** in
`modules/customs-ch/legacy/app.js`. If those fail, the port has drifted - that is
the point of them, so fix the code rather than the fixture.

## The module contract

A module default-exports `defineModule(...)` and touches nothing but the SDK:

```ts
import { defineModule } from '@zollify/sdk';

export default defineModule({
  id: 'customs',
  version: '0.1.0',
  sdk: '^0.1.0',          // host range; the loader refuses a mismatch
  title: 'Customs',
  requires: ['catalog'],
  minRole: 'admin',
  setup(sdk) {
    sdk.routes.add({ path: '', name: 'index', component: () => import('./views/Index.vue') });
    sdk.nav.add({ routeName: 'index', label: 'Customs', order: 120 });
    sdk.settings.panel({ id: 'declarant', label: 'Declarant', component: () => import('./views/Settings.vue') });
    sdk.on?.('sale', () => {});
  },
});
```

**The one rule to hold:** a module imports `@zollify/sdk` and nothing else from
the platform - no reaching into `@zollify/platform`, no importing another
module. Modules meet at the SDK's extension points instead. POS emits `sale`;
Tax subscribes to it; neither package depends on the other, which is why either
can be disabled, updated or removed on its own.

That rule costs nothing today and is what makes a published SDK possible later
instead of a rewrite. It is enforced in review, so it belongs in every PR.

## Status

**Built and passing (840 tests):**

*Platform*
- `@zollify/sdk` - the boundary, with a host-compatibility checker.
- `@zollify/platform` - module loader (bundled + remote resolvers), hash-verified
  immutable bundle cache, per-module storage, session handling.
- **Core** - catalogue with variants and photos, sales events, one inventory
  with per-event claims, recorded sales, discount rules, backup/restore, CSV
  export.
- **Offline-first sync** - push-then-pull, last-write-wins, epoch recovery, and
  per-op isolation so one bad payload cannot strand a device.
- `@zollify/server-core` - gateway, multi-tenant auth, entitlements, module
  registry, httpOnly refresh cookies.

*Selling*
- Cart with variants, automatic discount rules and a manual override.
- Receipts, printed to a thermal printer or through the browser.
- History with per-currency totals, reverts and CSV export.
- Cash up: expected vs counted, with a signed difference.
- One inventory the whole business draws on; an event can claim stock, and a claim
  is reserved for it. Selling past a claim draws the overage from the unclaimed
  pool. Availability is derived from sales, never decremented, so reverting a
  sale returns the stock with no compensating write.
- Charging in a local currency while the books stay in the base one.

*Modules* - POS, Customs (Switzerland, Germany and the hub over them), Sourcing,
Shopify sync, Price Cards, Label Printer, Costs, Convention Checklist, Migration,
Public events, Tax & books, Consignment (and the artist's own view), Commissions,
Storage locations, E-invoices for Belgium (Peppol), Tax deadlines, Wholesale,
Loyalty, Print Stories.

*Storage locations* - the `multi-storage` module splits the one inventory by
where it physically is: a storage unit, the studio, a friend's garage. Each
location holds a counted figure per item, minus what was sold from it since,
and **Home** (renamable) is the rest: what is left of the pile (last count
minus every sale since), minus what is at the locations, minus what the stores
hold on their claims. Each device picks the place it sells from (*This device
sells from*): a sale at an event with no claim on the item comes out of the
place its device had picked when the sale was made, so changing the pick never
moves past sales, and a device that picked none sells from Home. Claimed sales
come out of the claim. Typing a count at a location moves the difference to or
from Home, and Move shifts stock between places. The **pick list** takes an
upcoming event's claims, minus what it sold, from the device's own place
first, then Home, then the locations in order, grouped per place; "Fetched"
moves those units to the device's place. Staff move and count stock and pick
their device's place; admins add, rename and remove locations, and take in new
stock or write off stock that is gone (those change the counted total).
Allocations and device picks are synced settings under `team.`, the prefix
staff may write; every row is its own key, so two devices editing different
rows never overwrite each other. A place holding less than nothing is flagged.

*Sourcing forecast* - the **Forecast** tab in Sourcing gives each item's
average sales per event day: units sold at events over the days those events
ran (a day with no sales counts when the event's dates say you were there;
stores are left out). Pick one or more upcoming events and each one gets a
size factor: what its earlier editions sold per day against the average, 1
when there is no history. Days and size can both be changed. Expected units
are rate × days × size. The suggestion adds a buffer and takes off what is on
hand and on reorders not yet received, rounded up to the MOQ. Ticked rows
become reorders per supplier, like Restock. Items with no dossier can be
copied as a list to make yourself.

*Stores and consignment* - a venue is either a dated **event** or a **store**: a
brick-and-mortar shop with no end date (`SalesEvent.kind = 'store'`). Stores sell
through the same till, stock claims, history and cash-up, so one account can run
several shops and still take a booth to a convention. The Consignment module adds
**artists** whose work the account sells: each is carried by one store or shared
between several, with a commission that can differ per store. A product tagged
with `consignorId` is the artist's, and each sale line snapshots it, so the
statement (sales per store, commission, artist's share, payouts, balance) is
replayed from the op-log and never moves when a product is reassigned later. An
artist links their **own** Zollify account - the one they run their events from -
with a single-use code from the store owner; linked, they see their items, sales
and payouts at that owner's stores under *Where I consign*, and the owner can
import items from their catalogue. That link is the only path between two
accounts' data, and the server picks every field that crosses it.

The consignment **planner** rents space by the month: each store lists the
spaces it rents out (a small shelf, a large one, a window spot - with a fee and
how many there are), an artist rents one for some months, and an upgrade stops
that rental and starts a larger one from a date (by default the next billing
period, so no month is charged twice). Started months come off the artist's
balance unless the rent is paid separately. The store also schedules **setup
moments**: the artist gets an in-app notification on their linked account and
an email with a calendar file, confirms or declines from *Where I consign*, and
the store hears back the same way.

**Loyalty** is a stamp card or points on the customer's phone. The customer
scans a QR on the table, enters their email and confirms it, and gets a card:
a code as a QR and as Code 128 bars on a web page (`/p/loyalty/c/<code>`), and
an "Add to Google Wallet" pass (QR, or bars for a handheld scanner) when the
account has a Google Wallet issuer (issuer id and a
service account key under Settings → Loyalty card; Google wants a logo and
reviews the programme first). The owner picks stamps per spend or points per
unit, what a reward is - an amount off, a percentage off one sale, or a free
item up to a price - and what it costs. At the till the card's QR scanned into
the search box, or typed into the Loyalty card tile, puts a zero-price line
naming the member on the sale; a reward goes in as a negative line. The server
counts each member's stamps from the synced sales (a reverted sale takes them
back, a test-mode sale stamps nothing) and brings the pass up to date after
each change. Members, their ledger, stamps given by hand, a recount after the
rules change, and erasure are under Loyalty; a card unused for the set number
of months is erased by itself. With "Staff may set a card's balance" on, staff
can set a card to a figure at the till - moving customers over from an old
paper card - and each such entry says who made it, for an admin to change or
remove. Kept about a member: email, name, the code and
the ledger. Apple Wallet is not offered yet.

**Commissions** track custom work from request to pickup (Requested, Accepted,
In progress, Ready for pickup, Collected, Cancelled). The record and the
customer's contact details stay on the server, never in the synced op-log. A
"Commission" tile beside the products (there with an empty cart, so on a phone
too), or "Take the deposit at the till" on a commission's page, which opens
the till with it picked, takes a deposit or the final balance as an
ordinary free-price sale line whose `ref` names the commission, so payment
providers, receipts, VAT and cash-up work as for any sale; the paid-so-far is
derived from those sale lines (a reverted sale gives the balance back). The
customer follows progress at `/p/commissions/<token>`, reached by a QR code:
the token is 192 random bits per commission and an admin can replace it, the
page is plain server-rendered HTML with no script, rate limited and noindex,
and shows only the title, status, customer-visible updates, due date, amounts
and the pickup address - no contact details and no internal notes. Times are
shown in the time zone set in the module's settings, and an open page reloads
itself every five minutes until the commission is collected or cancelled. At
the till, a commission already in the sale can have its amount replaced.
**Deposit or in full**: under Commissions -> Payment, customer page and request
page, an admin picks how the till takes payment - a deposit first, then the
balance (the default), or the full price at once, which drops the deposit
field from new commissions and has the till offer the whole price as one
"Full price" line (a commission that already has a deposit set keeps it).
**At the till**, New commission asks only what it is and the price (deposit,
when the shop takes deposits, and due date if wanted); name and email are optional - without a name it is
filed as "Walk-in, 22 Oct", to rename under Customers. Saving shows a large QR
code of the customer's page for them to scan, then takes the deposit. A
customer with no email on file can leave one on that page for updates (only
while none is on file, and only on a server that can send email); the shop is
told and the customer gets a note. Someone already on file is still a search
away. Every receipt for a commission payment carries the page too: the
printed receipt has a "Follow your commission" QR code (whatever the receipt
QR setting), and the on-screen and online receipts link to it. This is the
till line's `link` in the SDK, open to any module: a label and a public path
of this server (`/p/...`); anything else is dropped, and a cancelled sale
links nothing.

**What the customer brings.** On their tracking page the customer writes what
they want and adds up to six reference pictures (PNG, JPEG or WebP, 5 MB
each) while the commission is open; the owner sees both on the commission,
can save or remove a picture, and is told when they change. An admin can open
a **request page**, `/p/commissions/request/<token>` (Customer page and request
page, under Commissions): name, email, what they would like, the brief,
budget, a date wish and pictures; it costs a proof-of-work, is rate limited and
has a honeypot, and each request lands as a Requested commission for a new
customer record, rings the bell, and mails the customer their tracking link.
The address has a QR code and can be replaced. The tracking page also offers
**browser notifications**: "Notify me on this device" subscribes the browser
(Web Push, VAPID keys made by the server on first start; see `VAPID_SUBJECT`),
and every step and message the owner posts reaches up to five devices. It
works in Chrome, Firefox and Edge; on an iPhone only once the page is added
to the home screen (the page says so). Email stays the channel that reaches
everyone. The brief, pictures and devices are erased with the customer's
other details.
A customer is one record per account (name, email, phone) that commissions point
at, so a returning customer is picked from a search instead of retyped, a
Customers tab shows everything one customer ordered, paid and still owes, and a
new customer who matches an existing email or phone is offered back, never
merged. Details are kept only while needed: once every commission of a customer
is collected or cancelled they are erased after a period an admin sets (default
30 days, 0 to 365), by a sweep at startup and every few hours that only acts
while the module is on. Erasing deletes the name, email and phone and clears the
notes, details and customer messages, and keeps title, price, payments, dates and
status. Admins can also erase one customer or all closed ones at once.

**Store events** plan what happens in the shops besides selling. *Artist of the
month* features an artist at one or more stores for a date range, optionally
with a discount: it is an ordinary core discount rule, limited to the artist's
items (`consignorIds`), the dates (`validFrom`/`validUntil`) and the stores
(`eventIds`), so every till applies it by itself, offline too. *Workshops* take
sign-ups on a public page, `/p/consignment/s/<token>` (the owner can replace
the token to retire a link): capacity, a waitlist that moves up in order when
someone cancels, a confirmation email with a calendar file and a personal
cancel link, and a notification to the store. People pay at the store; the
sign-up list marks who has. Signing up costs a proof-of-work and is rate
limited, like the online receipt.

**Sharing and stock.** A linked artist chooses which items of their own
catalogue a store sells; the server writes them into the store's catalogue
(photos included, following the artist's edits) under the same id, so the
artist's own labels scan at the store's till. A label of an item the artist
has not shared yet shares it and tells them. Where the artist and store use
different currencies, the store sets a rate, rounding and per-item prices,
like an event abroad. Artists restock in person (add or recount from *Where I
consign*), or send a package that only reaches the shelf once the store
confirms what arrived. The till groups a store's items by artist, then by
type, and labels can carry the artist's name. Staff accounts (role *member*)
ring up sales and cash up as themselves, but cannot see or change artists,
commissions, payouts or reports. Sales totals are the owner's too unless an admin
switches on *Staff can see sales totals* (Settings → Team): until then staff
see their own sales one by one, no takings, stats or exports, and cash up
blind - they count the box, the owner compares.

*Shared tills* - several people of one account can use one device at once.
The device stays signed in as whoever set it up; under Settings → This device
→ Shared till it locks with a PIN. Each colleague is added once from the lock
screen with their own email and password (and 2FA code), and from then on taps
their name and enters their personal PIN. The server checks the PIN, counts
wrong guesses (a few minutes' lockout after 5, removed from the device after
10) and hands the device a short-lived token for that person, so their role
applies - staff stay staff on the owner's device - and their sales are
credited to them, even when they sync after someone else took over. The till
locks from its header or the sidebar, after a set idle time, or after each
sale. Offline, someone who unlocked online once can still unlock, if they do
not outrank the device's own user: they then act with the device's access, so
a PIN check kept on the device never opens more than the device already could. **Staff
badges** stand in for the name and PIN: an admin prints each person a badge
with a Code 128 barcode (Settings → Team → Badge) - on a card, on a label
printer installed on the computer (62 × 29, 57 × 32, 50 × 30 or 40 × 30 mm),
as an image for a printer's own app, or through the Label Printer module's
Bluetooth printer - and scanning it - with a
handheld scanner or the camera - unlocks the lock screen as its owner, or
hands an unlocked till over when scanned into the till's search. A badge only
works on tills its owner was added to; a device can still ask for the PIN
after the badge, and a new badge retires the old card.

**Fees and reports.** A store can charge an artist a fee - a missed setup
(straight from the planner), not responding, late stock, handling, damage -
which comes off their balance; the artist is told by notification and email,
can object (the owner hears), and the owner can waive it. The **report**
closes every month or every two weeks, in the store's time zone: sales,
takings, discounts by name, VAT per rate, cash and card, what cards cost (a
rate the store sets, optionally carried by artists in proportion to their
share), commission, own stock, and per artist what the period earned against
rent and fees and what is owed at its end. Payouts are recorded from it
without ever paying the same money twice, it downloads as a spreadsheet, and
when a period closes the owner gets it by email with the spreadsheet
attached.

**Discounts.** A store's discount rules can be a plain percent off, aimed at
product types, products, variants or one or more artists' work, and limited
to some days or some events and stores. Linked artists can put their own work
in a store on discount from *Where I consign* - within the store's limit
(Consignment → Reports → Settings), on all their items there or some, for
some days or until ended. It becomes an ordinary rule in the store (every
till applies it, offline too), the store can end it under Discounts, and
both sides are told.

*Customer display* - any device can mirror a register's cart live, facing
the customer (Settings → This device → Open customer display), and shows a
thank-you and the receipt QR once paid. Between sales it can play videos -
the booth's art on a screen: added under Settings → This device, kept on
that device only (IndexedDB, persistent storage asked for) so they play with
no connection and never sync, back up or use the server's storage; muted,
one after another, starting over at the end, the screen kept awake. When a
cart comes in it either sits on a panel over the video, which plays on
dimmed, or takes the screen while the video waits paused; either way the
video carries on after the sale. Over the video, each device sets how
strongly and with what colour it dims (0 to 80%, black by default) and the
panel's background, text and total colours (the app's own by default), with
a preview over a frame of the first video. A file the device cannot play is skipped;
MP4 plays everywhere.

*Push notifications* - Android freezes the app in the background, so it can
not hear a note over its live channel then. Each signed-in Android app
(5.0 and later, not the Carbon build) registers with Firebase Cloud
Messaging and gives the server its token; every note the bell gets also
goes out as a push to the account's phones that would pop it up on screen:
every note above the low level, and low ones (a sale, *Printer waiting*)
only to phones that ticked their kind under Settings → This device →
Notifications. Android shows it with the app frozen or closed, and a tap
opens its page. In front the app shows notes as before. It needs one
Firebase project: its `google-services.json` as the repo secret
`GOOGLE_SERVICES_JSON` (the Android build writes it into the app; without
it the APKs build without push), and a service account key from the same
project pasted into Settings → Server admin → Push notifications
(`FCM_SERVICE_ACCOUNT`). The server signs in to Google with it
(`server-core/src/push.ts`) and drops tokens Google no longer knows. A
phone gets pushes only while signed in.

*Webhooks* - Settings → Webhooks posts to a Discord or Slack channel, or as
signed JSON anywhere: each sale, a daily or weekly summary (in the webhook's
time zone), and the in-app notifications by category - rentals and setups,
restocks and packages, store events and workshops, shared items, artist
discounts, fees, consignment reports. An artist's account can also hear each
sale of its work in a store, and its summaries count those sales. Server
modules post through `ctx.webhooks.emit()` and add summary lines with
`webhookReport`. Deliveries go out one at a time per webhook, never hold up
a sale, and a webhook that keeps failing switches itself off. The server only
posts to public https addresses unless `WEBHOOK_ALLOW_PRIVATE=1`.

*Nexi SmartPOS* (Nets SmartPOS N950, e.g. in Denmark) - card payments start
from any till over the cloud: the server sends the amount to the terminal
through Poynt's Payment Bridge (the platform SmartPOS runs on), the customer
pays there, and the terminal posts the outcome back to a one-off callback
URL. Each account sets it up under Settings → Payments: an owner or admin
adds their own Poynt cloud app (application id and private key from the
Poynt developer portal, kept encrypted on the server), taps Connect to
allow it on their Nexi business, and each till picks its terminal. So every
shop on one server has its own app, Nexi account and terminals. A server can
also offer one app to accounts without their own - see `POYNT_*` in
`apps/server/.env.example`. Nexi needs the server on a public https address
to report payments back. Not yet tried against a live terminal.

*Business profile* - one place says who the business is: name, address,
contact, VAT number, EORI, a Belgian enterprise number, and the webstore and
social links (Settings -> Business profile, asked once in the setup wizard).
Modules read it by default and keep a value of their own only when it
differs, as the customs declarant does: receipts, customs paperwork and the
Peppol seller all follow it, and an artist's links appear under the online
receipt (and on paper, if switched on in Receipts). Links are checked on the
server (https only, length caps, Instagram and TikTok handles made canonical).

*E-invoices for Belgium (Peppol)* - the `peppol-be` module (admins) writes
invoices and credit notes as Peppol BIS Billing 3.0 UBL, as Belgian B2B
invoices must be from 2026. Each one is checked against the Peppol and
Belgian rules before it is issued (enterprise number, VAT categories, the
small-business exemption, reverse charge, intra-EU delivery); the seller
is the business profile unless the invoice settings override a field; numbers are
taken only on issue, per series and year, without gaps, and an issued
invoice is frozen - corrections are credit notes. Invoices can start from a
till sale, customers are checked against the Peppol Directory, and sending
goes through the business's own Storecove account (its API key is stored
encrypted and never reaches the browser). With any other access point,
download the XML and upload it there. The generated XML passes the official
CEN and OpenPEPPOL schematrons and the UBL 2.1 schema.

*Problems* - Settings → Problems lists what quietly failed for owners and
admins: a webhook that keeps failing or was switched off, email that does not
go out, a sync device whose pushes crash a module, a scheduled job that threw,
Peppol, myPOS, SumUp, Lexware and Nexi calls that fail, and the host's backup
and update status. Repeats update one row, a success closes it, a new error
rings the bell once a day at most, and the owner gets one email digest a day
unless they opt out. Server modules report through
`reportProblem(ctx, accountId, { kind, key, severity, message })` and
`resolveProblem(ctx, accountId, kind, key)`; rows never hold secrets or payloads
(see docs/security.md).

Security notes and settings are in [docs/security.md](docs/security.md);
legal notes per country in [docs/germany-compliance.md](docs/germany-compliance.md)
and [docs/denmark-compliance.md](docs/denmark-compliance.md).

*Notifications and email* - platform features any server module can use
through its context: `ctx.notify(accountId, …)` puts a note under the shell's
bell (rung live over the WebSocket), and `ctx.mail.send(…)` sends email when
`SMTP_URL` and `MAIL_FROM` are set. Without them nothing is emailed and the
app says so; notifications work either way.

*Tax & books* (the ZollTax port) - **Payments**: drop a myPOS export or
statement, a Shopify orders CSV or a Wise history, or pull straight from
myPOS / Shopify / SumUp; rows cluster per convention (a day-and-a-half gap on
one terminal), online orders group per month; match clusters to events (or
auto merge & match across terminals), verify against the myPOS Banking API,
pull cash from the till, and book revenue per cluster and fees per month into
Lexware with the report PDF attached. The working set persists in the module's
own IndexedDB, and what was booked is remembered server-side. **Ledger**: per-
event P&L from op-log revenue against booth / travel / accommodation costs,
invoices attached, optional Claude invoice scanning behind daily caps.
Credentials live encrypted per account under Settings → Integrations.

*Ledger costs worked out from the event* - the ledger's categories cover
what doing an event costs (booth, travel, mileage, accommodation, per diems,
shipping, customs, marketing, furniture, staff, insurance, fees, stock,
other; ids are stable because bookings refer to them). Three costs are
computed rather than typed: **per diems** from the event's dates and
country (the day of arrival and of departure at the reduced rate, the days
between in full, times the people who went; a one-day trip once at the
reduced rate), **mileage** from a distance (there and back, times the
trips, at the rate per kilometre), and **a cost over several events**
(insurance, a van, one trip to two shows) split across them by the days
each runs or evenly, in whole cents, each event getting its share as its
own expense. Each computed expense keeps its calculation (`detail`) and
says it in its note, so the books read how the figure came about. The
rates are the account's own table under *Rates* on the ledger: started
from the defaults for the business's country (Germany's BMF letter for
2025 with the destinations a booth most often visits, Luxembourg's rate as
the fallback; Belgium's daily allowance, country list with departure and
return days at half, and kilometre rate) and corrected by an admin as the
yearly letters come out - the app cannot fetch them, so check the defaults
before relying on them. Rules live in `@zollify/shared` (`travel-costs.ts`),
shared by the app and the server. *Automatic per diems*, under the same
Rates: switched on, every event gets its per diems the moment it closes
(the server adds them as event ops arrive, and once for the events already
closed when the setting is saved) - for the people set, at the rate for the
venue's country, with the day before and after as travel days when asked,
for events ending from a date (this year by default). An event with a per
diem already, a store and the test event get none; an automatic per diem
that was deleted stays deleted. Food bought on a day a per diem on the same
event covers is marked *a per diem covers it* on the ledger, in the
accountant export (a column) and in the year in review (a total under the
costs): it stays in the event's profit, since the money went, but the flat
rate already stands for the traveller's meals at tax time (Germany: §4 Abs.
5 Nr. 5 EStG), so the accountant leaves it out or cuts the per diem for a
meal the business gave a helper. The mark is worked out, never stored.

*Event ranking* - a third screen in Tax & books reads the sales and events
the device holds against the ledger's costs, so every figure is the ledger's
(revenue excluding VAT): every past event ranked by profit per day, with
days, costs, units and the average sale, sortable and as CSV; stores apart,
over a period, with the days they sold on standing in for event days; the
same show year over year, editions grouped by their series (or by name with
the year taken out when they were never linked) with the change against the
edition before; what sold at one event by type and item with each one's
share; and dead stock - items on hand that sold at none of the last N events
nor in the last N months, valued at cost where one is known. A home card
shows the last event that is over against the average of its earlier
editions. Nothing to enter; a gift card spent is not a sale of goods, so it
is left out of units and items.

*Tax deadlines* - when to file and pay, worked out from the business's tax
setup rather than fetched: no tax office publishes deadlines as data, but the
rules are fixed in law. The setup (country, state, legal form, VAT status and
frequency, Dauerfristverlängerung, tax advisor, trade tax, prepayments, EC
Sales List, EU SME scheme) feeds `deadlinesBetween` in `@zollify/shared`,
which the app and the server share. **Germany** is complete: VAT returns on
the 10th (one month later with the extension) and the February special
prepayment, annual returns on 31 July or the end of February with an advisor,
income or corporate tax prepayments, trade tax prepayments and the EC Sales
List, each moved off weekends and national and state holidays (§108 AO). Any
EU country gets the cross-border **SME scheme report** within a month of each
quarter; anything else is covered by the business's **own deadlines** (once,
monthly, quarterly or yearly). Reminders go out at the lead times picked (on
the day, days, a week, two weeks, a month, or any number up to 90), from 8:00
in the chosen time zone, under the bell, by email to the owner, and to
webhooks listening for *Tax deadlines*; one note the day after if a deadline
is not ticked off. When the server was down through several lead times, one
reminder stands in for them. Open deadlines show on the home calendar and a
home card. Adding a country is one more rule set in `tax-deadlines.ts`.

*Public events* (the ZollEvents port) publishes at `/p/public-events/<slug>`:
the page, `/events.json`, `/embed.js` (drop-in widget for any site), `/events.ics`
(subscribable calendar) and `/instagram.txt` (bio text). Rendered on the gateway
from the account's op-log, so it updates whenever an event is edited. Public
module halves mount under `/p/` with no session; the module resolves the account
from the slug and refuses unless the module is enabled for it. Hall, booth number,
link and note are part of the event (`SalesEvent.booth`, edited under Events, Edit,
Booth); the module's per-event overlay only keeps publishing choices (hidden, Instagram
handle) and legacy booth values, which fill in wherever the event has none.
*What's on the table* (`/table`, off until switched on under Publish) is the
menu for a QR on the booth: the open event's claimed items with their prices
as the booth charges there (local currency, rounding and typed-over prices
honoured, tiered deals as "3 for €60"), grouped by product type, with the
small webp thumbnails every device syncs served at `/img/<imageId>` only
while the menu shows that product. With no claims, or no open event, the
whole catalogue stands in, so a QR printed once keeps working; only what is
for sale and listed appears, never stock, costs or what sold. The rule is
`tableMenu` in `@zollify/shared`; `/table.json` carries the same figures.

*Print stories* - the `print-stories` module (admins, under Products) tells
the story behind a print: click its photo to drop numbered points of
interest, give each a label and a description (and optionally a close-up
picture by URL), and add a few lines on the print as a whole. Drag a number
to move it, arrow keys nudge it. Each print's story is its own synced
setting (`print-stories.story.<productId>`), saved as you type. Points are
kept in the Shopify theme's *Painting hotspots* format, the JSON its
`custom.hotspots` product metafield holds (`id`, `label`, `description`,
`x` and `y` in percent from the top left, `image`, `image_alt`), so *Copy
for Shopify* pastes straight into the metafield and *Take points from
Shopify* reads one back. *Story card* opens a printable A5 or A4 card: the
photo with its numbers, the introduction and what each number shows; *All
story cards* prints every print that has a story, one per page, for a
booklet at the booth.

*Print Desk* - the `print-desk` module (under Products) shows the Print Desk
desktop app (apps/print-desk) from any device. Each desk reports every few
seconds: its printer, the copies queued, the run in progress with copies
left, and the paper it needs against what is on hand; a desk that stops
reporting shows as offline after 45 s. The targets (main, per A size, per
item), hidden items, print order, paper materials and global print settings
are one document per account that every desk syncs, merged per setting so
two devices changing different ones never overwrite each other; the linked
files stay on each computer. Owners and admins can change the targets (saved as
they type), set the copies to print - by hand or filled to target, for one
paper size or all, sent to the desk by themselves a moment after the last
change - and ask it to print. The desk's own fills run on the desk when asked
from the page (from the last closed event, and the paper fits when paper
is short), and prints can be hidden (printed elsewhere) or shown again
there too. A desk also sends up any shared setting Zollify has none of yet,
not only when Zollify has no settings at all. A request is taken by one desk, once, and expires after 10
minutes; printing on request only happens on a desk that has *Print when
asked from Zollify* switched on under Setup. Nothing pushes: desks and the
page poll. When the printer waits for someone (a Canon asking for the next
sheet in the manual feed tray and a press on OK), the desk says so and the
page shows it; each new wait also raises a *Printer waiting* notification
(kind `print-desk`, low level), so it pops up only on devices that switched
it on under Settings → This device → Notifications, and reaches webhooks
that listen for it. The desk also reads the printer's ink tanks and
maintenance cartridge every five minutes (a Canon on the network serves them
in its Remote UI's `/JS_MDL/model.js`, in 10% steps); each can be linked to a
Sourcing material in Print Desk (shared like the paper materials). The page
shows the levels with the stock, and a tank turning low or empty, or the
cartridge nearly full, raises an *Ink and maintenance* note once: for everyone
when none of its material is in stock, quietly for the devices that asked
otherwise. A tank whose level jumps back up was swapped, and takes one off its
material.

*Print Farm* - the `print-farm` module (under Products) shows the Print Farm
desktop app (apps/print-farm) from any device. Print Farm runs 3D printers
(Bambu Lab, PrusaLink, Klipper through Moonraker), keeps a library of models
linked to products and variants, turns the copies wanted into build plates,
slices and prints them, and counts finished copies into stock. Each desk
reports every few seconds: each printer's state, progress, time left, plate,
message and filament, the plates queued with what is on them, the copies
wanted, and which items have a model; a desk that stops reporting shows as
offline after 45 s. The targets (main, per item), hidden items, order, the
spacing between parts on a plate and whether finished copies go into stock
are one document per account that every desk syncs, merged per setting like
Print Desk's; the model files stay on each computer. Owners and admins can
change the targets (saved as they type), set the copies wanted (sent to the
desk by themselves a moment after the last change), ask the desk to fill them
to target or to plan the plates, and start the next plate on one printer or
on every idle one. A request is taken by one desk, once, and expires after
10 minutes; starting a print on request only happens on a desk that allows
it under Setup. When a printer finishes a plate and waits for the bed to be
cleared, or a print fails, the account gets a *Plate done* note (kind
`print-farm`; low level for a plate done, normal for a failure), once per
plate, even over a restart of the server.

*Wholesale* - the `wholesale` module (admins) sells to shops outright, the
reverse of consignment. **Trade prices**: per product, whether it is offered
to the trade, price tiers by quantity (the highest tier a line reaches
applies, else the list price), minimum order, pack size (orders round up to
whole packs), lead time in working days, and the description, materials and
dimensions the catalogue shows - kept apart from the catalogue, keyed by
product id. **Customers**: the shops, with contact, VAT and enterprise
numbers, address, currency, terms and a discount off the tier price.
**Orders** go draft, confirmed, packed, shipped, invoiced, paid, or
cancelled on the way; lines are priced from the tiers and the customer's
discount when added and can be changed by hand, a line shows what is in
stock, and a packing slip prints. Stock and revenue stay core's: the module
makes a store-kind event named *Wholesale* once (kept out of the event
pool), a confirmed or packed order claims its units on it the way an event
claim does, and shipping records the order as a sale there, paid "on
invoice", at the account's own VAT, so stock, the books and the reports
follow with nothing re-entered. The expected ship date (the longest lead
time among the lines, in working days from confirmation) shows on the home
calendar. **Variants**: tiers are entered against the product's price, and
a variant with a price of its own gets the same discount off it (A4 at 20
going for 10 makes the 30 A3 go for 15), in orders and the catalogue alike.
Per product, the catalogue shows variants as items of their own (the zodiac
animals of one keychain, each with its photo, SKU and prices), as sizes of
one item (a row each with its price), or automatically: a variant with a
photo of its own is an item of its own. The **catalogue** is built on the
device from the catalogue and its photos (written into the page, so they
show in the PDF and in the Android viewer), narrowed by type, with tier
prices or one customer's own, as a PDF or a page to print. Invoicing goes through Peppol or by hand for now;
reverse charge for a VAT-registered customer abroad is the invoice's, not
the till's. Writes are refused from a shared till.

*Deployment* - multi-stage Dockerfile, compose, `deploy.sh` that backs up before
restarting (and `--auto` for an unattended timer), `/health`, and the gateway
serving the built shell. See *Deploying on a VPS* below.

*Android shell* - `android/`, three flavours, self-update for compat/full via
`/api/updates/*`; see `.github/workflows/android.yml`.

*Oldest browser* - Chrome or Android System WebView 89. The APK installs from
Android 7 (minSdk 24), but what runs the app is the device's WebView, and on a
device without the Play Store that can be far older than the Android version
suggests. What sets the number is import maps (89), which runtime modules
resolve the shell through and nothing can stand in for. Both Vite builds
target `chrome89`, so newer syntax is rewritten rather than shipped, and
`apps/web/src/compat.ts` fills in the newer calls the code makes
(`crypto.randomUUID` and `.at()` from 92, `Object.hasOwn` from 93) - write
anything else so it runs on 89 rather than adding a fill. A device below the
floor - or one where the app fails to mount for any other reason - gets a
plain notice instead of a blank screen, from
`apps/web/public/webview-check.js`; keep its `MIN_CHROME` and the two build
targets in step. In CSS, `:has()` (105), `dvh` (108) and `color-mix()` (111)
are used only where the page still works without them.

**Not built:**

- **Billing** - deferred. The per-account enabled-modules list is its seam.

The twenty-point security baseline is tracked in [SECURITY.md](./SECURITY.md),
with each control pointing at where it is enforced. Two items remain open, both
genuinely not-yet-needed: **file upload limits** (product images are stored
locally and never uploaded) and **response schemas**, which would make response
trimming structural rather than a per-route convention.

## Deploying on a VPS (EC2 + Caddy)

The host needs Docker, git and Caddy - nothing else. Images are built by
GitHub Actions and pushed to GHCR on every push to `master`; the host only pulls.

1. **Clone and configure.** `git clone` to `/home/ubuntu/zollify`, then
   `cp apps/server/.env.example apps/server/.env`. Nothing in it is required:
   the signing secret is minted into the data volume on first start, and the
   first account created on the fresh server becomes its owner - open the
   site once it is up and pick *Set up this server*. The repo and its
   GHCR package are public, so pulling needs no token - make sure the package
   `zollify` is set to public under the repo's Packages page once.
2. **Caddy.** Add the block from `apps/server/Caddyfile.example` to your
   Caddyfile and reload. Caddy does TLS; the gateway listens on
   `127.0.0.1:8787` only and trusts `X-Forwarded-Proto`. If Caddy itself runs
   in Docker, set `CADDY_NETWORK=<its network>` in `.env` (see
   `docker network ls`) and proxy to `zollify:8787` - the container joins
   that network on deploy.
3. **First start.** `./apps/server/deploy.sh --auto` - pulls the image, the
   Android APKs from the latest release, and starts the container. Check
   `https://<host>/health`.
4. **Deploy on push.** Add repo secrets `DEPLOY_HOST`, `DEPLOY_USER`,
   `DEPLOY_SSH_KEY` (private key; put its public half in the server user's
   `~/.ssh/authorized_keys`), `DEPLOY_PATH` (`/home/ubuntu/zollify`) and
   optionally `DEPLOY_PORT`. `.github/workflows/deploy.yml` then SSHes in after
   each image/APK build and runs `deploy.sh --auto`: `git pull`, fetch APKs,
   pull the image, restart only when it changed (a SQLite backup lands in
   `backups/` first).
5. **Update button.** `sudo cp apps/server/systemd/zollify-deploy.* /etc/systemd/system/`
   then `sudo systemctl enable --now zollify-deploy.path`. Settings → Server
   admin → *Update server* drops `apps/server/deploy/requested`; the path
   unit runs the same `deploy.sh --auto`. `journalctl -u zollify-deploy`
   shows what it did.

Rollback: `ZOLLIFY_IMAGE_TAG=<older sha> ./apps/server/deploy.sh --auto`;
every image is also tagged with its commit, and Server admin shows the one
running.

## A note on verification

`declare module '*.vue'` means a missing component still typechecks. The build
is the gate for component wiring, not `tsc` - `npm run build -w @zollify/web`
is part of CI for that reason.
