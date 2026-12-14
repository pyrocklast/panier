# Panier

Private lists, shared between phones: end-to-end encrypted, with no accounts. It runs on Cloudflare's free plan or on a Raspberry Pi at home.

<p align="center"><img src="docs/screens.png" width="560" alt="Panier on two phones. Left, in light mode, the lists page: six lists as sheets of paper, each tinted its own colour, Groceries shared with Alex. Right, in dark mode, the end of the Groceries list: its sections named in their colours, and five ticked items below a dashed line, each box filled with its section’s colour, and beside each who ticked it and when, such as “Alex, at 11:25”."></p>

## What it is

- **Shared.** Each list with whoever you choose, each on their own phone. Changes show on the other phones within a second.
- **Several lists.** The weekly shop, the hardware store, the market: each its own sheet on the lists page, each shared with its own people.
- **Private.** Lists are encrypted on the phones. The server stores them but can't read them.
- **No accounts.** Another phone joins a list by scanning a QR code from one that has it.
- **Offline.** It works without signal and catches up when the connection returns.
- **An app from the browser.** It installs from Firefox, Chrome or Safari, with no app store.
- **Made for everyday lists.** Coloured sections, quantities such as *500 g flour*, suggestions from what you ticked before, who ticked what and when, drag to reorder, and undo for everything on a list.
- **Markdown in and out.** A list exports as a Markdown checklist, and any Markdown checklist, a few pasted lines, or checklists from Google Keep come in.
- **In English and French**, light and dark.

## What it isn't, yet

