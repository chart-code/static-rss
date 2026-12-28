# Update scripts

`update.sh` loops forever — `download.js` → `parse.js` → `archive.js` → `favicons.js`, then sleeps an
hour. On roadtolarissa.com it is the systemd unit `rtl-static-rss`, run as its own user, with the
feed sheet's url and the other settings in `/etc/rtl/static-rss.env` (root only): edit that, then
`sudo systemctl restart rtl-static-rss`. It logs to the journal (`journalctl -u rtl-static-rss`),
and a step that fails also gets a line in `bin/update.log`. Run by hand as demo, `update.sh`
restarts the unit rather than starting a second loop. See ~/ops/README.md.

https://roadtolarissa.com/static-rss/

Elsewhere, the same loop with the sheet as the feed list (`KEY` is a Google API key):

```
STATIC_RSS_CSV_URL="https://www.googleapis.com/drive/v3/files/14nBbfTEPPzncQhRXuNkSUjBWwPc3OCH3bibuB9UbwfM/export?mimeType=text/csv&key=$KEY" \
STATIC_RSS_CSV_PATH="skip" \
STATIC_RSS_XML_PATH="skip" \
./update.sh
```

## Data

- `cache/xml/<feed>.xml` — the last download of each feed; etags in `cache/headers.json`
- `cache/pages.json` — sheet rows that aren't feeds. A sitemap (`<urlset>`) row gets a post per url
  not seen before (the first fetch only records what's there); a plain html page gets a "changed"
  post when its visible text hash changes, one a day at most. download.js writes those posts to
  `cache/xml` as rss, so parse.js reads them like any feed
- `cache/fulltext/<url>.json` — article text fetched for summary-only feeds, cached forever
- `cache/days/<YYYY-MM-DD>/<site>_.._<url>.json` — one json per post, the archive of record (~72k
  files, 830 MB). The day is in the path, so a run picks the last 31 days with a readdir and a
  string compare — a readdir of the whole archive is 0.25s, reading all of it is 18s, so nothing
  reads all of it
- `cache/feed-authors.json` — how often each byline appears per feed, for the guest-author line
- `public/generated/items-all/<year>.json` — parse.js's handoff to archive.js and favicons.js
- `public/generated/items-{today,recent}.json`, `feeds/<site>.json`, `favicons.json` — the reader

## archive.js

```
node archive.js          # incremental: the 31 day window, plus sites that got a post this run
node archive.js --full   # also rewrite every feeds/<site>.json from the archive
```

`feeds/<site>.json` (the `?feed=` view) holds a site's 100 most recent posts, and the hourly run
only rewrites the sites that moved. Run `--full` after changing a filter in parse.js or archive.js
so those views drop (or pick up) older posts too; items-today/items-recent are rebuilt from the
window on every run either way.

`public/generated/dates/*.json` (the `?date=` view) is no longer written. archive.js only ever
generated 2022, from a one-off; the files that exist are left in place.

# TODO

Switch to `config.json`
