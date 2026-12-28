# static-rss

- https://roadtolarissa.com/static-rss/

## Dev

- Replace `feeds.xml` or `feeds.csv` with your own [OPML file](https://blog.feedly.com/opml/).
- You can also set `STATIC_RSS_CSV_URL=$yoursheeturl` to your [own sheet](https://docs.google.com/spreadsheets/d/14nBbfTEPPzncQhRXuNkSUjBWwPc3OCH3bibuB9UbwfM/edit#gid=0) containing `title`, `feed` and `ignore` headers. 

Then run: 

```bash
yarn
yarn favicons # the whole pipeline once: download.js, parse.js, archive.js (public/generated/), favicons.js
npx hot-server # start a local server to render feeds
```

## How it works

`bin/update.sh` loops forever: `download.js` (fetch feeds, conditional GET w/ etags) → `parse.js` (parse xml, drop paywalled posts, fetch full text for summary-only feeds via `fulltext.js`) → `archive.js` (bake out `public/generated/*.json`) → `favicons.js`.

Every post is kept as its own file under `bin/cache/days/<day>/`; `archive.js` reads the last 31 days
out of it for `items-today.json`/`items-recent.json` (a post a feed re-dated sits in two day
directories; only the copy first seen goes in) and the sites that got a post for the `?feed=`
views, so an hourly run costs a readdir and a couple of thousand small reads rather than the whole
830 MB archive. `bin/README.md` has the layout and the `--full` rebuild.

The live feed list is the google sheet (`STATIC_RSS_CSV_URL`); `feeds.csv` is a checked-in copy.

## Offline

`public/sw.js` caches the page, `script.js`/`style.css`/`d3_.js` and the `generated/*.json` it has
fetched, so the list (and any long post opened once) still renders with no signal. Cache-first for
the app shell and for `generated/longposts/` — a long post's file never changes, so one opened
before opens again with no network wait; network-first for the hourly feed JSON. The google fonts
stylesheets (style.css's `@import` and the blog template's) are render blocking, so `sw.js` saves
them and their font files as they come in and answers from the save. One budget covers a load: the
worker races the network for 300ms from the navigation for the page and its scripts (the whole
body, so a trickle loses), and the page reads its saved list 400ms after the navigation, so on a
device that has opened the app before the saved list is up in ~400ms whether the network is slow,
hung, trickling, down, erroring or a captive portal (whose 200 login pages are never saved as the
app or the list). Caches are named
after the app folder (`/slinks/static-rss/`), so the sketches on the origin don't collide with it.

On a flaky connection (a train) the saved list is drawn first and the page keeps asking for the
real one until the server answers: on a backoff (1s, 2s, 4s … every 30s) while the tab is
visible, at once on `online` and on becoming visible, never while hidden, one request at a time.
Every fetch that holds a flag has a deadline: 15s for the answer to start and, in the page, 30s
with nothing arriving for the body (a body still coming in is let finish: the month list takes
~70s at 400 kbps), 12s in `sw.js` for the feed JSON, after which the worker hands over the saved
copy. A fresh list is merged into the one on screen, not reloaded: new posts go in by date, open
posts and read marks stay, and the row at the top of the screen stays put. A reload, a tab Android
threw away or back without the bfcache comes back to the row that was at the top of the screen,
at the same height (`rss-left-at` in `sessionStorage`, put back once that row is drawn: the
browser's own restore runs before the list is there and lands short). The month list
(`items-recent.json`, 3 MB) is drawn from the saved copy at once, and only asked for when that copy
is more than a day old or missing: `items-today.json` reaches back two days, so a saved month under
a day old only lacks posts dated before that which went in since. It is asked for again with a
fresh list when the server's copy never landed (offline at load) or the one on screen is more than
a day old (a tab left open).

Under the list is one muted line: how many posts are on screen, whether they are the server's list
or the saved copy, how old the list is and how many of its long posts read with no signal ("312
posts · fresh · list 41m ago · 18/22 saved"), then which copy of the app is running ("app v3").
It says "cached · … · offline" while the saved copy is showing and the last ask failed (`sw.js`
hands a saved copy over with `x-sw-cache` so the page can tell), and "no answer" when a tapped
check fails.

Tapping the line asks for the list again, past the hourly rhythm and past `navigator.onLine`; new
posts are merged in. Tapping the version asks the service worker which shell
cache it is serving (`postMessage('version', [port])`) and, tapped, throws that copy away — this
page's worker unregistered, this app's `shell-` caches deleted, the data cache with the saved long
posts kept — and loads the app from the server. "reload" next to it does the same. Both ask the
server first (`sw.js`, 5s), and with no signal, a hung connection or a portal's login page they
keep the saved copy and say "no signal": thrown away, it left nothing to load until signal was
back. It only ever touches this app's own worker and
caches, since every sketch on roadtolarissa.com shares the origin. Bump `SHELL_CACHE` in
`sw.js` to move the version. goal, the diary editor and the reader have the same line.

Deliberately not installable: no manifest, no icons, no install prompt.

## Read marks across devices

A post opened is marked read in `localStorage` (keyed on its href), and the page paints from
that. When Adam is signed in, the marks also sync between his devices. Nobody is ever asked to
sign in, on purpose: there's no button, link or prompt. Sync only turns on when the rtl-auth cookie is
already there. It's set on `Domain=.roadtolarissa.com`, so signing in to the reader or goal
covers this page.

- `GET /static-rss-state/read` returns `{read: {href: iso}}`; `POST` merges `{read: {...}}`. Union, earliest date
  wins, marks older than 120 days are dropped. `server/readstate.js` on 127.0.0.1:3008, file
  `~/static-rss-state/read.json` (600, atomic writes), only `<owner email>`. The allowlist is not
  in git: `EMAILS=a,b` in the environment, else `{"emails": ["<owner email>"]}` in
  `~/static-rss-state/config.json` (600), read at startup. With neither, it logs
  `NO EMAILS ALLOWED` and every request is a 401. `yarn test` runs it against
  `owner@example.test` in a temp dir.
- nginx: `deploy/nginx-readstate.conf` is pasted into the default (apex) server in
  `/etc/nginx/sites-available/default`, next to the rtl-auth include. With no session it answers
  `401 {"error":"signed out"}`, not the sign-in redirect.
- Client (`read marks across devices` in `script.js`): after the list is drawn, one GET with a 10s
  deadline merges the server's marks in and re-marks rows, and pushes marks only this device
  has. Coming back to the tab pulls again (at most once a minute), so a tab left open on the
  laptop shows what was read on the phone. New opens queue in `localStorage` (`rss-sync-queue`) and go up in small batches, on
  `online` and on the next load if there was no signal. A 401 on a device that has never synced
  (a visitor) sets `rss-sync-off` in `sessionStorage`, forgets the queue, and the tab stops
  asking. One that has synced (`rss-sync-seen` in `localStorage`) is Adam's with a lapsed sign-in:
  it keeps the queue and the reading log, opens only queue, the footer says "signed out, 6 to
  sync", and the next pull that gets through (coming back to the tab, a tap on the line, the next
  load) sends them. When sync is on, the footer says "synced", or "3 to sync" while some are
  waiting. When it's off, the footer says nothing about it. `sw.js` never touches
  `/static-rss-state/`.
- Runs as the systemd unit `rtl-readstate` (its own user, Node 24, log `bin/readstate.log`; see
  ~/ops/README.md). Restart with `ssh demo@roadtolarissa.com 'sudo systemctl restart rtl-readstate'`;
  `bin/readstate-forever.sh` run as demo does the same.

## Reading log

Signed in, each post open is also logged, for a chart later. Same on/off as the read marks:
signed out, nothing is measured, kept or sent (a lapsed sign-in keeps logging, and the events go
up once signed in again). An event ends on collapse, on opening another post
and on the tab going hidden (`visibilitychange`/`pagehide`); a post still open when the tab comes
back starts a new event. Scroll is a passive listener, measured at most every 250ms.

- One JSON line per event in `~/static-rss-state/log.jsonl` (600):
  `{"id":"mwx3ewv2-eiv63lep","at":"2026-11-26T05:09:23.294Z","href":"https://…","feed":"simonwillison","title":"…","maxScroll":0.66,"seconds":42,"device":"phone"}`.
  `maxScroll` is how far down the post body the bottom of the screen got (0-1), `seconds` the time
  open with the tab visible, `device` `phone`, `eink` (Android Chrome < 125, the Boox) or `desktop`,
  `title` at most 120 characters.
- `POST /static-rss-state/log` `{log: [event]}` appends the valid ones it hasn't seen (the page
  makes the id, so a resend after a lost answer adds nothing) and answers `{ok, n}` with the
  number added. `GET` returns `{log: [event]}`, oldest first. Same gate, allowlist and
  same-origin JSON check as `/read`.
- Client: events wait in `localStorage` (`rss-log-queue`, newest 5000) and go up 50 at a time with
  `keepalive`, after the read marks and through the same queue, deadline and 401 switch. The
  footer's "n to sync" counts them too.

## Tests

`yarn test` runs the five suites one after another: `test/absolutize.test.js` and
`test/embeds.test.js` (the rewrites parse.js makes to a post's html), `test/pages.test.js` (sites
with no feed, in download.js), `test/network.test.js` (the page and its worker in headless Chrome
against a network that is slow, hung, down, trickling, erroring or a captive portal; about 7
minutes) and `test/readstate.test.js` (the read marks server). network.test.js takes:

- `ONLY=substr`: only the rows whose name contains it
- `RSS_DATA=dir`: a copy of `public/generated/` (items-today.json, items-recent.json,
  favicons.json) to run against instead of the synthetic list
- `PLAYWRIGHT=path`: where playwright lives, if it isn't installed here

## Prior work

- http://kouio.com/
- https://github.com/osmoscraft/osmosfeed


