// the page caches itself and the feed JSON so the list still renders with no signal. Just a
// cache — deliberately not a PWA: no manifest, no icons, nothing installable.
//
// /slinks/static-rss/, the blog post that embeds it and every sketch under /slinks/ live on one
// origin and share its caches: every cache here carries this app's prefix, and activate only
// ever deletes caches carrying it. The trailing space keeps one app's path from matching another
// that starts with it (/ and the retired /nyc-feed/)
// The worker lives with the app (/slinks/<app>/) and can also control a blog post that embeds the
// app (scope /static-rss/, allowed by nginx's Service-Worker-Allowed header). App files resolve
// against the worker's own folder, the page itself against the scope, so the post keeps its
// absolute /slinks/ links.
var APP = new URL('./', self.location).href
var SCOPE = self.registration.scope
var appPath = new URL(APP).pathname
var scopePath = new URL(SCOPE).pathname

var PREFIX = 'static-rss ' + appPath + ' '
var SHELL_CACHE = PREFIX + 'shell-v24'
var DATA_CACHE = PREFIX + 'data'
var FONT_CACHE = PREFIX + 'fonts'

var SHELL = ['script.js', 'style.css', 'd3_.js'].map(d => new URL(d, APP).href)
SHELL.push(SCOPE)
SHELL = [...new Set(SHELL)]
// index.html, and the blog's own stylesheet when embedded in a post. Saved best-effort, so a
// change to the blog template can't break install
var EXTRA = [new URL('index.html', SCOPE).href]
if (scopePath != appPath) EXTRA.push(new URL('/style.css', SCOPE).href)
var shellPaths = new Set(SHELL.concat(EXTRA).map(d => new URL(d).pathname))

self.addEventListener('install', e => {
  // 'no-cache' asks the server whether the http cache's copy is current: the browser may be
  // holding an old script.js. 'reload' skipped the http cache outright, so a first visit, which has
  // just downloaded all of these, downloaded them again (~120 KB, seconds on a train) for what is
  // a 304, and so did every deploy for an unchanged d3_.js.
  // A captive portal answers every file with a 200 login page, which addAll saved as the app: the
  // old shell was deleted on activate, and with no signal the next load was blank. Each file has
  // to be the app's own (fits), or the install fails and the worker already running stays
  e.waitUntil(caches.open(SHELL_CACHE)
    .then(c => Promise.all(SHELL.map(d => fetch(new Request(d, {cache: 'no-cache'})).then(res => res.clone().text().then(text => {
      if (!res.ok || res.redirected || !fits(d, res, text)) throw new Error('not the app: ' + d)
      return [d, res]
    }))))
      .then(got => Promise.all(got.map(([d, res]) => c.put(d, res))))
      .then(() => Promise.all(EXTRA.map(d => c.add(new Request(d, {cache: 'no-cache'})).catch(() => {})))))
    .then(() => self.skipWaiting()))
})

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys
      .filter(k => k.startsWith(PREFIX) && k != SHELL_CACHE && k != DATA_CACHE && k != FONT_CACHE)
      .map(k => caches.delete(k))))
    .then(() => self.clients.claim()))
})

// the page's footer asks which copy is running (see drawFooter in script.js). The answer is
// this worker's own shell cache, so a browser sitting on an old one says so
self.addEventListener('message', e => {
  if (e.data == 'version' && e.ports && e.ports[0]) e.ports[0].postMessage(SHELL_CACHE.replace(PREFIX + 'shell-', 'app '))
})

self.addEventListener('fetch', e => {
  var url = new URL(e.request.url)
  if (e.request.method != 'GET') return
  // google fonts: style.css @imports one stylesheet and the blog template links another, both
  // render blocking, so on a hung connection the page stayed blank however much was saved
  if (/^fonts\.(googleapis|gstatic)\.com$/.test(url.hostname)) return e.respondWith(font(e.request))
  // cross-origin favicons and post images pass straight through: opaque responses are huge in quota
  if (url.origin != location.origin) return
  // read-mark sync (script.js): always the network, never a saved answer — a cached copy would
  // say signed in after signing out, or hand back marks from before
  if (url.pathname.startsWith('/static-rss-state/')) return
  // a long post's file never changes once written — its name is built from the post's href — so
  // serve the saved copy at once and refresh it in the background. The rest of generated/
  // (items-today, items-recent, favicons) is rewritten hourly and stays network-first
  if (url.pathname.includes('/generated/longposts/') && url.pathname.endsWith('.json')) return e.respondWith(cacheFirstData(e.request))
  if (url.pathname.includes('/generated/') && url.pathname.endsWith('.json')) return e.respondWith(networkFirst(e.request))
  if (shellPaths.has(url.pathname)) return e.respondWith(cacheFirst(e.request))
})

