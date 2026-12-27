# Deployment

## Image build

Multi-stage `Dockerfile` produces a slim runtime image based on
`node:24.24.0-alpine` — an exact Node version, pinned on purpose (see
§ _Vulnerability scanning_):

1. `deps` — installs production + dev deps from lockfile with
   `npm ci --ignore-scripts` (see § _Supply-chain hardening_)
2. `build` — runs `npm run build`, then `npm prune --omit=dev`
3. `runtime` — runs `apk upgrade --no-cache` to patch OS packages
   (libssl3/libcrypto3, etc.) and removes the base image's bundled
   npm/npx (unused at runtime), then copies the `build/` output,
   prod-only `node_modules`, and `package.json`. Runs as the
   unprivileged `node` user. Creates `/data` so the FX cache volume
   mount has a writable target.

Size: ~150–200 MB. Healthcheck hits `/healthz` every 30 s — with
Docker's default of 3 retries, the container is marked `unhealthy`
after three consecutive failures (~90 s+).

The image sets `BODY_SIZE_LIMIT=Infinity` to disable adapter-node's
transport-layer body cap. `0` is **not** "unlimited" there — it's a
literal 0-byte limit that rejects every request with a body — so
`Infinity` is the only way to turn the cap off. Per-route limits still
apply: the OCR upload (the only route that buffers a large body)
enforces its own `OCR_MAX_IMAGE_MB` cap (default 5 MiB) and returns a
clean 413.

**Local dev build:**

```sh
docker build -t quicklogger:dev .
docker run --rm -p 3000:3000 \
  -e LUBELOGGER_URL=http://host.docker.internal:8080 \
  -e LUBELOGGER_API_KEY=$KEY \
  quicklogger:dev
```

## Dev prod-mirror compose (`compose.dev.yml`)

`compose.dev.yml` builds and runs the **real production image** locally so you
test the exact artifact that ships — not a `node build` host preview. It differs
from `compose.example.yml` (the self-host path) in a few key ways:

|         | `compose.example.yml`                               | `compose.dev.yml`                             |
| ------- | --------------------------------------------------- | --------------------------------------------- |
| Image   | `image: ghcr.io/varunpan/quicklogger:latest` (pull) | `build: .` (build from source)                |
| For     | self-hosters running a release                      | contributors / dev UAT                        |
| Traefik | none                                                | env-driven labels + network, inert by default |

### Layer 1 — localhost (default)

```sh
cp .env.example .env       # set LUBELOGGER_URL + LUBELOGGER_API_KEY
docker compose -f compose.dev.yml up --build
```

Serves `http://localhost:3000`. Because `localhost` is a secure context, the
service worker registers, so PWA/offline is testable in a desktop browser with
no extra infra. The container listens on `:3000` internally (prod-identical) and
publishes to host `${HOST_PORT:-3000}`.

> **`ORIGIN` precedence.** Compose auto-merges the project `.env`, so an `ORIGIN`
> set there (e.g. for phone testing, below) **shadows** the `http://localhost:3000`
> default. For desktop localhost testing, leave `ORIGIN` unset in `.env` (or set
> it to `http://localhost:3000`) — otherwise a browser hitting `localhost:3000`
> gets a 403 on submit from the CSRF origin check.

### Layer 2 — on-device phone testing over HTTPS

A phone on a LAN IP is **not** a secure context, so the service worker won't
register there without HTTPS. To test on a real phone, front the container with
your reverse proxy. The Traefik labels and proxy-network attachment are
parameterized by env vars (inert by default), so you opt in entirely through
your (gitignored) `.env` — nothing reverse-proxy-specific is committed:

```sh
# in .env — use a DEV-ONLY hostname, distinct from your production deployment
ORIGIN=https://quickloggerdev.example.com
TRAEFIK_ENABLE=true
TRAEFIK_HOST=quickloggerdev.example.com
TRAEFIK_ENTRYPOINT=websecure
TRAEFIK_CERTRESOLVER=your-resolver
TRAEFIK_NETWORK=your-proxy-network
TRAEFIK_NETWORK_EXTERNAL=true
```

```sh
docker compose -f compose.dev.yml up --build
```