- **No recovery.** Without accounts there is no password reset. A list's link is its key: lose every phone and every copy of the link, and the list is gone.
- **No backups** on the server yet. *Export all lists*, in Settings, saves a Markdown copy that imports back.
- **Not a hosted service.** You run your own server (see [Getting started](#getting-started)).

## Privacy in short

The server sees encrypted changes, when they're made, roughly how big they are, and the internet address they come from. It never sees item names, sections, or anything you type. It does deliver the app itself, so whoever controls the server could change the app: on Cloudflare, that means Cloudflare, and anyone who gets into your Cloudflare or GitHub account. [SECURITY.md](SECURITY.md) explains what Panier protects and what it doesn't, and how to report a problem.

## Getting started

First a server, then the phones.

| | Cloudflare | Raspberry Pi |
| --- | --- | --- |
| You need | a GitHub account and a free Cloudflare account | a Pi 3 or newer, a domain name, and a home connection with its own IPv4 address and a router you can open ports on |
| Cost | free | the Pi and the domain |
| Upkeep | none | a small computer at home, always on |
| Address | `panier.<subdomain>.workers.dev`, or your own domain | your own domain |
| Updates | automatic: every change to `main`, once the tests pass | run the install script again; it fetches the latest release, published with every change to `main` once the tests pass |
| Who could change the app | Cloudflare, and anyone in your Cloudflare or GitHub account | anyone with access to your Pi, or to this project's releases |
| Time to set up | about 20 minutes | about an hour |
| Guide | [docs/cloudflare.md](docs/cloudflare.md) | [docs/raspberry-pi.md](docs/raspberry-pi.md) |

Then, on the phones:

1. On the first phone, open the setup link from the guide. It creates the first list, which opens with its name to type.
2. On another phone, scan the QR code that *Add someone*, in the list's settings, shows.
3. Install the app on each phone: in Firefox, **⋮ → Install**; in Chrome, **⋮ → Install app**; on an iPhone, Safari's **Share → Add to Home Screen**.
4. Save the list's link in a password manager.

## Using it

- **Add:** tap *Add item* at the end of a section and type. Enter adds the item and keeps the field open for the next.
- **Tick:** tap the square. Ticked items move to the ticked group after a moment, which says who ticked each and when, and stay there for a week, or as the list's settings say.
- **Edit:** tap the words. Clear them to delete the item.
- **Move:** hold an item, or a section's name, for half a second, then drag.
- **Sections:** a new list is a plain sheet. In its settings, *Sections* lists them and adds them when they help, the first one a heading for the items already there; each opens a sheet to rename it, change its colour or delete it.
- **Getting around:** the arrow at the top left goes back up, as does the back gesture; *Settings*, at the top right, holds the settings of what's on screen.
- **The list's settings:** its name and paper's colour, how long ticked items stay in view, who's on it, and exporting or deleting it.
- **Lists:** the lists page shows every list: tap one to open it, *New list* to start one, hold one to move it. A list is deleted in its settings, from your phone or for everyone, once asked.
- **Import:** *Bring in from a file*, in Settings, brings in a Markdown or text list, or the checklists in a Google Keep export, chosen first; several lines pasted into *Add item* become several items.
- **Undo and redo:** the buttons at the bottom right.
- **Settings**, on the lists page: your name, light or dark, a compact layout, exporting and bringing in lists, and setting up another phone.

[docs/using.md](docs/using.md) has everything else: quantities, suggestions, keyboard shortcuts, what each gesture does exactly.

## Good to know

- **Browsers:** Firefox 121, Chrome 123, Safari 17.5 or later.
- **Sideways, or on a tablet or computer,** what's ticked lies beside the list rather than under it, and the lists page has more sheets to a row.
- **Where the lists live:** in the browser's storage on each phone, and encrypted on the server. If a phone's browser data is cleared, each list's link brings it back. Panier asks the browser to keep the lists even when space runs low; Settings shows whether it agreed.
- **How long things stay:** ticked items show for a week, or as each list's settings say, then are only suggested. Deleted items are forgotten after about six months.
- **Size:** the server keeps up to 32 MB per list, about 88,000 changes: many years of weekly shopping for a household. A full list says *List full* and keeps new changes on the phone.
- **Updates** download in the background when the app opens. It then reloads into the new version, waiting until you're not typing, editing or dragging.
- **Vibration** when ticking works in Chrome and Samsung Internet on Android. Firefox and Safari don't let web pages vibrate.
- **On Android**, Chrome colours the navigation bar from a single colour in the app's manifest, so it stays dark in light mode. Android's themed icons aren't used for web apps yet, though Panier has one ready.

## How it works

- **The app** is plain HTML, CSS and JavaScript, with no framework and no build step. A service worker keeps it working offline. The font is Atkinson Hyperlegible Next, which keeps letters such as I, l and 1 apart.
- **One key per list.** The phone that starts a list makes a random 256-bit key. Each phone derives from it the list's id, an access token and an AES-GCM encryption key. The list's link carries the key after `#`, a part of the address browsers never send to servers. A phone keeps an index of its lists' keys, and only the list on screen listens live.
- **Changes.** Each change is encrypted on the phone, padded to 256 bytes so its size doesn't give away a name's length, and sent to the server. The server keeps them in order and pushes new ones to the other phones over a WebSocket.
- **Merging.** Each field, such as an item's name, section, position or tick, keeps its latest write. Every phone can edit offline and they end up with the same list. Undo only reverses what nobody else has changed since.
- **People.** Each phone writes itself onto each list it has, with the name given in Settings, inside the encrypted list. Deleting a list from a phone writes that the phone left. Removing someone means a new key: the list is copied under it and the old one closed on the server.
- **Two servers**, with the same API and the same tests:
  - **Cloudflare Workers**: a Durable Object with its own SQLite database per list, asleep between changes.
  - **Go**: one program using only the standard library, with a file per list, and the app built in.

| Folder | What's in it |
| --- | --- |
| [`web/`](web/) | the app, in plain modules: `app.js` starts it and moves between the lists page (`lists.js`) and a list (`list.js`); `store.js` is storage, encryption and sync; `model.js` what a list is made of; `md.js` Markdown; `googlekeep.js` Google Keep exports; `i18n.js` the words; the rest, one part of the screen each |
| [`worker/`](worker/) | the Cloudflare server |
| `*.go` | the Go server |
| [`deploy/install.sh`](deploy/install.sh) | the Raspberry Pi installer |
| [`test/`](test/) | tests of the API, the app in a browser, and updating; and `efficiency.mjs`, which measures what the app costs |
| [`docs/`](docs/) | the setup guides, the full user guide, [how to keep Panier efficient](docs/efficiency.md), and [the roadmap](docs/roadmap.md) |
| [`.github/workflows/ci.yml`](.github/workflows/ci.yml) | tests, deploy and release builds |

## Development

With Go 1.27 or later (from Go 1.21, `go` fetches it for you):

```sh
go run . -data ./data              # serves http://127.0.0.1:8080
go run . -data ./data -setup-code  # prints the setup code
```

Then open `http://127.0.0.1:8080/#setup=<code>`. Phones need HTTPS or `localhost`; with USB debugging, `adb reverse tcp:8080 tcp:8080` lets an Android phone open `http://localhost:8080`. The Cloudflare server runs locally with `npx wrangler dev --var SETUP_CODE:<code>`.

Tests run against either server. The browser tests need Playwright (`npm install --no-save playwright`, then `npx playwright install chromium`).

```sh
go test ./...
BASE=http://127.0.0.1:8080 SETUP=<code> node --test test/api.test.mjs
BASE=http://127.0.0.1:8080 SETUP=<code> STORE=./data node --test test/browser.test.mjs
```

`BROWSER=firefox` runs the browser tests in Firefox, and `LAYOUT=compact` in the compact layout. [`test/update.test.mjs`](test/update.test.mjs) explains how to run the update test.

On every push to `main` or `next` and every pull request, GitHub runs the Go tests, the update test, and the API and browser tests on both servers in Chromium, and on the Go server in Firefox. When they pass on `main`, it deploys to Cloudflare and publishes a release, named after the day and the commit, with the Go server built for the Raspberry Pi (`arm64`, `armv7`, `armv6`) and `amd64`, and checksums; on `next`, it deploys to a test copy of its own, *Panier next*, which installs beside Panier with lists of its own, so changes are tried on real phones before they're merged.

## Next

Bigger features change how lists are stored and shared, so each starts with a short design note, agreed before building:

- encrypted backups kept on the server;
- recurring lists or sections, such as a weekly shop;
- sub-sections, such as fruit and vegetables, or cleaning;
- compacting the server's log of changes.

## Licence

[MIT](LICENSE). The font is under the SIL Open Font License ([`web/fonts/OFL.txt`](web/fonts/OFL.txt)).
