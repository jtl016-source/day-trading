# Phone stats app

A read-only page for the iPhone Home Screen: signal results, the portfolio, the daily dip paper test and the
journal. It fetches only when **Update** is pressed, and keeps the last numbers (with their time) on the phone.

- `/phone/` is the app (`phone/index.html`, one plain file, no build). `/phone/api/summary` is its data
  (`server/phone-app.ts`, numbers in `shared/phone-stats.ts`). Tests: `npx tsx scripts/phone-app.test.ts`.
- Update works only while the PC is on, awake and running the program.
- Requests through the public domain get a 404. Use a private link.

## Connect the phone (Tailscale)

The app needs an `https` address, because an iPhone won't keep a plain `http` page for offline use.

1. Install Tailscale on the PC and the iPhone, and sign in to both with the same account.
2. In the Tailscale admin console, turn on MagicDNS and HTTPS certificates. This puts the PC's Tailscale name
   (not its data) in a public certificate log, so rename the machine first if the name is personal.
3. On the PC, share only the phone page, only with your own devices:
   `tailscale serve --bg --set-path /phone http://127.0.0.1:3000/phone`
   (Never `tailscale funnel`: that is the public internet.)
4. On the iPhone, with Tailscale on, open `https://<pc-name>.<tailnet>.ts.net/phone/` in Safari.
   Share > Add to Home Screen. Open it from there and press Update once.
