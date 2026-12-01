import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import preact from '@preact/preset-vite'

// The dev server proxies to `uplink serve` as `uplink init` configures it,
// without TLS, or at UPLINK_DEV_SERVER (host:port). Its page signs in on
// uplink's login page, through the proxy, whose cookie the browser then
// sends back through it.
const devServer = process.env.UPLINK_DEV_SERVER ?? '127.0.0.1:8443'

export default defineConfig({
  plugins: [preact()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: `http://${devServer}`,
        changeOrigin: true,
      },
      // The host of these kept: uplink takes a login, and a WebSocket, only
      // from a page at the host it is asked at. `/login` is `/login.css`'s
      // prefix too.
      '/login': { target: `http://${devServer}` },
      '/ws': {
        target: `ws://${devServer}`,
        ws: true,
      },
    },
  },
  build: {
    outDir: '../crates/uplink-server/static',
    emptyOutDir: true,
    rollupOptions: {
      // The login page's stylesheet, under a name of its own: the page is
      // the server's, not built here.
      input: {
        index: fileURLToPath(new URL('./index.html', import.meta.url)),
        login: fileURLToPath(new URL('./src/login.css', import.meta.url)),
      },
      output: {
        assetFileNames: ({ names }) => (names.includes('login.css') ? 'login.css' : 'assets/[name]-[hash][extname]'),
      },
    },
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['src/test/setup.ts'],
    // Well past a query's wait (setup.ts), so that one that waits in vain
    // fails as itself, naming what it found not and showing the page.
    testTimeout: 15000,
    // Local times differ from UTC ones, as they do for most users: the
    // calendar shows all-day events by their UTC dates, timed ones at
    // local times.
    env: { TZ: 'America/New_York' },
  },
})
