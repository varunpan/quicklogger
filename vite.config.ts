import adapter from '@sveltejs/adapter-node';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { sveltekit } from '@sveltejs/kit/vite';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig, loadEnv } from 'vite';
import pkg from './package.json' with { type: 'json' };

// Shared with vitest.config.ts so tests compile components exactly like the app.
export const kitOptions: Parameters<typeof sveltekit>[0] = {
  preprocess: vitePreprocess(),
  compilerOptions: {
    // Force runes mode for the project, except for libraries. Can be removed in svelte 6.
    runes: ({ filename }) => (filename.split(/[/\\]/).includes('node_modules') ? undefined : true)
  },
  adapter: adapter({ out: 'build' }),
  // Absolute /_app/… asset URLs. The SW serves the same /offline shell for
  // every offline navigation, so a future nested route must not resolve
  // relative asset links against its own depth. Root-served app — safe globally.
  paths: { relative: false }
};

export default defineConfig(({ command, mode }) => {
  // `vite dev` and `vite preview` need .env in process.env so server-side
  // modules (env.ts, lubelogger.ts) can read it. Production runs via
  // `node build` with env from docker-compose, so this branch is skipped
  // there. Vitest sets command !== 'serve' so tests are unaffected.
  if (command === 'serve') {
    const env = loadEnv(mode, process.cwd(), '');
    for (const [k, v] of Object.entries(env)) {
      if (process.env[k] === undefined) process.env[k] = v;
    }
  }
  return {
    plugins: [tailwindcss(), sveltekit(kitOptions)],
    define: { __APP_VERSION__: JSON.stringify(pkg.version) }
  };
});