> **The phone must trust the cert.** If your reverse proxy serves an internal
> hostname with a private CA, the phone won't register the service worker until
> that CA's root cert is installed and trusted on the device. A publicly-trusted
> cert (e.g. a real Let's Encrypt domain) needs no phone-side step.

### Env knobs

| Var                        | Default                    | Effect                                           |
| -------------------------- | -------------------------- | ------------------------------------------------ |
| `HOST_PORT`                | `3000`                     | Host port published → container `:3000`          |
| `ORIGIN`                   | `http://localhost:3000`    | CSRF origin; must match the URL the browser hits |
| `TRAEFIK_ENABLE`           | `false`                    | `true` to expose via Traefik (layer 2)           |
| `TRAEFIK_HOST`             | `quickloggerdev.localhost` | Router host rule                                 |
| `TRAEFIK_ENTRYPOINT`       | `websecure`                | Traefik HTTPS entrypoint                         |
| `TRAEFIK_CERTRESOLVER`     | _(empty)_                  | Traefik cert resolver name                       |
| `TRAEFIK_NETWORK`          | `quicklogger_dev_net`      | Proxy network name                               |
| `TRAEFIK_NETWORK_EXTERNAL` | `false`                    | `true` to join an existing external network      |

App env: the core vars (`LUBELOGGER_*`, `FX_PROVIDERS`, `LOG_LEVEL`,
`OCR_PROVIDER_CHAIN`, and the `OLLAMA_VISION_*` / `OLLAMA_CLOUD_*` /
`OPENROUTER_*` / `OPENAI_COMPATIBLE_*` slots) read from `.env` like the other
compose files; see `.env.example`. Two deliberate
deviations: `OLLAMA_VISION_URL` is hardcoded to
`http://host.docker.internal:11434` (a host-path `localhost` value would
resolve to the container itself — see the in-file comment), and the on-disk
paths (`FX_CACHE_PATH`, `LOG_FILE_PATH`, `OCR_BUDGET_PATH`, `OCR_AUDIT_PATH`,
`OCR_AUDIT_KEY_PATH`) are pinned under `/data`. Vars the file doesn't forward
(the `OCR_*` budget / rate-limit / range / image-size knobs, `LOG_PRETTY`,
`LOG_FILE_MAX_*`) fall back to their app defaults. Logs land
in `./data/logs/quicklogger.log` via the `./data:/data` bind mount, so the
host-side log read works the same as the `node build` UAT path.

## CI workflow

`.github/workflows/ci.yml` runs on pushes to `main` and on pull requests —
not on every push. A push to a `feature/*`, `fix/*`, or `release/*` branch
with no open PR triggers no CI run at all. Concurrent runs on the same ref
cancel the superseded one (`concurrency` with `cancel-in-progress`):

1. Audit dependencies (`npm audit --audit-level=high` — runs first, over the full dependency tree; fails on high/critical)
2. Lint (`npm run lint` — ESLint flat config)
3. Format check (`npm run format:check` — Prettier, config in `.prettierrc`)
4. Type-check (`npm run check` — svelte-check)
5. Unit + integration tests (`npm test` — Vitest)
6. Build (`npm run build`)
7. E2E (`npm run test:e2e` — Playwright on mobile-Safari profile) — gated; runs only when `tests/e2e/*.spec.ts` files exist

Node 24 with npm cache. ~3-minute pipeline. There's no mechanical trigger
linking the two workflows — `build.yml` fires on a tag push regardless of
CI — and because `ci.yml` doesn't run on release-branch pushes by itself,
"CI green before release" isn't something that's already true by the time
you're ready to tag. It's `release-ship`'s job to make it true: opening the
PR from the release branch into `main` is what actually triggers `ci.yml`
(the `pull_request` event), and `release-ship` also runs its own full local
sweep before pushing the tag.

## Release workflow (multi-arch GHCR)

`.github/workflows/build.yml` runs on:

- semver tag pushes (`v0.1.0`) — produces `:0.1.0`, `:0.1`, `:latest`,
  `:sha-<short>`
- manual `workflow_dispatch` trigger

(Bare commits to `main` do **not** build — only a tag push does. The
canonical path is `release-ship`'s tag push.)

Builds via `docker/build-push-action` with
`platforms: linux/amd64,linux/arm64`. QEMU handles cross-arch
emulation. Cache uses GitHub Actions native cache (`type=gha`). The
image is scanned for vulnerabilities **before** the push — see
§ _Vulnerability scanning_ below.

Image is pushed to `ghcr.io/varunpan/quicklogger`. The package is
public — no auth needed to pull.

To cut a release:

1. Bump version in `package.json` (optional)
2. `git tag v0.1.0 && git push origin v0.1.0`
3. Watch the build job in Actions — once green, the new tag is
   available on GHCR.
4. On your host: `docker compose pull && docker compose up -d`
   in your stack directory.

## Vulnerability scanning

The published image is scanned for known CVEs (OS packages + bundled npm
deps) with [Trivy](https://trivy.dev) before it ever reaches GHCR, and
dependencies are kept current with Dependabot. Motivation and history:
issue #31.

**Severity policy.** The build fails only on **CRITICAL/HIGH CVEs that
have a fix available** (`--ignore-unfixed`). Unfixed findings (no
upstream patch yet) are reported but don't block — blocking on them
would wedge releases on something a rebuild can't clear. Medium/low are
reported, never gated.

**Where scanning happens:**

| Stage                                    | Mechanism                                                                                                                  | Blocking?                                                                                |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Release build (`build.yml`, on tag push) | `aquasecurity/trivy-action` scans the amd64 image _before_ the multi-arch push; SARIF goes to **Security → Code scanning** | **Yes** — fixable CRITICAL/HIGH fail the build, so a vulnerable image is never published |
| `release-cut` (start of a cycle)         | `scripts/scan.sh ghcr.io/varunpan/quicklogger:latest` previews what the currently-deployed image carries                   | No — informational, so fixes can be planned for the cycle                                |
| `release-ship` (final sweep)             | `scripts/scan.sh` builds and scans the about-to-ship image                                                                 | **Yes** — stops the ship if fixable CRITICAL/HIGH remain, before the tag triggers CI     |
| Anytime, locally                         | `bash scripts/scan.sh` (build + scan) or `scripts/scan.sh <image-ref>`                                                     | Exits non-zero on fixable CRITICAL/HIGH                                                  |

`scripts/scan.sh` and the CI gate apply the same policy and run Trivy via
the `aquasec/trivy` container, so no local Trivy install is needed — just
Docker. Keep the Trivy version in `scripts/scan.sh` in lockstep with the
`trivy-action` version in `build.yml`.

**Why most findings are OS-level.** The Node Alpine base image trails
Alpine's package index, so OpenSSL (`libssl3`/`libcrypto3`) and
friends can ship with already-fixed CVEs. The runtime stage runs
`apk upgrade --no-cache` at build time to pull these up to the latest
Alpine patch. **Base-image policy: an exact Node version, LTS majors only.**
Every `FROM` line pins the full version (`node:24.24.0-alpine`), so
Dependabot's `docker` ecosystem opens a PR for each 24.x patch or minor
release. Odd-numbered Node majors are never LTS — node 25 reached EOL on
2026-06-01, months before Dependabot proposed it — so `.github/dependabot.yml`
ignores `version-update:semver-major` for `node`; the LTS major bump (node 26,
LTS from 2026-10-28) is taken deliberately in a release cycle of its own.

**Why the exact pin matters.** Through v0.3.4 the Dockerfile used the floating
`node:24-alpine` tag. Dependabot can only propose a newer tag than the one
written down, and against a bare major the only newer tags are majors — which
are ignored — so it never opened a Node patch PR (its only `docker` PRs were
the majors #39 and #73). Trivy doesn't fill the gap: it doesn't flag the Node
runtime itself, only OS packages and npm packages. Node patches reached the
image only when a rebuild happened to pull a fresher tag, so v0.3.4 shipped
Node 24.21.0 and missed the 2026-10-21 Node security release (a Brotli decoder
RCE and TLS hostname-check bypasses, fixed in 24.22.1). With the exact pin, a
Node security release shows up as a Dependabot PR, and
`tests/integration/build-supply-chain.test.ts` fails CI if any stage drifts
back to a floating tag or the stages disagree on the version.

The runtime stage also removes the base image's bundled **npm/npx** —
the production container only runs `node build` and never invokes npm, so
dropping it clears CVEs carried in npm's _own_ bundled dependencies (a
`picomatch` ReDoS surfaced this way in #31's scan) and trims attack
surface. The app itself bundles nearly all its npm deps into the build
artifact and ships a **single** runtime `dependency` — `rotating-file-stream`
(log rotation) — so the remaining npm attack surface inside the image is
minimal.

**Source-tree dependencies (`npm audit`).** Image scanning only sees what
ships _in the image_ — it's blind to `devDependencies` that get compiled
into the `build/` bundle (Svelte's SSR runtime, `@sveltejs/kit`,
`devalue`). To cover that layer, `ci.yml` runs `npm audit` over the
**full** dependency tree on every PR and fails on **high/critical**
advisories. It deliberately does _not_ use `--omit=dev` — that would
re-open the blind spot, since those compiled-in packages are
devDependencies. A high-severity `devalue` DoS was originally fixed by pinning it to the
patched `5.8.1` via an npm `override` in `package.json` (it's a transitive
SvelteKit dep). That pin was **dropped in v0.3.4** — `@sveltejs/kit` and
`svelte` now both request `^5.8.1` themselves, so the override no longer
changed resolution and would have become a `^6` ceiling the day upstream
moved. Removing it left `package-lock.json` byte-identical, and a clean
install resolves `devalue` no lower than before; that pair of checks is the
acceptance gate if the pin is ever reconsidered. A later **moderate** `devalue` DoS
(`<5.9.1`, malformed input) was cleared in v0.3.4's second pass by a plain
lockfile refresh to `5.9.4` — both parents' `^5.8.1` range already allowed it,
so no pin came back. Moderate findings sit below the CI gate, so they surface
through Dependabot alerts and the manual dependency sweeps, not a red build. The four moderate `svelte` SSR-XSS advisories are
cleared by upgrading to `5.56.3` (#37); see that fix's note in the CHANGELOG for
why the bump needed a CropOverlay rework first. The **`cookie`** advisory (low)
was cleared for a while by an npm `override` pinning `cookie` to `^0.7.0` under
`@sveltejs/kit`; that override was dropped in v0.4.0 because kit 3 depends on
`cookie ^2.0.1` itself. The `brace-expansion`
DoS advisory, previously deferred here while it sat below the high gate, was
escalated to **high** and fixed upstream in `5.0.8`; it was cleared for v0.3.2
alongside a `postcss` path-traversal high and a moderate `@sveltejs/kit`
prototype-pollution pair. All three landed inside the existing caret ranges, so
the fix was a `package-lock.json`-only bump with no `package.json` change. A
**second** `brace-expansion` DoS
([GHSA-rgw5-rvv9-x895](https://github.com/advisories/GHSA-rgw5-rvv9-x895)) later
bypassed that mitigation via unbounded intermediate arrays and was cleared for
v0.3.3 by `5.0.9`. The same release cleared five **`undici`** advisories — worst
a cross-user information disclosure and parse-time crash via degenerate private
cache directives
([GHSA-4cwx-7wf7-3272](https://github.com/advisories/GHSA-4cwx-7wf7-3272)).
`undici` reaches the tree only through `jsdom`, and is held on the patched line
by an npm `override` under `jsdom` — first `^7.28.0`, raised to `^7.29.0` in
v0.3.3 so a future resolution couldn't settle back onto a vulnerable 7.28.x,
and raised again to `^8.9.0`, then `^8.10.2`, then `^8.11.2` in v0.3.4
(tracking `jsdom` 30.0 → 30.1.1 → 30.1.2), and to **`^8.12.1`** in v0.3.5
(tracking `jsdom` 30.1.3). The first v0.3.4 raise matters most: `jsdom` 30
asks for `undici@^8.9.0` on its own, so the old `^7.29.0` pin had silently
flipped from a _floor_ into a _ceiling_ — it would have held `undici` a whole
major below what jsdom wanted. **Re-check this override's direction after every
`jsdom` major**: compare `require('jsdom/package.json').dependencies.undici`
against the pin, and raise the pin to match jsdom's own floor whenever jsdom
moves above it. Both are dev-tooling paths; neither ships in the runtime image.
Re-checked for v0.4.1's `jsdom` 31.3: it asks for `undici@^8.14.1` itself,
which the `^8.12.1` override still allows (8.14.1 installs), so the pin is
still a floor, though no longer at jsdom's own floor.
v0.3.5 cleared two more **high** advisories in build tooling: `source-map-js`
below 1.2.2
([GHSA-68fv-2mgg-jv7q](https://github.com/advisories/GHSA-68fv-2mgg-jv7q), an
event-loop DoS, reached through Tailwind, PostCSS, `css-tree` and the coverage
reporter) and `vite` 8.3.0–8.3.2, whose bundled `launch-editor` carried three
advisories. Both fixes (`1.2.2`, `8.3.5`) sat inside the existing caret ranges,
so an in-range lockfile refresh cleared them with no override.
v0.4.0's in-range sweep cleared a critical `cross-spawn` advisory (Windows-only
command injection), the `minimatch` DoS advisories under ESLint and
typescript-eslint, and an `@sveltejs/adapter-node` proxying crash (`5.5.8`).

The last kit 2.x advisories (a high DoS in remote-function `form` parsing,
[GHSA-3r8g-jcqq-3p5j](https://github.com/advisories/GHSA-3r8g-jcqq-3p5j), plus
a low and a few companions) had no 2.x backport, so v0.4.0 moved to SvelteKit
3.5.3 and `adapter-node` 6.0.7. The full-tree `npm audit` is clean now and the
CI audit gate passes. Dependabot will open PRs as further upstream fixes
land.

**Dependabot** (`.github/dependabot.yml`) opens weekly PRs for three
ecosystems: `npm` (deps), `docker` (base image), and `github-actions`
(workflow action pins). `github-actions` PRs **auto-merge** once `lint-and-test`
passes (`.github/workflows/dependabot-auto-merge.yml`) — those updates never
ship in the runtime image, so they're CI-gated only and don't need a release.
`npm` and `docker` PRs are merged **manually**: npm `devDependencies` mix pure
tooling with compiled-in `svelte` / `@sveltejs/kit` / `@tailwindcss` that ship
in the bundle, and `docker` is the runtime base image — both warrant a human and
ride a tagged release. GitHub's Dependabot _security_ updates and secret
scanning + push protection are enabled at the repo level (Settings → Code
security and analysis).

## Supply-chain hardening

`npm audit` and Trivy only know about _disclosed_ vulnerabilities. These
settings defend against the other failure mode — a hijacked maintainer account
publishing a malicious version of a real package:

| Setting                               | Where                            | What it does                                                                                                                                                                                                                        |
| ------------------------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ignore-scripts=true`                 | `.npmrc`                         | npm never runs a dependency's `preinstall`/`install`/`postinstall` hook — the usual way a malicious package executes on install. `npm test` and `npm run <x>` still run; only their `pre`/`post` hooks are skipped (none are used). |
| `npm ci --ignore-scripts`             | `Dockerfile`                     | The same for the image build. The `deps` stage copies only `package.json` and `package-lock.json`, not `.npmrc`, so the flag has to be explicit.                                                                                    |
| `min-release-age=7`                   | `.npmrc`                         | npm only resolves versions published at least 7 days ago, so a bad release has time to be caught and pulled first. Versions already recorded in `package-lock.json` still install, so `npm ci` is unaffected.                       |
| `cooldown: default-days: 7`           | `.github/dependabot.yml` (`npm`) | Dependabot version-update PRs wait out the same 7 days. Security updates aren't subject to the cooldown.                                                                                                                            |
| `allow-git=none`, `allow-remote=none` | `.npmrc`                         | Registry packages only — no git or tarball-URL dependencies anywhere in the tree.                                                                                                                                                   |

`ignore-scripts` costs nothing today: the tree's only package with an install
script is `fsevents` (macOS-only, never installed on Linux). MSW dropped its
postinstall in v3. `min-release-age`, `allow-git` and `allow-remote` need
npm 11 — Node 24's bundled npm, which CI uses; npm 10 silently ignores them.
The image's `deps` stage never sees `.npmrc` (the later `build` stage copies
the whole tree but only prunes), but `npm ci` installs exactly what
`package-lock.json` records, which CI has already installed under these
settings. `tests/integration/build-supply-chain.test.ts` fails if
`ignore-scripts`, `min-release-age` or the git/URL bans go missing, or if the
Dockerfile's `npm ci` drops `--ignore-scripts`.

**Taking an urgent fix inside the window.** A version younger than 7 days is
invisible to `npm install`, `npm update` and `npm audit fix`. The refusal reads
like a typo — `ETARGET … No matching version found for <pkg>@<version> with a
date before <date>` — and `npm audit fix` instead warns that the fix was blocked
and exits non-zero. Exempt just that package with
`npm install <pkg>@<version> --min-release-age-exclude=<pkg>` (or a temporary
`min-release-age-exclude[]=<pkg>` line in `.npmrc`; npm ≥ 11.17), or lift the
window for one command with `--min-release-age=0`. Prefer the exemption:
`--min-release-age=0` also lifts the window for every transitive dependency
resolved in that run. A Dependabot security PR skips the cooldown but may still
fail to refresh the lockfile for the same reason — take it by hand the same way.

**Audit on adoption (2026-10-21).** Every package version in every
`package-lock.json` in the repo's history, and in open PRs, was checked against
OSV's malicious-package records: none matched. `npm audit` reported 0
vulnerabilities and `npm audit signatures` verified the registry signatures of
all 337 installed packages.

## GitHub repository setup

The repository is `varunpan/quicklogger`, public, MIT-licensed.

**Branch protection on `main`:**

- PR required (no direct pushes)
- Linear history (squash or rebase only, no merge commits)
- `lint-and-test` CI status check must pass
- CODEOWNERS auto-requests `@varunpan` as reviewer on every PR
- `required_approving_review_count: 0` for solo work (self-approval is
  not possible on GitHub; flip to 1 after onboarding a collaborator)
- Admins can override in emergencies (`enforce_admins: false`)
- Force-pushes and deletions disabled

**CODEOWNERS** lives at `.github/CODEOWNERS`. As collaborators join,
add path-specific entries above the catch-all `*  @varunpan` line.

## Self-hosting (fork-friendly)

To run quicklogger against your own LubeLogger:

1. `cp compose.example.yml docker-compose.yml`
2. Edit `LUBELOGGER_URL` to point at your LubeLogger container/host.
3. Create an Editor-scope API key in LubeLogger (Settings → API Keys).
4. Put it in `.env` as `LUBELOGGER_API_KEY=...` (the compose file
   reads `${LUBELOGGER_API_KEY}` from the environment / `.env`).
5. Pick a pin strategy — see "Image pin strategies" below.
6. `docker compose up -d` — quicklogger now serves on port 3000.
   Put your reverse proxy in front of it for HTTPS.

If you run LubeLogger on the same Docker network, prefer container
DNS (e.g. `http://lubelogger:8080`) so traffic stays internal.

Mount `./data:/data` to persist the FX rate cache across container
restarts.

## Image pin strategies

The build workflow tags every release multiple ways on GHCR. Pick
the one that matches your tolerance for surprise:

| Tag              | Behaviour                                                                                                                                                                                                                   | When to use                                                                  |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `:0.3.2` (exact) | Frozen until you edit compose.                                                                                                                                                                                              | Production where you want bit-for-bit reproducibility.                       |
| `:0.3` (minor)   | Auto-picks up patches in 0.3.x on `pull`. Won't jump to 0.4.x.                                                                                                                                                              | Most fork users — patches land automatically, breaking changes are gated.    |
| `:latest`        | Points at the most recent build — re-stamped unconditionally on every workflow run (tag push or manual `workflow_dispatch`), never on bare merges to main (see "Release workflow": only a tag push or a manual run builds). | Owners who always want the newest release and accept auto-updates on `pull`. |

`docker compose pull && docker compose up -d` is the release ritual
either way — updates are opt-in, so you pull when you're ready.

## Same-stack deployment (recommended)

If you already run LubeLogger via `docker compose`, prefer adding
quicklogger as a service inside the **same** stack rather than a new
top-level one. Reaching LubeLogger over the shared Docker network
skips a public network round-trip and means LubeLogger doesn't need
to be browser-accessible just for the backend's API calls.

```yaml
# Inside your existing LubeLogger compose stack
quicklogger:
  image: ghcr.io/varunpan/quicklogger:0.3.2
  container_name: quicklogger
  restart: unless-stopped
  environment:
    - LUBELOGGER_URL=http://<lubelog-service-name>:8080 # the LubeLogger service's name on this network
    - LUBELOGGER_API_KEY=${LUBELOGGER_API_KEY} # in the stack's .env
    - LUBELOGGER_VOLUME_UNIT=gallons_us # or liters — match your LubeLogger instance
    - LUBELOGGER_DISTANCE_UNIT=miles # or km — match your LubeLogger instance
    - ORIGIN=https://quicklog.example.com # the URL you'll serve from
    - PORT=3000
  volumes:
    - /srv/quicklogger/data:/data # bind-mount for the FX cache
  read_only: true
  tmpfs:
    - /tmp:rw,size=16m,mode=1777
  cap_drop: [ALL]
  security_opt: ['no-new-privileges:true']
  pids_limit: 100
  mem_limit: 256m
  labels:
    # If you front quicklogger with Traefik, see "Reverse proxy" in the README
    # for the label snippet. Adapt to Caddy/nginx/Cloudflare Tunnel as needed.
  networks:
    - <same-network-as-lubelog>
```

`docker compose up -d quicklogger` brings up just the new service —
existing services stay untouched.

## Hardening the runtime

The `node:24-alpine` base image defaults to root. The Dockerfile's
`USER node` directive — placed after the `apk upgrade` step, which needs
root — is what drops the container to the unprivileged `node` user
(UID 1000) before `CMD` runs. The compose-side directives below take that
further by removing privileges the runtime never needs.

| Directive                                | What it does                                                                 | Why it's safe for quicklogger                                                                                                    |
| ---------------------------------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `read_only: true`                        | Mounts the root filesystem read-only.                                        | The app only writes to `/data` (FX cache). Nothing else needs to change at runtime.                                              |
| `tmpfs: [/tmp:rw,size=16m,mode=1777]`    | Backs `/tmp` with 16 MB of in-memory storage.                                | Node's `os.tmpdir()` and any transient socket files have a writable home, but contents are wiped on restart and bounded in size. |
| `cap_drop: [ALL]`                        | Drops every Linux capability the kernel would normally grant.                | An HTTP server needs zero capabilities — no raw sockets, no chown, no mount, no ptrace.                                          |
| `security_opt: [no-new-privileges:true]` | Forbids any process from gaining new privileges (e.g., via setuid binaries). | Defense-in-depth in case a future dependency ships a setuid file.                                                                |
| `pids_limit: 100`                        | Caps the number of processes/threads the container can spawn.                | Node + V8's worker pool sits around 10–20. 100 is plenty of headroom and bounds fork-bomb risk.                                  |
| `mem_limit: 256m`                        | Hard memory ceiling; container is OOM-killed before exhausting the host.     | Idle is ~50 MB; FX-chain heavy moments rarely top 100 MB. 256 MB is comfortable.                                                 |

**Verify the directives took effect after `docker compose up -d`:**

```sh
docker inspect quicklogger -f '
ReadOnly={{.HostConfig.ReadonlyRootfs}}
CapDrop={{.HostConfig.CapDrop}}
NoNewPriv={{.HostConfig.SecurityOpt}}
PidsLimit={{.HostConfig.PidsLimit}}
Memory={{.HostConfig.Memory}}
'
```

Expected: `ReadOnly=true`, `CapDrop=[ALL]`, `NoNewPriv=[no-new-privileges:true]`, `PidsLimit=100`, `Memory=268435456` (256 MB in bytes).

**Trade-offs:**

- `docker exec quicklogger sh` still works (the `node:24-alpine` runtime ships `sh`), but anything you try to write outside `/data` or `/tmp` will fail with EROFS — that's the protection working.
- If a future feature genuinely needs to write somewhere else, add a targeted `tmpfs:` or `volumes:` entry rather than removing `read_only`.

**What this does _not_ protect against:**

- Compromise of the LubeLogger upstream (we have full write access via the API key).
- Compromise of the host itself (the container only constrains what it can do; it can't outweigh full host root).
- Logic bugs in quicklogger that submit unwanted data to LubeLogger.

For those threats, the right mitigations live elsewhere: Traefik
middleware (CrowdSec, rate limiting), LubeLogger's own audit log,
and code review.
