# SvelteKit 3 migration

## Overview

quicklogger runs on SvelteKit 3.5.3 and adapter-node 6.0.7. The upgrade was done to clear a high-severity kit advisory (remote-functions form-parsing DoS) that failed CI's audit gate, and it changes no user-visible behaviour. See [`architecture.md`](../architecture.md) for the system picture and [`service-worker.md`](service-worker.md) for the worker itself.

## Files touched

- `vite.config.ts` — holds `kitOptions` (preprocess, `compilerOptions.runes`, adapter, `paths.relative: false`) and passes it to `sveltekit()`.
- `vitest.config.ts` — imports `kitOptions` so tests compile components the same way the app build does.
- `svelte.config.js` — gone. Kit 3 reads its options from the `sveltekit()` plugin call.
- `package.json` — `imports` map for `#lib`; kit `^3.5.3`, adapter-node `^6.0.7`; `check` also type-checks the worker.
- `tsconfig.json` — root project; excludes `src/service-worker`.
- `src/service-worker/tsconfig.json` — the worker's own TypeScript project (`$app/tsconfig/service-worker`).
- `src/service-worker/index.ts` — reads `self`, `version`, and the manifest lists from the new `$app/*` modules.
- `src/lib/client/sw-cache.ts` — `toRootPaths()`, the manifest-path-to-URL helper.

## Data model

```ts
// vite.config.ts
export const kitOptions: Parameters<typeof sveltekit>[0];

// src/lib/client/sw-cache.ts
export function toRootPaths(entries: ReadonlyArray<{ path: string }>): string[];
```

No other new data. `$app/manifest` entries are `{ path: string }` and the paths are base-relative (`offline`, `_app/immutable/…`).

## Lifecycle / control flow

1. `vite.config.ts` builds `kitOptions` once at import time. Vite calls its default export with the command; `loadEnv` only runs for `serve`, so importing the file from vitest has no side effects.
2. The worker module computes `SHELL = toRootPaths([...immutable, ...assets, ...prerendered])` and hands it to `precacheShell` on install.
3. `npm run check` runs `svelte-kit sync`, then `svelte-check` on the root project, then `tsc --noEmit -p src/service-worker`. The root project excludes the worker, so the last step is the only thing that type-checks it.

## Edge cases & invariants

| Scenario                                       | Behaviour                                | Why                                                                      |
| ---------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------ |
| Manifest path has no leading slash (`offline`) | Becomes `/offline`                       | Cache keys must match root-absolute request URLs                         |
| Path already starts with `/` or `//`           | Leading slashes stripped, one added back | `//x` would be a different-origin URL and would break the install        |
| Page and worker `version`                      | Both come from `$app/env`                | Reload-vs-ignore on the first load after deploy depends on them matching |
| `#lib/foo.ts` import                           | Extension required                       | Node subpath imports are not resolved by guessing extensions             |
| Vitest compiles a component                    | Same `compilerOptions.runes` as the app  | `kitOptions` is shared, so tests can't drift from the build              |

## Non-obvious decisions

- **`toRootPaths` instead of `resolve()` from `$app/paths`.** `resolve()` looked like the natural fit, but its type is built from route IDs, so passing an arbitrary asset path fails `tsc` (TS2345). A tiny string helper with a unit test is simpler. It assumes a root-served app, the same assumption `paths.relative: false` already makes.
- **`rewriteRelativeImportExtensions` removed from `tsconfig.json`.** The codemod flags it because it only rewrites relative imports, so every `#lib/….ts` import hit TS2877 (173 errors in a spike). Without it the build still works because Vite handles the extensions.
- **`#lib` subpath imports.** Kit 3 drops the `$lib` alias in favour of `package.json` `imports` (`#lib`, `#lib/*`). Imports must spell out the extension.
- **Kit options live in `vite.config.ts`.** With `svelte.config.js` gone, vitest would otherwise build components with default compiler options (no forced runes). Exporting `kitOptions` keeps one source of truth.

Kit 3 behaviours we rely on rather than configure:

- Clicking a link to the page you are already on refreshes that page's data. Log Fuel and Log Odometer must keep typed input through this; it is a UAT check.
- The client polls for a new `version` hourly (`updated`). We keep that default and set no `version.pollInterval`.
- adapter-node 6 builds its static-file list at build time.

## Future considerations

- `json()` from `@sveltejs/kit` is deprecated but left alone on purpose.
- Remote functions, `$app/env/*` env handling and instrumentation are new in kit 3 and deliberately unused.