var isJSON = res => (res.headers.get('content-type') || '').includes('json')
var noSearch = req => { var u = new URL(req.url); u.search = ''; return u.href }

// A connection on a train can take the request and never answer. Without a deadline the worker
// waits with it for as long as the browser lets it — minutes — and the page asking gets neither
// the list nor the saved copy. Past DATA_MS with no answer the request is dropped and the saved
// copy goes out, marked, so the page knows to keep asking (see "keeping the list fresh" in
// script.js). Under the page's own 15s, so the saved copy is what the page sees. Long posts get
// longer: the page's deadline is the one that counts for them, and it shows its own message.
var DATA_MS = 12e3
var LONGPOST_MS = 20e3
function fetchBy(req, ms, opts){
  if (!self.AbortController) return fetch(req, opts)
  var ctrl = new AbortController()
  var timer = setTimeout(() => ctrl.abort(), ms)
  return fetch(req, Object.assign({}, opts, {signal: ctrl.signal})).then(res => { clearTimeout(timer); return res }, err => { clearTimeout(timer); throw err })
}

function networkFirst(req){
  // drop the ?random cache-buster so items-today.json always maps to one cache entry
  var key = noSearch(req)
  return caches.open(DATA_CACHE).then(c =>
    fetchBy(req, DATA_MS).then(res => {
      if (res.ok && !res.redirected && isJSON(res)){ c.put(key, res.clone()); return res }
      // a captive portal's login page is a 200 too: the saved copy answers it, like a dead line
      return c.match(key).then(hit => hit ? marked(hit) : res)
    }).catch(() => c.match(key).then(hit => hit ? marked(hit) : Response.error())))
}

// A saved copy standing in for a dead network is still a 200 to the page, so it would look
// freshly fetched. Hand it over with a header saying where it came from, which is what the
// footer's "offline" is read from (drawCount in script.js). Last-Modified is kept, so the
// line can still say how old the list is.
function marked(hit){
  return hit.blob().then(body => {
    var headers = new Headers(hit.headers)
    headers.set('x-sw-cache', '1')
    return new Response(body, {status: 200, statusText: hit.statusText, headers})
  })
}

// same cache as networkFirst, opposite order: a hit answers immediately and the refresh lands in
// the cache for next time
function cacheFirstData(req){
  var key = noSearch(req)
  return caches.open(DATA_CACHE).then(c => c.match(key).then(hit => {
    var net = fetchBy(req, LONGPOST_MS).then(res => {
      if (res.ok && !res.redirected && isJSON(res)) c.put(key, res.clone())
      return res
    }).catch(() => hit || Response.error())
    return hit || net
  }))
}

// The shell races the network against the cache: whatever the network returns inside the race
// wins, so a deploy shows up on the next load instead of the one after it; past that, or offline,
// the cached copy answers and the fresh one is stored for later.
//
// One budget for the whole load, not one per file: SHELL_TIMEOUT counts from the navigation, and
// script.js, style.css and d3_.js only get what the page left of it. The page reads its saved
// list LIST_MS (script.js CACHE_WINS_MS, 400ms) after the navigation started, so on a hung,
// trickling or slow connection the saved app and list are on screen by then. The race is for the
// whole body, not the headers: a connection that sends headers and then 20 KB/s used to win the
// race and leave the page waiting on the trickle.
var SHELL_TIMEOUT = 300
var navAt = -Infinity
// the background refresh of a shell file gets a deadline too, so a trickle can't hold it for good
var SHELL_FETCH_MS = 60e3

// A race lost to the clock means the network isn't answering, so for STALL_MS after one is lost
// the saved copy answers at once.
var STALL_MS = 10e3
var stalledAt = -Infinity

