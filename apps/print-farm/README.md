# Print Farm

A desktop app (Electron) for the 3D printers: a library of model files linked
to Zollify products or variants, build plates planned from the copies you want,
sliced with OrcaSlicer, Bambu Studio or PrusaSlicer, sent to Bambu Lab, Prusa
(PrusaLink) or Klipper (Moonraker) printers on the local network, and the
finished copies counted into the Zollify inventory.

It works like Print Desk (apps/print-desk) does for paper: the files, profiles
and printer passwords never leave this computer; only the stock count, the
shared targets and what the farm is doing go to Zollify.

## Needs

- One or more printers on the same network as this computer:
  - **Bambu Lab** (X1, P1, A1) with **LAN mode** on. The access code and serial
    number are on the printer's network screen.
  - **Prusa** (MK4, MK3.9, XL, MINI, Core One) with **PrusaLink**: the user
    (`maker`) and password are on the printer under Settings → Network.
  - **Klipper** with **Moonraker** (Voron, Creality K1 rooted, Sovol…), and its
    API key if it asks for one.
- The slicer each printer slices with, installed: **OrcaSlicer**,
  **Bambu Studio** or **PrusaSlicer**. The usual install folders are found on
  their own; otherwise point the app at them under Setup → Slicers.
- The slicer's profiles for each printer, exported from the slicer:
  - OrcaSlicer / Bambu Studio: the printer (machine) and process profiles and
    the filament profile, as `.json` (in the slicer: the profile's menu →
    Export, or the user presets folder).
  - PrusaSlicer: a config `.ini` (File → Export → Export Config), and a
    filament `.ini` if you keep it apart.
- A Zollify account on a server you can reach, as an owner or admin (staff
  cannot change the inventory).

## Run

On Windows, double-click **Print Farm.cmd** in this folder. It installs the
dependencies on first run, then builds and starts the app. From a terminal at
the repo root:

```bash
npm run start -w @zollify/print-farm
```

## How it works

- **Sign-in** is the shell's, as in Print Desk: a password, or a QR approved
  from a signed-in phone. The refresh token and every printer's access code,
  password or API key are kept encrypted with Electron's `safeStorage` and never
  sent to the window.
- **Library**: add STL, OBJ or 3MF files (or drop them on the list). Each file
  is read for its size and volume (a 3MF with components in other model files,
  as Bambu Studio and OrcaSlicer save them, is read whole). Link it to the
  Zollify item its prints add to, name the filament it prints in, and say how
  many copies one print makes (a set of four earrings: 4). A model not linked
  to an item can still be planned and printed; it is not counted into stock.
- **Copies wanted** (Plates): per item, the copies to print. **Fill** sets
  every linked item at once:
  - **To target**: what it takes to reach its target from its Zollify stock
    (its own target, else the main one under Setup);
  - **From last event**: what the last closed event sold of it (stores left
    out, reverted sales taken off), 0 for what it sold none of;
  - **From forecast**: what the next event should sell, as Print Desk reckons
    it (sales per event day over the last year, times the next event's days,
    scaled by how its earlier editions sold), less what is on hand. ↑ ↓ set the order:
  the first items go on the first plates. **Hide** leaves an item out of the
  fills and plans (printed elsewhere).
- **Plan plates** packs the prints onto the beds (electron/plan.ts):
  - how models share a plate (Setup → A plate holds):
    - **Auto** (the default): a model that fills plates gets plates of its
      own; what is left of it, less than a plate, shares a plate with the
      leftovers of other models in the same filament whose prints take about
      as long (within 2× by default, Setup → Models share a plate when…), so
      no plate of keychains waits hours on one vase;
    - **Always one model**: a failed plate loses one item only;
    - **Any models in one filament**: the fewest plates, sizes mixed;
  - **Fill a last plate's free space** (on by default): a last plate with room
    left is filled up with more of the model it holds most of, so 8 dragons
    wanted on a plate that fits 12 prints 12. The plate says how many are
    extra; they go into stock with the rest;
  - a plate goes to a printer with its filament loaded, else to any printer
    that fits it, and says what to load;
  - of the printers that can take it, the one with the least work planned gets
    it, so the farm finishes together;
  - parts are packed by footprint (MaxRects, best short side fit), turned 90°
    when that fits more and the model allows it, with the spacing from Setup
    between them and the printer's margin free along the edges;
  - copies already on plates being printed are left out; plates not started
    are planned again each time. What fits no printer (too tall, too wide) is
    named.
