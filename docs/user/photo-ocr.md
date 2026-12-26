# Photo OCR — read your pump and odometer

quicklogger v0.2.0 can read your **gas-pump display** or your **car's
odometer** from a photo and auto-fill the form. The feature is opt-in
and disabled by default — the camera chips only appear when at least
one OCR provider is configured.

|                          | Pump mode                                                      | Odometer mode                                                                                                                                                                                                                  |
| ------------------------ | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **What it reads**        | Volume + Cost (+ price/unit) from the pump display             | Mileage from your odometer or a phone app showing it                                                                                                                                                                           |
| **Where the chip lives** | Top of the form, in the capture row under the vehicle picker   | Same — the capture row holds both photo pills. Also on Log Odometer (v0.4.0+), see [below](#on-log-odometer-v040)                                                                                                              |
| **What `[Use]` fills**   | Volume, Volume unit (Gal/L), Cost                              | Odometer                                                                                                                                                                                                                       |
| **Safety check**         | Cross-field consistency (cost ≈ volume × price/unit within 5%) | A reading **below** your last one is flagged before you use it — your last fillup on Log Fuel, your last reading on Log Odometer. On Log Fuel, a jump of more than 2,000 in your distance unit (mi or km) is checked at submit |

## Setup

You need at least one provider ("reader") configured. quicklogger tries
them in order; the first one that answers wins, and on failure
(timeout, HTTP error, rate limit, no credits, a reply that isn't JSON)
the next one is tried automatically.

| Slot identifier     | Speed          | Privacy                | Cost (per call)                                       | Setup difficulty         |
| ------------------- | -------------- | ---------------------- | ----------------------------------------------------- | ------------------------ |
| `ollama-local`      | ~15–30 s CPU   | fully local            | free                                                  | medium (run ollama)      |
| `openai-compatible` | ~1–2 s on Groq | request leaves the box | Groq: free tier, rate-limited; other endpoints vary   | easy (URL + key + model) |
| `openrouter`        | ~1–5 s         | request leaves the box | ~$0.00006                                             | easy (one API key)       |
| `ollama-cloud`      | ~1 s           | request leaves the box | paid usage credits (no free tier as of December 2026) | easy (one API key)       |

### Option A — local ollama (recommended for privacy)

```sh
# on the host running ollama:
ollama pull qwen2.5vl:7b
```

```yaml
# in your stack's environment:
OLLAMA_VISION_URL: http://ollama:11434
OLLAMA_VISION_MODEL: qwen2.5vl:7b
```

CPU-only inference takes ~15–30 s per photo. A small GPU brings it
under 5 s.

### Option B — Ollama Cloud (paid)

```sh
OLLAMA_CLOUD_API_KEY: sk-...   # from https://ollama.com
```

That's it — `OLLAMA_CLOUD_URL` and `OLLAMA_CLOUD_MODEL` default to
sensible values (`https://ollama.com`, `gemma4:31b`). See
[Ollama Cloud model selection](#ollama-cloud-model-selection) below
for tested alternatives.

Cloud inference takes ~1 s on the default model. As of December 2026
Ollama Cloud has no free tier: an account without usage credits gets
HTTP 402 ("add usage credits") and the chain falls through to the next
configured reader.

### Option C — OpenRouter (Gemini Flash Lite)

1. Sign up at [openrouter.ai/keys](https://openrouter.ai/keys) and
   generate an API key.
2. Add to your stack:
   ```yaml
   OPENROUTER_API_KEY: sk-or-...
   ```
3. Default model is `google/gemini-2.5-flash-lite` (~$0.00006/call).
   The default `OCR_DAILY_BUDGET_USD=1.00` gives you ~16,000 calls/day
   before the cap kicks in.

### Option D — Groq (v0.4.0+)

Groq speaks the OpenAI chat-completions protocol, so it uses the
`openai-compatible` slot. It needs quicklogger v0.4.0 or later: earlier
versions sent a reply format that Groq's strict mode rejects with
HTTP 400 on every photo.

1. **Get a key.** Create an account at
   [console.groq.com](https://console.groq.com) and make an API key
   under **API Keys**. Groq keys start with `gsk_`.
2. **Pick a vision model.** At the time of writing (December 2026) the
   vision model on Groq's free tier is `qwen/qwen3.8-27b`. Groq marks it
   **Preview**, so it can change or be retired; check
   [console.groq.com/docs/models](https://console.groq.com/docs/models)
   for what's current. The model must accept images and support
   structured (JSON schema) output.
3. **Add it to your stack:**
   ```yaml
   OPENAI_COMPATIBLE_URL: https://api.groq.com/openai/v1/chat/completions
   OPENAI_COMPATIBLE_API_KEY: gsk_...
   OPENAI_COMPATIBLE_MODEL: qwen/qwen3.8-27b
   # OPENAI_COMPATIBLE_TIMEOUT_MS: 30000   # optional; this is the default
   ```
   All three of URL, key and model must be set, or the slot stays off.
4. **Put it in your reader order** with `OCR_PROVIDER_CHAIN` — see
   [Choose the reader order](#choose-the-reader-order) below. If you
   don't, `openai-compatible` sits last in the default order.
5. **Check it.** Restart the container, snap a pump photo on Log Fuel,
   and look for `"msg":"ocr success"` with
   `"ocr_provider":"openai-compatible"` in the server log. If you see
   `"ocr provider fellback"` instead, its `reason` says why Groq was
   skipped (see [Troubleshooting](#troubleshooting)).

**Limits worth knowing.** Groq's free tier is rate-limited per model.
At the time of writing the limit for this model works out to roughly
two photo reads a minute; a read past it gets HTTP 429 and falls
through to your next reader, so keep one behind Groq. In testing it
read pump displays and odometers in 0.5–2 s, but on a couple of tightly
cropped pump shots it swapped dollars and gallons with numbers that
still looked consistent — check the suggestion before tapping
**Use**. The daily budget counts each call at the placeholder
`0.006¢` even though Groq's free tier costs nothing.

### Option E — any other OpenAI-compatible vision endpoint

The same slot works with OpenAI direct, Cerebras, a LiteLLM proxy and
similar: set `OPENAI_COMPATIBLE_URL` (the full `…/chat/completions`
URL), `OPENAI_COMPATIBLE_API_KEY` and `OPENAI_COMPATIBLE_MODEL`. The
endpoint has to accept image input and
`response_format: { type: "json_schema", strict: true }`.

Cost is reported to the daily budget as a placeholder `0.006¢` per
call (same as OpenRouter). If you route to an expensive endpoint
(e.g. OpenAI gpt-4o direct), tighten `OCR_DAILY_BUDGET_USD` to suit
— per-slot cost overrides are out of scope.

There's one `openai-compatible` slot, so you can't chain two
OpenAI-compatible services (say Groq and Cerebras) yet.

### Choose the reader order

`OCR_PROVIDER_CHAIN` is a comma-separated list of slot names. The first
one is tried first; the next one only if it fails. A reader counts as
failed when it times out, answers with an HTTP error (including a 429
rate limit or a 402 out-of-credits), or replies with something that
isn't JSON at all. Once a reader answers with JSON, the chain stops
there: if that answer has the wrong fields or fails the range and
cross-field checks you get a "Couldn't read" toast rather than a second
opinion, and a reading that passes is used as-is even if it turns out
wrong — that's what the suggestion card and **Use** are for.

```yaml
# Privacy first; a cloud reader only when local is down:
OCR_PROVIDER_CHAIN: ollama-local,openrouter

# Speed first; local as backup:
OCR_PROVIDER_CHAIN: openai-compatible,ollama-local

# Cloud only, no local model:
OCR_PROVIDER_CHAIN: openrouter,openai-compatible
```

Each reader's own timeout adds up: the app waits for the whole chain
(the sum of the configured readers' timeouts) before giving up, so a
slow local model last in the chain makes the worst case long.

If you DON'T set `OCR_PROVIDER_CHAIN`, the chain auto-derives from
your configured slots in the default order
`[ollama-local, openrouter, ollama-cloud, openai-compatible]`. This
preserves back-compat — adding a new key to an existing deploy tacks
that reader on at the END of the chain unless you override.

**Missing-slot warnings.** If `OCR_PROVIDER_CHAIN` lists a slot whose
env vars aren't set, the server logs a WARN naming the missing var and
drops that slot from the effective chain. This check runs at boot (so
you see it right away in the startup logs) and again on every
`/api/ocr` request and status probe — it isn't a one-time startup
notice. Booting continues normally either way — fix the env, restart
if you want the warning to clear immediately. (Default-chain slots
that aren't configured are silent-skipped.)

### Ollama Cloud model selection

Ollama Cloud serves many vision-capable models, but only a few are
actually useful for fuel-pump OCR. Speed and digit-precision matter
most. Numbers below are from real pump-display probes run in 2026 on
what was then a free-tier account (truth: cost=46.84,
volume=12.561 gal, ppu=3.729 computed). "Free-tier" in the notes means
that old tier; Ollama Cloud now needs paid credits.

| Model                       | Latency | OCR result | Notes                                                                                               |
| --------------------------- | ------- | ---------- | --------------------------------------------------------------------------------------------------- |
| `gemma4:31b` **(default)**  | ~1 s    | Perfect    | Reads all 3 decimals + computed price-per-unit. Best free-tier choice.                              |
| `qwen3-vl:235b-instruct`    | ~4 s    | Perfect    | Largest free-tier model. Slower; consumes free-tier weekly budget faster, but returns cleaner JSON. |
| `gemma3:27b`                | ~2 s    | Truncates  | Loses the 3rd decimal of volume (12.561 → 12.56). Don't use for pump OCR.                           |
| `gemma3:12b` / `gemma3:4b`  | 1–2 s   | Bad PPU    | Smaller, faster, but hallucinates price-per-unit when not shown on display. Avoid.                  |
| `ministral-3:3b/8b/14b`     | 2–4 s   | Mixed      | 14b reads correctly but appends prose after the JSON; smaller variants misread digits. Avoid.       |
| `devstral-small-2:24b`      | —       | Disabled   | Vision capability shown but cloud-side disables image input. HTTP 400.                              |
| `gemini-3-flash-preview`    | —       | Pro-only   | Requires a paid Ollama Cloud subscription (HTTP 403 on free tier).                                  |
| `qwen3.5:397b`, `kimi-k2.*` | —       | Pro-only   | Same — Pro subscription required.                                                                   |

**Avoid "thinking-mode" models for OCR.** `qwen3-vl:235b`
(non-instruct) burns 60+ s of internal reasoning before producing
JSON, defeating the cloud latency win. Use the `-instruct` variant.

**Override the default:** set `OLLAMA_CLOUD_MODEL=<model-name>` in
your `.env`. Default is `gemma4:31b`.

**Credits and quotas.** As of December 2026 Ollama Cloud needs paid
usage credits; without them calls return HTTP 402, and an exhausted
quota returns HTTP 429. Either way the chain falls through to the next
configured slot (e.g. OpenRouter or local ollama). No proactive
cooldown — the next OCR call retries cloud as if nothing happened.

Full env-var reference:
[`docs/user/configuration.md`](configuration.md#photo-ocr-v020).

## Using it

### Pump mode

1. Open the form (`/`).
2. Tap **Pump display photo** (the left pill in the capture row, just
   below the vehicle picker).
3. iPhone shows its chooser sheet. Pick **Take Photo or Video** to use
   the camera, or **Photo Library** to pick a photo you already took.
   On Android the standard picker covers both paths in one screen.
4. After you pick or shoot the photo, the **preview screen** takes
   over. You can:
   - **Rotate** the image (`[↺]` / `[↻]`) to fix orientation.
   - **Crop** the image — tap `[Crop]`, then frame the part you want:
     - **Drag** the corners or edges (or drag inside the box to move it).
     - **Zoom in** to nail a small target (the pump digits on a big photo):
       **pinch** with two fingers, or drag the **zoom slider** in the crop
       toolbar (on a computer, scroll-wheel or trackpad-pinch also zooms). The box stays put while the **photo moves behind it** — what the
       box frames is what gets read. Drag with two fingers to pan. A small
       `2.5×`-style badge shows the current zoom.
     - Tap `[Done]`. A small **Cropped** chip appears in the header. Tap `[Crop]`
       again to refine; tap `[Reset]` (which also returns zoom to fit) then
       `[Done]` to remove the crop.
   - **Retake** to pick another photo, or **Cancel** to bail out
     without sending.

   When the framing looks right, tap **Send for OCR**.

5. ~2–15 s later a blue chip appears in the feedback zone showing
   the detected values: _Detected: 11.2 gal · $42.18 · $3.78/gal_
6. Tap **Use** → Volume + Cost (+ unit) populate. **Discard**
   dismisses without changing anything.

### Odometer mode

1. Tap **Odometer photo** (the right pill in the capture row).
2. Pick or shoot one of:
   - your dashboard odometer, **or**
   - a screenshot of a phone app showing the mileage (Carfax,
     FuelEconomy.gov, your car's companion app — anything that displays
     the number).

   The model is told which unit your instance uses — miles or km — so
   it reads a km cluster correctly on a metric instance instead of
   assuming miles.

3. The **preview screen** opens. Rotate or retake if the image isn't
   right; tap **Send for OCR** when it is.
4. A blue chip appears in the feedback zone under the capture row:
   _Detected: 87,612 mi_. Tap **Use** to populate.
5. If the detected reading is **lower than your last fillup**, the chip
   turns amber and shows `[Use anyway]` and `[Dismiss]`. Both are valid:
   tap `Use anyway` if you know the reading is right (cluster swap,
   rollover); tap `Dismiss` to type a corrected value yourself. (A reading
   **more than 2,000 above** your last fillup, in your distance unit, isn't
   flagged here — it's checked when you submit, alongside the other smart
   checks.)

### Why crop?

Two reasons it's worth a tap:

1. **Faster, cheaper OCR.** Vision models charge by image tile.
   A tight crop around the pump display cuts the bill on cloud
   providers and runs faster on local ollama.
2. **Better OCR.** Glare, the neighbouring pump, dash lights — all
   are real OCR confusion fuel. Cropping focuses the model on the
   digits you care about.
3. **Zoom for precision.** On a high-resolution photo the digits can be tiny.
   Pinch (or drag the zoom slider) to magnify, pan to centre them, and box them tightly —
   far easier than nudging a finger-sized handle around a full-frame shot.

You don't _need_ to crop — the model handles a fair amount of
context. But a 2-second crop on a difficult photo turns 422
"Couldn't read clearly" into a clean confirm chip a lot of the time.

## What gets stored

- **Image bytes** — never persisted. The photo is resized in your
  browser (1024 px long edge, EXIF stripped) and forwarded to the
  provider, then discarded.
- **Audit log** at `/data/ocr-audit.jsonl` — one line per call,
  recording an HMAC-keyed IP hash, the SHA-256 of the resized image,
  the parsed numeric fields, latency, and which provider served the
  call. It also records the odometer / price hints derived from your
  last fillup (`lastOdometerMi` / `lastPricePerUnit`) when they were
  sent with the call. No raw IPs, no pixels.
- **Daily $ tally** at `/data/ocr-budget.json` — used by the runaway
  cap. UTC rollover.

## Attach the photo to your record (v0.2.6+)

When you've sent a pump or odometer photo for OCR, quicklogger offers to **attach that exact photo to
the LubeLogger record** it creates. A checkbox appears above **Log fillup** once you've sent at least
one photo this session — it's **on by default**, so your fillup gets its pump and/or odometer photo
attached automatically. Untick it to log without the photo. The label tells you which photos will be
attached (pump, odometer, or both).

A few things to know:

- It attaches the **resized photo that was read by OCR**, not the original full-size capture.
- **Online only.** If you're offline when you log, the fillup is saved locally to sync later but the
  photo is dropped — you'll see "Saved locally — photo not attached."
- **Your fillup always logs first.** If a photo can't be attached for any reason, the record is still
  created and you'll see "Logged — but the photo couldn't be attached." rather than losing the entry.
- The checkbox disappears after you log — whether the fillup saved immediately or was queued for
  offline sync — and on a fresh page, until you send another photo for OCR.

## Date prefill from photo (v0.2.0+)

When you pick an older pump photo from your library (the "I forgot to log
last week's fillup" case), quicklogger reads the photo's embedded date and
auto-fills the Date field for you.

You'll see one of two small chips just under the Date field:

- **blue `set from photo`** — the photo carried an embedded date and it
  wasn't today's date — the Date field updated to match. Tap the field to
  override if you want.
- **amber `no date in photo`** — the photo didn't carry a usable date
  (screenshots, edited exports, and some social-media downloads strip the
  EXIF block). The Date field stays on today. Type the correct date in.

**Fresh camera captures don't trigger a chip.** If you take a pump photo
right at the pump, the photo's date is today, the form's date is today, and
there's nothing useful to say. The chip only appears when the photo is
either older than today or has no date at all.

On Log Fuel the prefill only runs for the **pump photo** input, not the
odometer photo — odometer captures there are almost always taken at the pump
anyway. On Log Odometer the odometer photo is the only one, so it sets the
date (v0.4.0+).

If you don't like the prefilled date, just edit the Date field. The chip
disappears the moment you change the value.

## On Log Odometer (v0.4.0+)

Log Odometer has the same **Odometer photo** button, just under the vehicle
card. Like on Log Fuel, it's only there when OCR is set up for odometer photos.

1. Tap **Odometer photo**, snap the dash (or pick a photo), crop or rotate if
   you need to, and tap **Send for OCR**.
2. Check the blue _Detected: 45,412 mi_ card and tap **Use**. The reading goes
   into Odometer, and **Log odometer**, **Equip** and **Unequip** unlock.
   **Discard** leaves the field as it was.
3. If the reading is **lower than your last reading**, you get the amber card
   instead. **Use anyway** fills it in and counts as your "yes, I meant that",
   so there's no second **Submit anyway** box after it.

The photo goes onto the LubeLogger odometer record:

- Once you've sent a photo, an **Attach photo to this record** checkbox shows
  above **Log odometer**. It's on by default; untick it to log without the
  photo. The photo rides on whatever you tap next — **Log odometer**, **Equip**
  or **Unequip**.
- If the photo can't be attached, the reading still logs and the toast says
  "Logged — but the photo couldn't be attached."
- **Offline** (or when the reading queues behind earlier entries), the reading
  is saved without the photo: "Saved locally — photo not attached." or "Queued
  behind earlier entries — photo not attached."
- The button still shows offline, but a read needs a connection — without
  one you get an OCR error toast (usually "OCR failed (network)"), and you
  type the reading instead.
- The photo is dropped once the reading is logged or saved, and when you
  switch vehicles.

## Tips & gotchas

- **Pump display tilt.** The model handles ~30° tilt fine. If you get
  a 422 "Couldn't read clearly" toast, shoot the display square-on and
  retry.
- **Odometer brightness.** Dashboards in direct sun blow out — angle
  the phone to throw a shadow on the cluster.
- **Phone-app odometer screenshots work.** Cropping helps but isn't
  required. The model is prompted explicitly to handle both real
  odometers and app screenshots.
- **First fillup for a vehicle.** No `lastFuelup` to compare against,
  so the odometer chip always shows `[Use]` — no relative check yet.
- **Going offline mid-OCR.** The client's timeout tracks your server's
  setup: the configured provider-chain timeout plus 10 s of slack —
  about 70 s on a default single-provider setup, longer if you've set
  a long local-ollama timeout. (A flat 90 s applies only when the page
  loaded without the server's timing info.) When it expires, a toast
  surfaces — type the value manually. Image is **not** queued for
  replay (intentional — see internals doc).
- **The preview is local — works offline.** You can pick the photo,
  rotate it, and decide whether to send even when offline. Tapping
  `Send for OCR` is the only thing that needs network. If the network
  is down at that moment, the same timeout fires and you fall back to
  typing.
- **Cross-currency.** The pump cross-field check is currency-agnostic;
  it relies on the relationship `cost ≈ volume × price/unit`, which
  holds in any currency. Just make sure the currency selector matches
  the pump display.
- **Hitting the rate limit.** Default 20/hr is generous for real use;
  hitting it usually means OCR is misfiring on a non-pump scene. Toast
  tells you when to retry.

## Troubleshooting

| Toast                                                           | Cause                                                                    | What to do                                                                                |
| --------------------------------------------------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| _Couldn't read clearly — try again or type manually_            | 422 — values failed the range check or pump cross-field check (5% drift) | Re-shoot square-on, or type the values                                                    |
| _Couldn't read image — try a clearer photo_                     | 415 — file wasn't a recognized image type                                | Re-take the photo                                                                         |
| _OCR rejected photo: {message}_ (or plain _OCR rejected photo_) | 400 — the server rejected the request before running OCR                 | Type the values; re-shooting rarely helps for a 400                                       |
| _Couldn't read photo — try again_                               | The picked file itself couldn't be read (before it's even sent for OCR)  | Try picking or shooting the photo again                                                   |
| _OCR service unreachable — please type values_                  | 502/503 — providers down, ollama crashed, or no provider configured      | Type values; check provider health later                                                  |
| _OCR took too long — please type values_                        | Client timeout (provider-chain timeout + 10 s; flat 90 s fallback)       | Type values; ollama may be loading the model — first call after a cold start is slow      |
| _OCR rate limit reached, try again in Ns_                       | 429 — > 20 calls in the last hour                                        | Wait `N` seconds; if hitting this routinely, raise `OCR_RATE_LIMIT_PER_HOUR`              |
| _OCR budget for today reached_                                  | 402 — daily $ cap exhausted                                              | Wait until UTC rollover (00:00 UTC) or raise `OCR_DAILY_BUDGET_USD`                       |
| _Photo too large — try again_                                   | 413 — file exceeds `OCR_MAX_IMAGE_MB` (default 5 MiB)                    | Should be rare; the in-browser resize keeps photos well under this. Re-take and try again |

### Why did it use my second reader?

Every time a later reader answers because an earlier one failed, the
server logs a warning with the skipped reader's own error:

```json
{
  "from": "openai-compatible",
  "to": "openrouter",
  "reason": "openai-compatible 429: {\"error\":{\"message\":\"Rate limit reached …\"}}",
  "failures": [{ "slot": "openai-compatible", "code": "HTTP" }],
  "level": "warn",
  "msg": "ocr provider fellback"
}
```

| `reason` starts with…   | Means                                                                       | What to do                                                                                |
| ----------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `<slot> 401` / `403`    | Bad or revoked API key, or the model isn't on your plan                     | Check the key and model name                                                              |
| `<slot> 402`            | Out of credits (Ollama Cloud, OpenRouter)                                   | Add credits, or drop that reader from `OCR_PROVIDER_CHAIN`                                |
| `<slot> 429`            | Rate limit (Groq's free tier hits it at a couple of reads a minute)         | Nothing — the next reader covers it; slow down or upgrade                                 |
| `<slot> 400`            | The model refused the request — it may not take images or structured output | Pick a vision model that supports JSON-schema output                                      |
| `<slot> request failed` | Timeout, DNS or connection refused                                          | Check the URL and that the service is up; raise the slot's timeout for a slow local model |
