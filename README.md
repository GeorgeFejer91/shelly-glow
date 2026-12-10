# Glow

A private, local-only browser controller for the **Shelly Multicolor Bulb E27 Gen 3**. Pick a colour, tune the white, dim it, save a scene — and send every command straight to the bulb over your own Wi-Fi. No Shelly account, no cloud, no backend.

<a href="https://georgefejer91.github.io/shelly-glow/"><img src="docs/glow-desktop.png" alt="Glow showing a rose-pink bulb, colour wheel, brightness and scenes" width="100%"></a>

**[Open Glow →](https://georgefejer91.github.io/shelly-glow/)** · [Try the demo](https://georgefejer91.github.io/shelly-glow/?demo=1)

## What it does

- **Colour wheel** — drag or use the arrow keys, with an accurate hex readout.
- **White light** — 2700 K to 6500 K, from candlelight to cool daylight.
- **Brightness and power** — one tap on the bulb, plus soft/instant/slow fades.
- **Scenes** — eight built-in moods, and any state can be saved in your browser.
- **Live status** — the UI follows changes made in the Shelly app or at the switch.
- **Demo mode** — the whole interface works without a bulb.
- **Authentication** — optional digest auth for bulbs with a device password.
- **Offline shell** — installable as a small PWA; the controller itself never needs the internet.

<img src="docs/glow-mobile.png" alt="Glow on a phone" width="320" align="right">

## Use it

1. Open **[georgefejer91.github.io/shelly-glow](https://georgefejer91.github.io/shelly-glow/)** in a current version of **Chrome**.
2. Make sure the computer and the bulb are on the same Wi-Fi or LAN.
3. Enter the bulb's local IP address, for example `192.168.1.82`.
4. When Chrome asks about **local network access**, choose **Allow**.
5. Press **Connect**.

If you enabled a password on the bulb, put it under **Advanced** in the connect dialog. It is kept in `sessionStorage`, so it disappears when the browser session ends.

### Finding the bulb's IP address

- Shelly Smart Control app → your bulb → **Settings → Device information**.
- Or look in your router's client list for a device named `shelly…`.
- Give the bulb a DHCP reservation in your router so the address stays put.

### Demo mode

No bulb nearby? Open `?demo=1` or press **Try the demo** in the connect dialog. Demo mode simulates the bulb locally and never touches the network.

## How it works

Glow is a static GitHub Pages site. When you connect, it opens a WebSocket to the bulb:

```
ws://<bulb-ip>/rpc
```

It then speaks Shelly's Gen2/Gen3 JSON-RPC dialect against the `RGB CCT` component (`rgbcct:0`):

```json
{"id":1,"src":"glow_ab12cd3","method":"RGBCCT.Set","params":{"id":0,"on":true,"brightness":65,"mode":"rgb","rgb":[255,120,90],"transition_duration":0.4}}
```

`NotifyStatus` messages keep the UI in sync, with a periodic status refresh as a safety net.

There is also an HTTP fallback at `http://<bulb-ip>/rpc/RGBCCT.Set?...` for networks where the WebSocket channel is unavailable. Shelly devices do not always permit cross-origin HTTP, so the WebSocket is the primary path.

### Why this works from an HTTPS page

Chrome's [Local Network Access](https://developer.chrome.com/blog/local-network-access) permission lets an HTTPS page open a `ws://` connection to a device on the private network after you grant permission. The page itself is public; the light traffic is not. Nothing is proxied through GitHub.

> Glow targets Chrome. Firefox and Safari currently block mixed-content `ws://` connections from HTTPS pages.

## Development

The project has **no runtime dependencies**. Node is only used for the mock bulb and the tests.

```bash
npm run dev
# Mock Shelly bulb + the site: http://127.0.0.1:8123/
```

Open the URL, enter `127.0.0.1:8123` as the bulb address, and press Connect. The mock speaks the same JSON-RPC over WebSocket and HTTP as a real bulb. Or use **Try the demo**.

```bash
npm test              # unit tests for the colour/status/RPC helpers
npm run test:browser  # drives the real UI in headless Chrome against the mock
npm run test:deployed # smoke-tests the live GitHub Pages URL against a local mock
```

The browser tests use the system Chrome. Override it with `CHROME=/path/to/chrome npm run test:browser`, or point the deployed test at another origin with `DEPLOYED_URL=... npm run test:deployed`. Screenshots are written to `tests/screenshots/` (ignored by git).

### Layout

```
site/                 static app deployed to Pages
  assets/lib.js       pure colour, URL and status helpers
  assets/shelly.js    WebSocket/HTTP client, digest auth, reconnect, demo bulb
  assets/app.js       UI wiring
  assets/styles.css   the design
  sw.js               app-shell cache
scripts/mock-shelly.mjs   mock Gen3 bulb + static server
scripts/verify-browser.mjs CDP browser test
scripts/verify-deployed.mjs  live-site smoke test
tests/lib.test.mjs    unit tests
.github/workflows/pages.yml   test, upload site/, deploy to Pages
```

## Troubleshooting

| Symptom | What to try |
| --- | --- |
| “Could not reach the bulb” | Check the address, that the bulb is powered, and that both devices are on the same network. Guest Wi-Fi, VPNs and access-point isolation can block local traffic. |
| Chrome never asks, or the connection times out | Open the site settings (padlock icon → **Site settings**) and set **Local network** to **Allow**, then reload. |
| It worked yesterday | The bulb's IP may have changed. Give it a DHCP reservation. |
| “Authentication enabled” | Enter the bulb's device password under **Advanced**. |
| Connected, but this device cannot open the bulb UI | Some firmware blocks the HTTP UI while a local WebSocket is active; disconnect first. |
| HTTP fallback fails | That is expected on many bulbs. WebSocket is the supported path. |
| Page is blank after an update | A stale service worker can serve the old shell once; reload the page. |

## Privacy and security

- **No analytics, no accounts, no server.** The commands travel from this browser tab to the bulb.
- The bulb address and saved scenes live in `localStorage`; the device password lives only in `sessionStorage`.
- GitHub Pages serves the HTML, CSS and JavaScript. It never sees your light state or password.
- The optional digest password is sent only to the bulb, using the challenge the bulb provides.

## Limitations

- Requires recent Chrome with Local Network Access support.
- The computer and bulb must be able to reach each other on the LAN.
- Only the Shelly Multicolor Bulb E27 Gen 3 (`RGBCCT`) is targeted. Other Shelly lights use different components.
- This is an independent project, not affiliated with or endorsed by Shelly.

## License

[MIT](LICENSE)