- **Slicing**: the plate is written as a 3MF with each part placed as planned
  (electron/threemf.ts), and sliced by the printer's slicer
  (electron/slicer.ts):
  - OrcaSlicer, Bambu Studio: `--load-settings "machine.json;process.json"
    --load-filaments filament.json --arrange 0 --orient 0 --slice 0
    --export-3mf plate.gcode.3mf`. A Bambu printer gets that file; for the
    others its plate's G-code is taken out of it.
  - PrusaSlicer: `--export-gcode --dont-arrange --load config.ini --output
    plate.gcode`; binary G-code (`.bgcode`) when the profile asks for it.
  - A printer's **More slicer arguments** go last on the command line, so they
    can override any of these.
  - The slicer's time and filament replace the planner's guess, and each model
    learns from them what one print takes.
- **Print settings, in layers** (electron/settings.ts): slicer settings over
  a printer's profiles, by the slicer's own keys as its profile files write
  them (`prime_volume`, `flush_multiplier`, `sparse_infill_density`,
  `wall_loops`; PrusaSlicer's `wipe_tower`, `fill_density`, `perimeters`):
  - **per printer** (Printers → Print settings for this printer): what that
    printer always needs, such as its purge volumes or bed type;
  - **per model** (Library → Settings): over the printer's, wherever the
    model prints: more walls, supports, another infill. A plate is sliced with
    one set of settings, so a model with settings of its own shares plates only
    with models with the same;
  - **per plate, once** (Plates → Adjust): over both, for that plate only, and
    gone when it is planned again. Layer height, infill and walls have boxes of
    their own, showing what the last slice used.
  They reach the slicer in its profiles, not as command-line flags: OrcaSlicer
  and Bambu Studio get copies of the printer's JSON profiles with each key set
  where a profile has it (keys none has go into the process profile);
  PrusaSlicer gets one more .ini, loaded after the others.
- **Fit in a time** (Plates → Adjust → Fit in): a plate that takes 24 h but is
  needed in 22 h is sliced again, a step quicker each time, until it fits: less
  infill, then thicker layers (up to 70% of the nozzle), then a wall fewer,
  then thicker layers still. It keeps the first step that fits (or the quickest,
  and says so), shows the time before and after, and **Reset** takes it back.
  Plates with settings of their own don't teach the models' usual print times.
- **Trying a printer** (Printers → a printer → Test connection, Test slice):
  - the connection end to end: Bambu's MQTT and its FTPS (where uploads go),
    PrusaLink's sign-in and its storage (and whether the one set is there),
    Moonraker and Klipper's state and its G-code folder; a line for each;
  - a 20 mm cube sliced with the printer's profiles and settings (not sent):
    the time and filament it takes, the layer height, infill and walls the
    slicer used, and for each of the printer's settings whether the slicer
    took it, so a setting with a wrong key or value shows at once.
- **Printer errors, as the printer gives them**: Bambu's HMS list and print
  error are decoded (the code as Bambu writes it, which part of the printer, how
  serious) with a link to Bambu's error lookup; Bambu's own texts are not
  bundled. Klipper's own words come through when it shuts down or a print errs,
  and Moonraker's display message while printing. They show on the printer's
  card, on the Zollify page, and in a failed plate's notification.
- **History** (tab): every plate that ended, for the failure rates per printer
  and per model, what failed plates wasted (filament and its cost), and the
  commonest reasons; over 30 or 90 days or all of it (the last 3000 plates).
- **Cost per copy** (Library): filament (at its Sourcing price), printer time
  (Printers → Cost an hour; the average of the printers in use) and failed
  prints (at the model's failure rate, from 5 prints on), over the copies a
  print makes; hover for the parts. **Write costs to Zollify** puts it onto
  each linked product or variant, as editing the product would (it asks
  first, listing the changes). A product whose cost Sourcing keeps from a
  dossier recipe gets it written over again by Sourcing.
- **Pictures** (Library): a linked model shows its product's picture (the
  thumbnail Zollify already syncs); one with none gets a picture drawn once
  from its mesh.
- **3D preview**: click a plate's picture (or **3D** on a model in the
  Library) to see it in 3D (three.js): the bed with a 10 mm grid and its
  margin, every part placed and turned exactly as the slicer gets it, one
  colour per model. Drag to turn, right-drag to move, wheel to zoom; the
  pointer over a part names it.
