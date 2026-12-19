# Home-screen app (PWA)

Ported from `main` (PR #3) on 2026-12-19. The web client can be installed as an app from the
browser. No app store, Expo Go or Xcode needed.

## Install

1. Open the platform on the phone over HTTPS, for example the Cloudflare tunnel address
   (`trading.jacksonlems.com`).
2. **iPhone (Safari):** Share → "Add to Home Screen".
   **Android (Chrome):** menu (⋮) → "Install app" / "Add to Home screen".
   **Desktop Chrome/Edge:** the install icon in the address bar.
3. A **Baxter** icon appears. It opens full-screen with no browser bars.

If you added the old Baxter shortcut before 2026-12-19, delete it and add it again to get the
new icon.

## What it is

| File | Purpose |
|---|---|
| `client/public/manifest.webmanifest` | App name, colors (`#0d1420`), start URL, icons |
| `client/public/icon-192.png`, `icon-512.png`, `icon-512-maskable.png`, `apple-touch-icon.png` | App icons |
| `client/public/sw.js` | Service worker: network-first pages, cache-first `/assets/*` and images |
| `client/index.html` | Manifest link, iOS tags, `viewport-fit=cover` |
| `client/src/main.tsx` | Registers `sw.js`, production builds only |

## Rules

- The service worker **never** caches `/api/*` or `/ws/*`. Live bars, signals, orders and the
  AutoTrader always come from the network. Do not add caching for them.
- Service workers only run on `https://` or `localhost`. On a plain `http://192.168.x.x`
  address the app still works; it just has no offline shell.
- Bump `CACHE` in `sw.js` (`baxter-shell-v1` → `v2`) if the shell caching rules change, so
  old caches are deleted on the next visit.
- Dev mode (`npm run dev`) never registers the worker.
