import { defineConfig } from 'vitest/config';
import { sveltekit } from '@sveltejs/kit/vite';
import { kitOptions } from './vite.config';
import { svelteTesting } from '@testing-library/svelte/vite';
import { defaultClientConditions } from 'vite';

export default defineConfig({
  // Component tests need Svelte's browser build, so the `browser` resolve
  // condition goes on the client environment only. svelteTesting()'s own
  // resolveBrowser puts it on the shared resolve config, which reaches the SSR
  // conditions that Vitest hands Node as --conditions; MSW 3's interceptors
  // export `browser: null` for their Node entry points, so msw/node then fails
  // to load in the `@vitest-environment node` tests.
  plugins: [sveltekit(kitOptions), svelteTesting({ resolveBrowser: false })],
  environments: {
    client: { resolve: { conditions: ['browser', ...defaultClientConditions] } }
  },
  // vite.config.ts injects __APP_VERSION__ as a compile-time constant. Vitest
  // uses this separate config, so without its own define any component that
  // references __APP_VERSION__ (e.g. +layout.svelte) throws a ReferenceError
  // the first time a test renders it.
  define: {
    __APP_VERSION__: JSON.stringify('test')
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./tests/setup.ts'],
    include: ['src/**/*.test.ts', 'tests/integration/**/*.test.ts'],
    globals: true
  }
});