- **Filament and cost** (Setup): link each filament to its material in
  Zollify's Sourcing (a material counted in g, or in kg or spools of 1 kg:
  the grams per unit say which). Then:
  - each plate, the queue and each model's copy show what their filament
    costs, at the price of the batch now in use (Sourcing's printing calls
    give it);
  - a finished plate takes its grams (the slicer's figure) off the material,
    a failed one as far as it got, as waste; the plate's id makes a resend
    count once, and Sourcing warns when a material runs low as usual;
  - what a plate cost stays with it once logged.
  It goes through the sign-in (an owner or admin, Sourcing on). The links are
  shared with every farm desk of the account.
- **Printing** (electron/printers.ts), started per plate, per printer (Start
  next plate) or on every free printer:
  - Bambu Lab: the `.gcode.3mf` goes up by FTPS (implicit TLS, port 990, user
    `bblp`, the access code), then a `project_file` command over MQTT (TLS,
    port 8883) starts it, from the AMS slot set for the printer or the external
    spool. The printer's certificate is Bambu's own and isn't checked: the app
    only ever talks to the address you typed.
  - PrusaLink: `PUT /api/v1/files/usb/<name>` with `Print-After-Upload`, HTTP
    digest sign-in (or an API key when no user is set).
  - Moonraker: `POST /server/files/upload` with `print=true`, and the API key.
- **Following the plates**: every 5 s each printer's state is read (Bambu's
  MQTT reports, `/api/v1/status` and `/api/v1/job`, `/printer/objects/query`).
  A plate is done when its printer says finished for its file, failed when it
  fails or is cancelled. A printer that went idle mid-plate, or moved on to
  another file, asks "Did it finish?": **It printed** or **It failed**. A free
  printer (idle, or done with its last plate) takes the next plate only when
  someone presses Start, since its bed has to be cleared first.
- **Stock**: a done plate's copies come off the counts and, with "Add printed
  copies to Zollify stock" on, are added onto Zollify's count as it is at that
  moment (an `inventory.set` op, as a stock count in the web app makes). A
  plate that could not be counted (offline) is counted later.
- Settings, the library and the plates live in `print-farm.json` in the app's
  user-data folder; sliced plates in `plates/` beside it.

## In Zollify

With the Print Farm module switched on for the account (`modules/print-farm`),
the app syncs with Zollify while signed in (electron/farm.ts, main.ts):

- The main target, item targets, hidden items, order, spacing, filament
  materials and "add to stock" are shared with every farm desk of the account, merged per setting.
- Every 5 s the desk reports its printers (state, progress, time left, the
  plate on it), its plates with their filament and cost, the copies wanted and the items it has models for.
- It takes requests made in Zollify: set counts, fill (to target, from the
  last event, from the forecast) and plan plates always; start plates only with **Start plates when asked from
  Zollify** switched on (Plates or Setup, off by default).
- A printer finishing a plate raises *Plate done* (kind `print-farm`), so the
  phones that asked hear that a bed needs clearing; a failed print does too.

## Not checked against real printers yet

The slicer command lines and the printers' protocols follow the slicers' and
printers' own documentation (OrcaSlicer and Bambu Studio wikis, OpenBambuAPI,
the PrusaLink OpenAPI spec, Moonraker's API) and are tested against fakes, not
real printers. If a slicer refuses an argument, a printer's **More slicer
arguments** can put it right without a new build.