// On a connection the phone itself calls slow — or none at all — racing the network is a
// guaranteed wait for an answer that is not coming, so the saved copy goes out immediately and
// the request only refreshes the cache for next time.
function raceMs(){
  if (Date.now() - stalledAt < STALL_MS) return 0
  var nav = self.navigator
  if (nav && nav.onLine === false) return 0
  var c = nav && nav.connection
  if (c && (c.saveData || /^(slow-)?2g$/.test(c.effectiveType || ''))) return 0
  return SHELL_TIMEOUT
}

// What came back is really the app's file: a captive portal answers script.js with a 200 login
// page, and saving that would break the app for good. The page has to be the one that loads the app
function fits(key, res, text){
  var type = res.headers.get('content-type') || ''
  if (/\.js$/.test(key)) return /javascript/.test(type)
  if (/\.css$/.test(key)) return /css/.test(type)
  return /html/.test(type) && text.includes('script.js')
}

function cacheFirst(req){
  var key = noSearch(req)
  var nav = req.mode == 'navigate'
  if (nav) navAt = Date.now()
  var budget = nav ? SHELL_TIMEOUT : navAt + SHELL_TIMEOUT - Date.now()
  return caches.open(SHELL_CACHE).then(c => c.match(key).then(hit => {
    // {res, fit}: fit is false for an error page or something that isn't the app's file
    var net = fetchBy(key, SHELL_FETCH_MS, {cache: 'no-cache'}).then(res => {
      // a navigation can't be answered with a redirected response — pass the redirect through
      if (res.redirected && nav) return {res: Response.redirect(res.url, 302), fit: true}
      if (!res.ok || res.redirected) return {res, fit: false}
      // the saved file is still the server's (the same ETag: a 304 behind the scenes), so the saved
      // copy answers and isn't saved again. Answering with a copy rebuilt from the text, and
      // re-saving it, threw away the compiled code Chrome keeps with a cached script, so d3_.js
      // was compiled from scratch on every load
      var tag = res.headers.get('etag')
      if (hit && tag && tag == hit.headers.get('etag')) return {res: hit, fit: true}
      return res.text().then(text => {
        var copy = new Response(text, {status: res.status, statusText: res.statusText, headers: res.headers})
        var fit = fits(key, res, text)
        if (fit) c.put(key, copy.clone())
        return {res: copy, fit}
      })
    })
    // nothing saved: whatever the network says, a portal's login page included
    if (!hit) return net.then(d => d.res, () => Response.error())

    // the cached copy steps in if the network is slow or dead, or answers with an error page: a
    // 502 from nginx mid-deploy must not replace a working app with a blank one
    net.catch(() => {})
    var ms = Math.max(0, Math.min(raceMs(), budget))
    if (!ms) return hit
    var answered = false
    var good = net.then(d => { answered = true; return d.fit ? d.res : hit }, () => hit)
    return Promise.race([good, new Promise(resolve => setTimeout(() => {
      if (!answered) stalledAt = Date.now()
      resolve(hit)
    }, ms))])
  }))
}

// Google fonts, saved as they come in and served from the save from then on: the stylesheets
// are render blocking, the font files never change. With nothing saved the network gets what is
// left of the load's budget, and past that the page goes on with no web font this time (an empty
// stylesheet) while the request carries on filling the cache. Fetched as cors (both hosts send
// Access-Control-Allow-Origin), so the copies aren't opaque and cost what they weigh.
function font(req){
  var css = new URL(req.url).hostname == 'fonts.googleapis.com'
  return caches.open(FONT_CACHE).then(c => c.match(req.url).then(hit => {
    var net = fetchBy(req.url, SHELL_FETCH_MS, {mode: 'cors', credentials: 'omit'}).then(res => {
      var type = res.headers.get('content-type') || ''
      if (!res.ok || !(css ? /css/.test(type) : /font|octet/.test(type))) throw new Error('not a font')
      c.put(req.url, res.clone())
      return res
    })
    net.catch(() => {})
    if (hit) return hit
    var empty = () => css ? new Response('', {headers: {'content-type': 'text/css'}}) : Response.error()
    var ms = Math.max(0, Math.min(raceMs(), navAt + SHELL_TIMEOUT - Date.now()))
    if (!css) return net.catch(empty)
    return Promise.race([net.catch(empty), new Promise(resolve => setTimeout(() => resolve(empty()), ms))])
  }))
}
