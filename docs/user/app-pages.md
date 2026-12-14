# App pages

quicklogger has seven pages, reachable from the drawer (top-right
hamburger): **Log Fuel**, **Log Odometer**, **History**, **Maintenance**, **Stats**,
**Vehicles**, **Settings**. The active page is highlighted in the drawer. This
page walks through each one.

At the bottom of the drawer, a small footer shows the running app
version (e.g. `v0.2.0`) alongside a `GitHub ↗` link that opens the
source repo in a new tab. Useful for confirming a deploy went through
and for finding release notes.

Volume and distance figures throughout this page — chips, previews,
history, stats, maintenance — follow your LubeLogger instance's
configured units (gallons or liters; miles or km). Examples below use
the defaults (`Gal`, `mi`); see [`units.md`](units.md) for the full
picture.

## Log Fuel (`/`)

The home page. Everything that follows assumes a vehicle is selected: the
page picks the vehicle from the `?vehicleId=` query param if present,
otherwise the vehicle you last picked (`lastVehicleId`, see below), and
otherwise the first vehicle returned by LubeLogger.

### Last-fillup strip

If the selected vehicle has a previous fillup, two muted text lines
appear above the vehicle picker:

        Last fill: 87,234 mi · May 5, 2026 (7 days ago)
        10.80 Gal · $39.42 · Costco Pump 4

Source is either the live LubeLogger fetch or, when offline, a local
snapshot. An amber `offline copy` chip appears next to the date when the
strip is being rendered from local data. See
[`odometer-prefill.md`](odometer-prefill.md) for the full strip + prefill
behaviour and [`offline-queue.md`](offline-queue.md) for what "offline"
means here.

### Form fields

| Field                         | What it does                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Vehicle**                   | Button-style row showing the vehicle's LubeLogger photo (when set) and year/make/model. Tap it to jump to the Vehicles page and pick a different one. The generic car icon shows as a fallback for vehicles without a photo or when the image isn't reachable.                                                                                                                                                 |
| **Odometer**                  | Whole-number input, pre-filled with the previous reading when prefill is on — typing `.` or `,` does nothing. A `prefilled` tag sits in the input until you interact. When the field is empty, the placeholder hints the previous reading, or reads **"No last fuel up"** if there isn't one yet.                                                                                                              |
| **`+N mi`/`+N km` chip**      | One-tap increment below the odometer field, labelled in your instance's distance unit. The number (`N`) reflects your **Quick increment** setting; the chip is hidden if you set it to 0 or disable prefill.                                                                                                                                                                                                   |
| **Date**                      | Native date picker, defaults to today.                                                                                                                                                                                                                                                                                                                                                                         |
| **Volume**                    | Decimal input + `Gal`/`L` toggle pill on the right.                                                                                                                                                                                                                                                                                                                                                            |
| **Cost**                      | Decimal input + currency dropdown (USD/CAD/EUR/GBP/MXN).                                                                                                                                                                                                                                                                                                                                                       |
| **FX rate**                   | Only appears when the FX provider chain is unreachable. See [`currency-fx.md`](currency-fx.md).                                                                                                                                                                                                                                                                                                                |
| **Fill to full**              | Toggle button. Blue when on (default on).                                                                                                                                                                                                                                                                                                                                                                      |
| **Missed fillup**             | Toggle button. Blue when on. Marks the entry as one where a previous fillup was missed (so LubeLogger's fuel-economy calcs handle the gap).                                                                                                                                                                                                                                                                    |
| **Note · station · grade**    | Free-form text. Plain string, sent to LubeLogger's `notes` field.                                                                                                                                                                                                                                                                                                                                              |
| **`+N mi`/`+N km` this tank** | Read-only line below the odometer, shown once you've entered a new reading. The blue number is how far you've driven since the previous fillup (this reading minus the last), in your instance's distance unit.                                                                                                                                                                                                |
| **Will log** preview          | Blue summary line appearing when both volume and cost are valid. Shows the converted volume (gal or L, matching your instance) plus the cost in your LubeLogger instance's currency (it falls back to USD only on a cold cache), plus a fuel-economy figure since last fill when computable — MPG on a gal+mi instance, L/100km on a L+km instance; hidden on mixed unit pairings. See [`units.md`](units.md). |
| **Log fillup**                | The submit button. Disabled until odometer, volume, cost, and date are all valid (>0 / non-empty).                                                                                                                                                                                                                                                                                                             |

### What happens on submit

See [`offline-queue.md`](offline-queue.md) for the toast colours and the
queue behaviour. In short: green toast = posted; amber = saved locally
and will sync later; red = LubeLogger rejected it (fix and retry).

When your device is offline, an amber banner at the top of the form
warns you up front and the submit button reads **Save offline** instead
of **Log fillup** — the entry is queued and synced when you reconnect.
See [`offline-queue.md`](offline-queue.md).

**Photo OCR (v0.2.0+):** when an OCR provider is configured, the camera
buttons render side by side in a single row above the odometer/date grid
— one to read the pump display, one to read the odometer — letting you
snap a photo to pre-fill the form. After a photo is read, a **set from
photo** cue (or a date-missing warning) chip appears under the Date
field, and an **Attach photo to this record** (or **Attach photos to
this record**, when both a pump and odometer photo were sent) checkbox
row lets you send the photo along with the entry — the OCR-resized copy
that was actually read, not the original full-size capture. See
[`photo-ocr.md`](photo-ocr.md) for setup and walkthrough.

## Log Odometer (`/odometer`)

Log an odometer reading **without a fill-up**, and keep track of miles on
your **Equipment** — a trailer, a roof tent, a bike rack, a set of tires —
without opening LubeLogger.

- **Odometer photo** (when [photo OCR](photo-ocr.md#on-log-odometer-v040)
  is set up) — snap the dash, check the reading, tap **Use** to fill the
  Odometer field. The photo is attached to the LubeLogger record unless you
  untick **Attach photo to this record**; a reading saved offline goes
  without it.
- **Odometer** — starts filled with the vehicle's current mileage from
  LubeLogger, greyed with a `prefilled` badge. Type the new reading; a
  `+220 mi since last reading` line shows the distance. Buttons stay
  disabled until you change the number, so you can't log a zero-distance
  entry by accident.
- **Date** — today by default.
- **Equipment** — each item shows its miles so far, an **Equipped** tag when
  it's on, and one button:
  - **Equip** — when you put it on. Enter the odometer first: the reading is
    logged _without_ the item (so miles it didn't travel aren't counted),
    then it's marked Equipped.
  - **Unequip** — when you take it off. The reading is logged _with_ the
    item (it gets the miles up to now), then it's marked not Equipped.

  While an item is Equipped, every reading counts toward it — the ones you
  log here and the ones LubeLogger records with each fill-up. No equipment?
  Add it once under the vehicle's **Equipment** tab in LubeLogger.

- **Note** — optional (Equip / Unequip fill in "Equipped …" / "Unequipped …"
  if you leave it blank).

A trip with a trailer is then: **Equip** before you leave, log fuel as
usual, **Unequip** when you're back.

If the reading is lower than the last one, an amber **1 issue found**
box asks you to confirm with **Submit anyway** — same as a fill-up.

After **Log odometer**, **Equip** or **Unequip**, a green toast confirms the
reading and you land on **Maintenance**, just like after a fill-up,
so any service the new miles just made due shows up. If LubeLogger logged
the reading but refused to change **Equipped**, the toast is amber and says
so — the reading still counts.

Works offline, like Log Fuel: the button reads **Save offline**, the
reading is queued on the device, you land on **History** with an amber
**Queued** badge, and it syncs when you reconnect. The equipment list and
current odometer are remembered from your last online visit, so readings
still count toward what's Equipped with no signal. **Equip** and
**Unequip** work offline too: the reading and the change are saved together,
the item shows **waiting to sync**, later readings count toward it, and both
reach LubeLogger in the order you tapped them. While earlier entries for
the vehicle are still waiting to sync, a new reading — even online — joins
the queue behind them (amber "Queued behind earlier entries — will sync in
order") and you land on **History**, so nothing jumps ahead of them. If
the page has never been opened online on this phone, it says the equipment list isn't loaded yet,
and anything marked **Equipped** in LubeLogger is attached when the reading
syncs. Your LubeLogger API key
needs edit access (the same key that logs fill-ups already has it).

Like the other pages, the **vehicle card** at the top switches vehicles
and the picker brings you straight back here.

## Vehicles (`/vehicles`)

A flat list of every vehicle LubeLogger knows about. Each tile shows:

- The vehicle's LubeLogger photo, with the generic car icon shown only as a fallback for vehicles without a photo or when the image isn't reachable. The same photo also appears on the Log Fuel vehicle button and the History, Maintenance, and Stats vehicle cards.
- The vehicle's year + make + model, joined with spaces, skipping
  blanks.
- The LubeLogger vehicle id underneath (small grey text). Useful for
  Apple Shortcuts URL-deep-link recipes — see
  [`shortcuts.md`](shortcuts.md).

Tap a tile to:

1. Persist that vehicle id as your "last vehicle" in localStorage.
2. Navigate back to the page that sent you here. By default that's
   `/?vehicleId={id}` (Log Fuel). If you arrived from `/odometer`, `/maintenance`,
   `/history`, or `/stats` via that page's vehicle card, you land back
   on that same page with `?vehicleId={id}` instead — the picker
   honors a `?from=` query so the round-trip stays in context.

The vehicle list is read-only inside quicklogger — to add or edit
vehicles, do it in LubeLogger directly.

If LubeLogger returned no vehicles (none defined, or the API is
unreachable on first load), the page says:

> No vehicles found in LubeLogger.

## Settings (`/settings`)

All settings on this page are **per-device** — they persist in your
browser's `localStorage` under the key `quicklogger.prefs`. They do not
touch LubeLogger and do not sync between devices.

If you're looking for the deploy-wide knobs (LubeLogger URL, target
currency, FX provider chain), see [`configuration.md`](configuration.md).

| Label                          | What it does                                                                                                                                                                                                                    | localStorage field                              |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| **Default volume unit**        | `Gallons` / `Liters` toggle. New form opens with this unit pre-selected. Server still converts to whatever LubeLogger expects.                                                                                                  | `defaultVolumeUnit` (`gal` or `L`)              |
| **Default currency**           | Dropdown of the same five currencies the form accepts. New form opens with this currency pre-selected.                                                                                                                          | `defaultCurrency` (ISO 4217 code)               |
| **Odometer prefill**           | `On` / `Off` toggle. Off = form opens with an empty odometer field; the quick-increment chip is also hidden.                                                                                                                    | `odometerPrefillEnabled` (bool, default `true`) |
| **Quick increment (mi or km)** | Number input; label reads your instance's distance unit. The `+N` chip below the odometer field adds this many units per tap. Set to `0` to hide the chip while keeping the prefilled value.                                    | `odometerIncrementMi` (int, default `300`)      |
| **Smart checks**               | `On` / `Off` toggle. On = advisory chip appears at submit time when the form looks off (lower odometer than last, future date, tiny volume, etc.); the chip has a `[Submit anyway]` override. Off = no chip, no extra friction. | `smartChecksEnabled` (bool, default `true`)     |
| **Fill-ups kept per vehicle**  | Number input. History shows at most this many synced fill-ups per vehicle on this device; older synced ones are pruned. Queued and failed fill-ups are always kept.                                                             | `historyKeepPerVehicle` (int, default `200`)    |

One field is also persisted but has no UI on this page: `lastVehicleId`,
set automatically when you pick a vehicle on `/vehicles` or submit a
fillup. The Log Fuel page falls back to this when no `vehicleId` query
param is present. The full set of persisted fields (these six plus
`lastVehicleId`) is defined by `DEFAULT_PREFS` in
`src/lib/client/prefs.ts`.

A small footer reminds you:

> Server converts to the LubeLogger-configured target unit and currency
> before posting. These prefs only affect form defaults.

### LubeLogger server

At the bottom of Settings is a read-only **LubeLogger server** block. It does
not change anything — it just reports what quicklogger sees when it talks to
your LubeLogger instance:

- **Connection status** — a coloured dot and label:
  - 🟢 **Connected** — LubeLogger is reachable and the API key is accepted.
  - 🔴 **API key rejected** — LubeLogger refused the key; check
    `LUBELOGGER_API_KEY` (see [`configuration.md`](configuration.md)).
  - 🟡 **Can't reach LubeLogger** — no response; it may be down, restarting,
    or unreachable from this device's network.
- **Version** — the running LubeLogger version (e.g. `v1.6.5`).
- **Update available** — an amber badge with the newer version (e.g.
  `v1.6.5 → v1.7.0`) when LubeLogger reports a newer release. There's no update
  button — quicklogger can't update LubeLogger, it only surfaces the hint.

The result is cached per-device (localStorage key `quicklogger-server-info`) so
the block paints instantly on revisit. The Settings page itself is read-only;
the cache is refreshed in the background once per full page load (at app boot,
from the shared layout), not each time you open Settings — so the value shown
can be up to one reload stale.

### quicklogger updates

quicklogger also checks **its own** version against the latest quicklogger
GitHub release and shows an informational "update available" hint. It never
updates itself — deploy stays manual (`docker compose pull && docker compose
up -d`). The hint appears in three places.

**Settings → quicklogger block.** A sibling of the LubeLogger server block:

- 🟢 **Up to date** — running the latest release (or the check couldn't reach
  GitHub); shows just the running version, e.g. `v0.2.3`.
- 🟡 **Update available** — a newer release exists; shows `v0.2.3 → v0.2.4`, a
  **Release notes** link to the GitHub release, and a reminder to
  `docker compose pull && up -d` when you're ready.

**Home banner.** When an update is available, a dismissible amber banner at the
top of the Log Fuel page reads `quicklogger v0.2.4 available` with a **Release
notes** link. Dismissing it (×) hides it for that version; a newer release
brings the banner back. Dismissal is per-device.

**Drawer footer dot.** A small amber dot next to the version in the menu drawer
footer, shown only when an update is available. Purely indicative — the GitHub
link beside it is unchanged.

The version comparison is cached per-device with the rest of the server info
(localStorage key `quicklogger-server-info`); the dismissed banner version lives
under `quicklogger.dismissedUpdateVersion`.

## Maintenance (`/maintenance`)

A read-only list of upcoming maintenance reminders pulled from
LubeLogger for the active vehicle. Each row shows what's due, an
urgency chip (`Past Due` / `Very Urgent` / `Urgent`), and a due
context line — either a date (`Due Apr 12, 2026 · 31 days overdue`),
an odometer reading (`Due at 115,316 mi · 5,764 mi to go`), or both.

quicklogger relies on whatever reminders you've configured in
LubeLogger — there's no UI here to create, edit, or dismiss them.
Anything LubeLogger flags as `NotUrgent` is hidden; the page is
about what's actually approaching or past due.

The page is reachable two ways:

- **From the drawer** — tap `Maintenance` in the hamburger menu. The
  active vehicle is the one you most recently picked or submitted
  against (same `lastVehicleId` the form uses).
- **After a successful fuel submit** — the app auto-navigates here
  from the Log Fuel page so you see the heads-up without having to
  reach for the menu. Queued (offline) submits go to **History**
  instead — Maintenance needs live data it can't reach, while History
  is stored on the device and shows your entry with its `Queued` badge.

Tap the **vehicle card** at the top to switch which vehicle's
reminders you're looking at. The picker (`/vehicles`) returns you
straight back to Maintenance after you pick, rather than dumping
you on Log Fuel.

States you may see:

- **Looks good** — your active vehicle has no `Urgent`,
  `VeryUrgent`, or `PastDue` items right now.
- **Couldn't reach LubeLogger right now** — the API call failed.
  Try again once you're back online; no data is cached locally for
  this page in this version.
- **Pick a vehicle first** — quicklogger doesn't know which vehicle
  to show. Tap through to `/vehicles` and select one.

Below the vehicle picker, a **Plate + VIN** card shows the active
vehicle's license plate and VIN (pulled from LubeLogger). Tap either
row to copy the value to your clipboard — handy at a parts counter
or filling in an insurance form. Each row briefly flashes
`Copied ✓` for confirmation. If your vehicle doesn't have one of
the two fields set in LubeLogger, that row hides; if neither is
set, the card hides entirely.

A small "← Back to Log Fuel" link at the bottom returns you to the
form.

## Stats (`/stats`)

A read-only summary of what a vehicle has cost you, pulled from
LubeLogger for the active vehicle. Everything here is LubeLogger's own
numbers — quicklogger only adds them up; there's nothing to edit.

The page shows:

- **Total cost of ownership** — the sum of LubeLogger's fuel, service,
  repair, upgrade, and tax costs for the vehicle, with the total number
  of records underneath. Running costs only — a vehicle's purchase
  price is shown on its own line below the breakdown, and only if you've
  set one in LubeLogger.
- **Cost breakdown** — one row per category (Fuel, Service, Repairs,
  Upgrades, Tax) with its total and record count. Categories with no
  records are hidden, so you only see what actually applies.
- **Last reported odometer** — the most recent reading LubeLogger has.
- **Reminders** — a compact status showing how many reminders are
  `Past Due` and how many are upcoming (e.g. **2 Past Due**, **7 upcoming**).
  Tap it to jump to the full Maintenance list for the same vehicle, which
  names each one. (It deliberately doesn't name a single reminder here —
  LubeLogger's "next" reminder is the next _upcoming_ one, so showing it
  beside the Past Due badge made an upcoming item look overdue.)

Like Maintenance and History, a **vehicle card** at the top switches
which vehicle you're looking at (the picker returns you straight back
to Stats), and a **Plate + VIN** card sits below it.

States you may see:

- **No records logged for this vehicle yet** — the vehicle has no fuel,
  service, repair, upgrade, or tax records in LubeLogger, so there's
  nothing to total.
- **Couldn't reach LubeLogger right now** — the API call failed. Stats
  are online-only; nothing is cached locally for this page. The vehicle
  card still shows so you can switch vehicles or head back.
- **Pick a vehicle first** — quicklogger doesn't know which vehicle to
  show. Tap through to `/vehicles` and select one.

A small "← Back to Log Fuel" link at the bottom returns you to the form.

## History (`/history`)

A scrollable list of the fillups you've logged through this PWA for
the active vehicle. One card per entry, newest date first.

Only the most recent synced fill-ups are kept per vehicle on this
device — the number is the **Fill-ups kept per vehicle** setting
(default 200; see Settings above). Older synced entries are pruned once
you're past the cap, so a very long history won't grow without bound.
Queued and failed entries are never pruned.

A vehicle card at the top mirrors the one on Log Fuel and Maintenance —
tap it to switch which vehicle's history you're looking at. The
picker returns you straight back to History after you pick.

Each card shows:

- **Status badge** when relevant. Amber `Queued` means the entry is
  waiting to sync; rose `Failed` means LubeLogger rejected it; grey
  `Skipped` means it synced but was already in LubeLogger, so it wasn't
  written twice. No badge means the entry posted successfully.
- **Date line** — the date you logged, plus a relative phrase
  (`May 12, 2026 · yesterday`, `Apr 7, 2026 · 36 days ago`).
- **Odometer reading**.
- **Volume + cost line** — formatted as `14.279 gal · $50.96` (a
  locale-correct currency string — `CA$50.96` on a CAD entry, and so on).
- **Unit price** — what one unit cost: the as-paid price (e.g.
  `CA$1.45/L` or `$3.15/gal`). When you paid in a different currency or
  unit than your LubeLogger instance, a second value shows the same price
  in the instance's basis (`≈ $4.06/gal`); the `≈` marks a currency
  conversion. A foreign-currency fillup logged offline shows the converted
  value once it syncs.
- **Fill-to-full** or **Missed fillup** when those flags were set.
- **note:** the free-text note, when you wrote one.
- **#tag chips** when the entry has tags. The Log Fuel form has no tags
  field — tags only reach a record via Apple Shortcuts or a direct
  `/api/fuelup` call; see [`shortcuts.md`](shortcuts.md).
- **error:** and **attempts:** lines on failed entries only, so you
  know why and how often it tried.

States you may see:

- **No fillups logged on this device yet** — your local store is
  empty. Log something and it'll appear here.
- **No fillups logged for this vehicle yet** — the local store has
  entries for other vehicles. Switch vehicles via the picker card.
- **Couldn't load local history** — IndexedDB is unavailable (private
  browsing, storage quota). The page renders a rose notice; the
  picker still works.

A footer disclaimer is always present:

> Only fillups logged through this PWA appear here.

This is by design — the page reads the local browser store, not
LubeLogger. Fillups you entered via the LubeLogger web UI, or on a
different device, won't show up. To see the full history per
vehicle, use LubeLogger directly.

There's no retry, dismiss, or edit affordance in this version —
failed entries surface their last error so you can decide what to
do next.
