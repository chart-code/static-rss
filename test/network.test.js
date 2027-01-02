// node test/network.test.js — the page and its service worker against a network that is slow,
// hung, down or broken, in headless Chrome for Testing on the GPU. Every row is measured, not
// eyeballed.
//
//   RSS_DATA=dir   a copy of generated/ (items-today.json, items-recent.json, favicons.json) to
//                  test against; without it a synthetic list stands in
//   PLAYWRIGHT=... where playwright lives, if it isn't installed here
//   ONLY=substr    run only the rows whose name contains it
//
// The blog post at /static-rss/ (worker in /slinks/static-rss/, scoped to the post) is the live
// setup, so most rows run there.
var fs = require('fs')
var path = require('path')
var assert = require('assert')
var {start} = require('./server')

function loadPlaywright(){
  var tries = [process.env.PLAYWRIGHT, 'playwright', path.join(require('os').homedir(), '.npm/_npx/e41f203b7505f1fb/node_modules/playwright')]
  for (var p of tries.filter(d => d)) try { return require(p) } catch (e){}
  throw new Error('playwright not found: set PLAYWRIGHT=/path/to/node_modules/playwright')
}
var {chromium} = loadPlaywright()

var sleep = ms => new Promise(r => setTimeout(r, ms))

// the fresh list is the real one; the stale one is missing its newest 20 posts
function fixtures(){
  var dir = process.env.RSS_DATA
  var read = f => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))
  var today, recent, favicons
  if (dir){
    today = read('items-today.json')
    recent = read('items-recent.json')
    favicons = read('favicons.json')
    // the real month list repeats items-today's days, and a feed that reuses an href has it more
    // than once: one row per href and none of items-today's, as in the synthetic list, so the
    // fresh list's newest posts only ever come with the fresh list, and row counts add up
    var seen = new Set(today.map(d => d.href))
    recent = recent.filter(d => !seen.has(d.href) && seen.add(d.href))
  } else {
    var now = Date.now()
    today = Array.from({length: 120}, (_, i) => ({
      title: 'post ' + i, href: 'https://example.com/post-' + i, feedName: i % 7 ? 'feed ' + (i % 7) : ['openai', 'simonwillison', 'a feed prolific later', 'FlowingData'][Math.floor(i/7) % 4], prolific: i % 7 == 0 || undefined,
      isoDate: new Date(now - i*20*60e3).toISOString(),
      'content:encoded': i % 9 ? '<p>body of post ' + i + '</p>' : '',
      longPost: i % 9 ? undefined : 'example.com-post-' + i,
      summary: i % 9 ? undefined : 'a one line summary',
    }))
    recent = today.map(d => Object.assign({}, d, {href: d.href + '-old', longPost: d.longPost && d.longPost + '-old', isoDate: new Date(Date.parse(d.isoDate) - 3*864e5).toISOString()}))
    favicons = []
  }
  var sorted = today.slice().sort((a, b) => a.isoDate < b.isoDate ? 1 : -1)
  var newest = new Set(sorted.slice(0, 20).map(d => d.href))
  return {lists: {fresh: today, stale: today.filter(d => !newest.has(d.href))}, recent, favicons, marker: sorted[0].href}
}

async function main(){
  var fx = fixtures()
  var PORT = 30000 + Math.floor(Math.random()*20000)
  var S = await start({port: PORT, lists: fx.lists, recent: fx.recent, favicons: fx.favicons})
  var POST = S.url('/static-rss/')
  var STANDALONE = S.url('/slinks/static-rss/')
  var SHELL_NAME = fs.readFileSync(path.join(__dirname, '../public/sw.js'), 'utf8').match(/shell-v\d+/)[0]
  // headless: true on its own is chromium-headless-shell, a different renderer from the Chrome
  // the page runs in, and the paint rows time the renderer
  var browser = await chromium.launch({channel: 'chromium', args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist']})
  var results = []
  var failed = 0

  function row(name, numbers, checks){
    var bad = Object.keys(checks).filter(k => !checks[k])
    if (bad.length) failed++
    results.push({name, ok: !bad.length, bad, numbers})
    console.log((bad.length ? 'FAIL ' : 'ok   ') + name + '  ' + JSON.stringify(numbers) + (bad.length ? '  failed: ' + bad.join(', ') : ''))
  }

  async function context(){
    var ctx = await browser.newContext()
    // nothing leaves localhost
    await ctx.route(/^https?:\/\/(?!localhost)/, r => r.abort())
    return ctx
  }

  // what is on screen right now
  var look = page => page.evaluate(marker => {
    var items = Array.from(document.querySelectorAll('.item'))
    var footer = document.querySelector('.rss-status')
    var box = document.querySelector('.items')
    return {
      items: items.length,
      fresh: items.some(n => n.__data__ && n.__data__.href == marker),
      text: box ? box.textContent.trim().slice(0, 80) : '',
      footer: footer ? footer.textContent : '',
      retry: !!Array.from(document.querySelectorAll('.items a')).find(a => a.textContent == 'retry'),
      build: window.__build || 0,
      controlled: !!(navigator.serviceWorker && navigator.serviceWorker.controller),
    }
  }, fx.marker).catch(() => null)

  // open url in a new tab and watch it for ms: when something first showed, when the list first
  // showed, when the fresh list first showed, and how many times the page navigated
  async function visit(ctx, url, ms, during){
    var page = await ctx.newPage()
    page.on('pageerror', e => console.log('    page error:', e.message))
    var navs = 0
    page.on('framenavigated', f => { if (f == page.mainFrame()) navs++ })
    var t0 = Date.now()
    page.goto(url, {waitUntil: 'commit', timeout: ms + 5000}).catch(() => {})
    var m = {firstText: null, firstItem: null, firstFresh: null, retryAt: null}
    var last = null
    while (Date.now() - t0 < ms){
      var s = await look(page)
      var t = Date.now() - t0
      if (s){
        last = s
        if (m.firstText == null && (s.text || s.items)) m.firstText = t
        if (m.firstItem == null && s.items) m.firstItem = t
        if (m.firstFresh == null && s.fresh) m.firstFresh = t
        if (m.retryAt == null && s.retry) m.retryAt = t
        if (during) await during(page, s, t)
      }
      await sleep(40)
    }
    last = (await look(page)) || last || {}
    return Object.assign(m, {reloads: Math.max(0, navs - 1), page}, last)
  }

  // a first visit on a good connection, then wait for the worker to take over and save the list
  async function prime(ctx, url = POST, list = 'stale'){
    S.reset()
    S.state.list = list
    var v = await visit(ctx, url, 1500)
    await v.page.waitForFunction(() => navigator.serviceWorker && navigator.serviceWorker.controller, null, {timeout: 10e3})
    await waitCached(v.page)
    await v.page.close()
    S.reset()
    return v
  }
  var waitCached = page => page.waitForFunction(() => caches.keys().then(async keys => {
    for (var k of keys) if (k.endsWith(' data') && await (await caches.open(k)).match(location.origin + '/slinks/static-rss/generated/items-today.json')) return true
    return false
  }), null, {timeout: 10e3, polling: 200})

  // within each day, no post from a feed posting more than once a day above a rarer feed's, and
  // the prolific ones feed by feed in Adam's order (unlisted feeds last), newest first in a feed
  var PROLIFIC_ORDER = ['simonwillison', 'Statistical Modeling, Causal Inference, and Social Science', 'FlowingData',
    'openai', 'westsiderag', 'The City', 'Streetsblog NYC', 'ProPublica Articles and Investigations']
  var rareFirstOn = page => page.evaluate(order => {
    var rank = d => order.includes(d.feedName) ? order.indexOf(d.feedName) : order.length
    return Array.from(document.querySelectorAll('div.date')).every(day =>
      Array.from(day.querySelectorAll('div.item')).every((n, i, all) => {
        var a = i && all[i - 1].__data__, b = n.__data__
        if (!a || !a.prolific) return true
        return b.prolific && (rank(a) < rank(b) || (rank(a) == rank(b) && a.isoDate >= b.isoDate))
      }))
  }, PROLIFIC_ORDER)

  var only = process.env.ONLY
  var rows = []
  var test = (name, fn) => rows.push([name, fn])

  test('first visit, normal', async () => {
    S.reset()
    var ctx = await context()
    var v = await visit(ctx, POST, 2500)
    var cached = await waitCached(v.page).then(() => true, () => false)
    var rareFirst = await rareFirstOn(v.page)
    row('first visit, normal', {firstItem: v.firstItem, items: v.items, cachedForNextTime: cached},
      {renders: v.fresh, fast: v.firstItem < 1500, cached, rareFirst})
    await ctx.close()
  })

  test('first visit, no worker, list saved by the page', async () => {
    // the worker never installs (it is refused), so only the page's own putData can save it
    S.reset()
    var ctx = await context()
    await ctx.route('**/sw.js', r => r.abort())
    var v = await visit(ctx, POST, 2500)
    var cached = await waitCached(v.page).then(() => true, () => false)
    await v.page.close()
    S.set('data', 'down')
    var w = await visit(ctx, POST, 2500)
    row('first visit with no worker, then down', {firstItem: w.firstItem, items: w.items, footer: w.footer},
      {cached, secondVisitRenders: w.fresh, saysOffline: /offline/.test(w.footer)})
    await ctx.close()
  })

  for (var [mode, ms] of [['normal', 0], ['slow', 1000], ['slow', 2000], ['slow', 3000], ['hang', 0], ['down', 0]]){
    ;((mode, ms) => test(`repeat visit, stale cache, ${mode}${ms ? ' ' + ms : ''}, idle`, async () => {
      var ctx = await context()
      await prime(ctx)
      S.set('data', mode, ms)
      var v = await visit(ctx, POST, mode == 'normal' ? 3000 : 7000)
      var canBeFresh = mode == 'normal' || mode == 'slow'
      row(`repeat visit, stale cache, ${mode}${ms ? ' ' + ms : ''}, idle`,
        {firstItem: v.firstItem, firstFresh: v.firstFresh, reloads: v.reloads, items: v.items, footer: v.footer},
        Object.assign({paintsBy1500: v.firstItem != null && v.firstItem < 1500, atMostOneReload: v.reloads <= 1},
          canBeFresh ? {endsFresh: v.fresh} : {staysStale: !v.fresh && v.items > 0},
          mode == 'down' ? {saysOffline: /offline/.test(v.footer)} : {}))
      await ctx.close()
    }))(mode, ms)
  }

  test('repeat visit, stale cache, slow 2000, reading', async () => {
    var ctx = await context()
    await prime(ctx)
    S.set('data', 'slow', 2000)
    var scrolled = false, before = null
    var v = await visit(ctx, POST, 5000, async (page, s) => {
      if (s.items && !scrolled){
        scrolled = true
        await page.evaluate(() => scrollTo(0, 800))
        before = await page.evaluate(() => {
          var n = Array.from(document.querySelectorAll('.item')).find(n => n.getBoundingClientRect().bottom > 0)
          return {href: n.__data__.href, top: Math.round(n.getBoundingClientRect().top)}
        })
      }
    })
    // the fresh list goes in around him: the row he was looking at stays where it was
    var after = before && await v.page.evaluate(h => {
      var n = Array.from(document.querySelectorAll('.item')).find(n => n.__data__.href == h)
      return n && Math.round(n.getBoundingClientRect().top)
    }, before.href)
    row('repeat visit, stale cache, slow 2000, reading (scrolled)', {firstItem: v.firstItem, reloads: v.reloads, footer: v.footer, before, after},
      {noReload: v.reloads == 0, endsFresh: v.fresh, saysFresh: /fresh/.test(v.footer), ageOfWhatIsShown: /list \d+m ago/.test(v.footer),
        scrollKept: !!before && after != null && Math.abs(after - before.top) <= 2})
    await ctx.close()
  })

  test('repeat visit, stale cache, slow 2000, post open', async () => {
    var ctx = await context()
    await prime(ctx)
    S.set('data', 'slow', 2000)
    var opened = null
    var v = await visit(ctx, POST, 5000, async (page, s) => {
      if (s.items && !opened){
        opened = await page.evaluate(() => document.querySelector('.item').__data__.href)
        await page.click('.item .post-title')
      }
    })
    var stillOpen = await v.page.evaluate(h => !!Array.from(document.querySelectorAll('.item.active')).find(n => n.__data__.href == h), opened)
    row('repeat visit, stale cache, slow 2000, post open', {reloads: v.reloads, footer: v.footer},
      {noReload: v.reloads == 0, endsFresh: v.fresh, stillOpen})
    await ctx.close()
  })

  test('no reload loop: list changes on every request', async () => {
    var ctx = await context()
    await prime(ctx)
    S.set('data', 'slow', 1000)
    // every answer differs from the saved copy: flip the list after each request
    var timer = setInterval(() => { S.state.list = S.state.list == 'fresh' ? 'stale' : 'fresh' }, 300)
    var v = await visit(ctx, POST, 12e3)
    clearInterval(timer)
    row('no reload loop when the list never settles', {reloads: v.reloads}, {atMostOneReload: v.reloads <= 1})
    await ctx.close()
  })

  for (var mode of ['hang', 'down', '500']){
    ;(mode => test(`first visit, data ${mode}`, async () => {
      S.reset()
      S.set('data', mode)
      var ctx = await context()
      var v = await visit(ctx, POST, 13e3)
      row(`first visit, no cache, data ${mode}`, {firstText: v.firstText, retryAt: v.retryAt, text: v.text},
        {visibleBy1500: v.firstText != null && v.firstText < 1500, retryOffered: v.retry, retryAtOnce: mode == 'hang' || (v.retryAt != null && v.retryAt < 1500), notWaitingAfterFailure: mode == 'hang' || !/waiting/.test(v.text)})
      await ctx.close()
    }))(mode)
  }

  for (var [mode, ms] of [['hang', 0], ['slow', 3000], ['down', 0], ['500', 0]]){
    ;((mode, ms) => test(`repeat visit, shell ${mode}`, async () => {
      // everything hangs, the shell included: the saved copy has to carry the whole page
      var ctx = await context()
      await prime(ctx, POST, 'fresh')
      S.set('shell', mode, ms)
      S.set('data', mode, ms)
      var v = await visit(ctx, POST, 5000)
      // the floor on a hung connection: the page's 400ms from the navigation (sw.js's 300ms race
      // for the page and its scripts comes out of the same budget), then drawing
      row(`repeat visit, shell+data ${mode}${ms ? ' ' + ms : ''}`, {firstText: v.firstText, firstItem: v.firstItem, items: v.items},
        {paintsBy600: v.firstItem != null && v.firstItem < 600, renders: v.items > 0})
      await ctx.close()
    }))(mode, ms)
  }

  // The train: a device that has opened the app before, against every way a bad connection goes
  // wrong. paint is the page's own clock (performance.now, so from the start of the navigation)
  // when the first row went in, the navigation request, script.js/style.css/d3_.js, the feed
  // JSON and the google fonts stylesheets (the blog template's and style.css's @import) all
  // misbehaving the same way. onLine false while the network works is an init script lying in
  // the page; onLine true while it is dead is what headless Chrome reports in the hang and down rows.
  var PAINT_MS = 500
  var portalHit = null
  async function trainContext(mode, ms){
    var ctx = await browser.newContext()
    var live = {mode: 'normal'}
    await ctx.route(/^https?:\/\/(?!localhost)/, async r => {
      var url = r.request().url()
      if (!/fonts\.(googleapis|gstatic)\.com/.test(url)) return r.abort()
      var m = live.mode
      if (m == 'hang') return
      if (m == 'down') return r.abort('connectionrefused')
      if (m == 'slow' || m == 'trickle') await sleep(m == 'slow' ? ms : 4000)
      if (m == '500') return r.fulfill({status: 500, contentType: 'text/html', body: 'err'}).catch(() => {})
      if (m == 'portal') return r.fulfill({status: 200, contentType: 'text/html', body: '<h1>Welcome aboard</h1>'}).catch(() => {})
      var css = /googleapis/.test(url)
      r.fulfill({status: 200, contentType: css ? 'text/css' : 'font/woff2', headers: {'access-control-allow-origin': '*'}, body: css ? '/* fonts */' : ''}).catch(() => {})
    })
    await ctx.addInitScript(() => {
      new MutationObserver((_, obs) => {
        if (!document.querySelector('.item')) return
        window.__paint = performance.now()
        obs.disconnect()
      }).observe(document, {childList: true, subtree: true})
    })
    return {ctx, live, go(){ live.mode = mode }}
  }
  for (var [mode, ms, url] of [['normal', 0], ['slow', 3000], ['hang', 0], ['hang', 0, 'standalone'], ['trickle', 0], ['down', 0], ['500', 0], ['portal', 0], ['onLine false', 0]]){
    ;((mode, ms, url) => {
      var name = `train: warm, ${mode}${ms ? ' ' + ms : ''}${url ? ', ' + url : ''}`
      test(name, async () => {
        var {ctx, live, go} = await trainContext(mode == 'onLine false' ? 'normal' : mode, ms)
        var target = url ? STANDALONE : POST
        await prime(ctx, target, 'stale')
        if (mode == 'onLine false') await ctx.addInitScript(() => Object.defineProperty(Navigator.prototype, 'onLine', {get: () => false}))
        else { S.set('shell', mode, ms); S.set('data', mode, ms) }
        go()
        var v = await visit(ctx, target, mode == 'normal' || mode == 'onLine false' ? 3000 : 5000)
        var paint = await v.page.evaluate(() => window.__paint == null ? null : Math.round(window.__paint)).catch(() => null)
        var works = mode == 'normal' || mode == 'onLine false' || mode == 'slow'
        // the saved shell is still the app's after the network answered with something else
        S.reset()
        live.mode = 'normal'
        var shell = await v.page.evaluate(() => caches.keys().then(async keys => {
          var out = {}
          for (var k of keys.filter(k => k.includes(' shell-'))){
            var c = await caches.open(k)
            for (var req of await c.keys()) out[new URL(req.url).pathname] = (await (await c.match(req)).text()).slice(0, 200)
          }
          return out
        })).catch(() => ({}))
        var clean = Object.keys(shell).length > 0 && Object.values(shell).every(t => !/Welcome aboard|bad gateway/.test(t))
        await v.page.close()
        var after = await visit(ctx, target, 2500)
        row(name, {paint, firstItem: v.firstItem, items: v.items, footer: v.footer, after: {items: after.items, fresh: after.fresh}},
          Object.assign({paintsBy500: paint != null && paint < PAINT_MS, renders: v.items > 0, shellClean: clean, nextLoadFresh: after.fresh},
            // honest either way: a trickle can finish inside the window
            {footerHonest: /· fresh ·/.test(v.footer) == v.fresh && /· cached ·/.test(v.footer) == !v.fresh, saysAge: /list \d+[hm] ago/.test(v.footer)},
            works ? {endsFresh: v.fresh} : mode == 'trickle' ? {} : {staysCached: !v.fresh}))
        await ctx.close()
      })
    })(mode, ms, url)
  }

  test('train: cold, offline', async () => {
    var ctx = await context()
    await ctx.setOffline(true)
    var page = await ctx.newPage()
    var t0 = Date.now()
    var err = await page.goto(POST, {timeout: 10e3}).then(() => null, e => e.message.split('\n')[0])
    var ms = Date.now() - t0
    row('train: cold, offline — the browser says so at once', {ms, err}, {fails: !!err && /INTERNET_DISCONNECTED/.test(err), fast: ms < 1000})
    await ctx.close()
  })

  // The blog template's google fonts stylesheet is render blocking and cross-origin, and used to
  // leave the post blank until the browser gave up on it. sw.js answers it now, and with nothing
  // saved (the fonts were refused on the first visit) it gets the rest of the load's budget
  test('blog post with google fonts hung too, none saved', async () => {
    var ctx = await browser.newContext()
    var hangFonts = false
    await ctx.route(/^https?:\/\/(?!localhost)/, r => { if (!hangFonts || !/fonts\.googleapis/.test(r.request().url())) r.abort() })
    await prime(ctx, POST, 'fresh')
    hangFonts = true
    S.set('shell', 'hang')
    S.set('data', 'hang')
    var v = await visit(ctx, POST, 6000)
    row('blog post, everything hung incl. google fonts, none saved', {firstItem: v.firstItem, items: v.items}, {paintsBy600: v.firstItem != null && v.firstItem < 600})
    await ctx.close()
  })

  test('footer: version and tap to check', async () => {
    var ctx = await context()
    await prime(ctx, POST, 'fresh')
    var v = await visit(ctx, POST, 2500)
    var page = v.page
    var ver = await page.textContent('.rss-status a')
    // a tap right after a good load still asks the server
    var before = S.state.hits['/slinks/static-rss/generated/items-today.json'] || 0
    await page.click('.rss-status span')
    await sleep(800)
    var asked = (S.state.hits['/slinks/static-rss/generated/items-today.json'] || 0) - before
    var okText = await page.textContent('.rss-status span')
    // tap with the server down: says so
    S.set('data', 'down')
    await page.click('.rss-status span')
    await sleep(1500)
    var downText = await page.textContent('.rss-status span')
    // tap with the connection hung: has to give up and say so, and a later tap has to try again
    S.set('data', 'hang')
    await page.click('.rss-status span')
    await sleep(16e3)
    var hangText = await page.textContent('.rss-status span')
    S.reset()
    await page.click('.rss-status span')
    await sleep(1500)
    var recovered = await page.textContent('.rss-status span')
    row('footer: version, tap-to-check', {ver, asked, okText, downText, hangText, recovered},
      {version: ver == SHELL_NAME.replace('shell-', 'app '), tapAsks: asked >= 1, okClean: !/no answer|offline|checking/.test(okText),
        downSaysNoAnswer: /no answer/.test(downText), hangGivesUp: /no answer/.test(hangText), tapsAgainAfterHang: !/no answer|checking/.test(recovered)})
    await ctx.close()
  })

  test('worker update across a deploy, decoy caches', async () => {
    var ctx = await context()
    await prime(ctx, POST, 'fresh')
    var page = await ctx.newPage()
    await page.goto(S.url('/slinks/static-rss/'), {waitUntil: 'load'})
    var decoys = ['reader-shell-v19', 'reader-data', 'reader-img', 'static-rss /slinks/nyc-feed/ shell-v4', 'static-rss /slinks/nyc-feed/ data',
      'goal-shell-v3', 'goal-data', 'diary-shell-v2', 'diary-data', 'static-rss / shell-v1']
    await page.evaluate(names => Promise.all(names.map(n => caches.open(n).then(c => c.put('/decoy', new Response('x'))))), decoys)
    await page.close()
    S.state.build = 7
    var v = await visit(ctx, POST, 4000)
    var keys = await v.page.evaluate(() => caches.keys())
    var ver = await v.page.textContent('.rss-status a').catch(() => '')
    var ownOld = keys.filter(k => k.startsWith('static-rss /slinks/static-rss/ shell-') && !k.includes('b7'))
    // tapping the version throws away this app's worker and shell, and nobody else's
    var navs = 0
    v.page.on('framenavigated', f => { if (f == v.page.mainFrame()) navs++ })
    await v.page.click('.rss-status a')
    await sleep(3000)
    var keys2 = await v.page.evaluate(() => caches.keys())
    var after = await look(v.page)
    row('deploy lands on the next load; other apps\' caches survive', {build: v.build, reloads: v.reloads, ver, missing: decoys.filter(d => !keys.includes(d)), ownOld,
      forceUpdate: {navs, missing: decoys.filter(d => !keys2.includes(d)), items: after && after.items, dataKept: keys2.includes('static-rss /slinks/static-rss/ data')}},
      {newCodeRuns: v.build == 7, decoysKept: decoys.every(d => keys.includes(d)), oldShellDropped: !ownOld.length,
        forceUpdateReloads: navs == 1, forceUpdateKeepsOthers: decoys.every(d => keys2.includes(d)), forceUpdateKeepsData: keys2.includes('static-rss /slinks/static-rss/ data'), rendersAfter: !!(after && after.items)})
    await ctx.close()
  })

  // a post's title and body are the publisher's html: what shows has to be what they wrote, and
  // nothing in them gets to run or restyle the page. Probes drawn by the page's own drawPosts
  test('post html: titles and bodies', async () => {
    var ctx = await context()
    await prime(ctx, POST, 'fresh')
    var v = await visit(ctx, POST, 2000)
    var r = await v.page.evaluate(async () => {
      window.__ran = 0
      var at = new Date().toISOString()
      var probes = [
        {href: 'https://example.com/t1', feedName: 'probe', isoDate: at, title: 'The <datasette-lite> Web Component &amp; R&amp;D &hellip;'},
        {href: 'https://example.com/t2', feedName: 'probe', isoDate: at, title: 'a title <img src=x onerror="__ran++">'},
        {href: 'https://example.com/t3', feedName: 'probe', isoDate: at, contentSnippet: 'An untitled link post, so its text stands in'},
        {href: 'https://example.com/t4', feedName: 'probe', isoDate: at, title: 'a body', 'content:encoded': '<style>html{box-sizing:border-box}h1{color:red}</style>' +
          '<p><b>bold</b> <em>em</em> <a href="https://example.com/x">a link</a> <a href=" java\tscript:__ran++">js</a></p><img src=x onerror="__ran++">' +
          '<details open ontoggle="__ran++"><summary>s</summary>d</details><iframe srcdoc="<script>parent.__ran++</script>"></iframe>' +
          '<svg><animate onbegin="__ran++" attributeName="x" dur="1s"/></svg><form><button>Accept cookies</button><input type=checkbox></form><script>__ran++</script>' +
          '<button type=button><p>a prompt card</p></button><noscript><iframe src="/noscript-probe"></iframe></noscript><p>p<table><tr><td>t</td></tr></table>'},
      ]
      var page = () => getComputedStyle(document.documentElement).boxSizing + ' ' + getComputedStyle(document.querySelector('h1')).color
      var before = page()
      var sel = d3.select('.items').insert('div.date', ':first-child').datum([]).appendMany('div.item', probes)
      drawPosts(sel)
      var body = sel.nodes()[3]
      body.querySelector('.post-title').dispatchEvent(new MouseEvent('click', {bubbles: true}))
      await new Promise(r => setTimeout(r, 1500))
      var raw = body.querySelector('.raw-html')
      return {titles: sel.nodes().map(n => n.querySelector('.post-title span').textContent), untitledHeight: sel.nodes()[2].querySelector('.post-title').offsetHeight, ran: __ran,
        before, after: page(), kept: Array.from(raw.querySelectorAll('b, em, a[href^="https"], img, details, iframe, svg')).map(n => n.tagName.toLowerCase()).join(' '),
        dead: raw.querySelectorAll('style, script, button, input').length, jsHrefs: raw.querySelectorAll('a[href*="script:"]').length,
        targets: [...new Set(Array.from(raw.querySelectorAll('a')).map(a => a.target))].join(),
        card: raw.textContent.includes('a prompt card'), noscripts: raw.querySelectorAll('noscript').length, tableInP: !!raw.querySelector('p table')}
    })
    r.noscriptAsked = S.state.hits['/noscript-probe'] || 0
    row('post html: what the publisher wrote shows, and nothing in it runs or restyles the page', r,
      {tagNameShows: r.titles[0] == 'The <datasette-lite> Web Component & R&D …', titleMarkupIsText: r.titles[1] == 'a title <img src=x onerror="__ran++">',
        untitledShowsText: r.titles[2] == 'An untitled link post, so its text stands in' && r.untitledHeight > 30, nothingRan: r.ran == 0,
        pageStyleUntouched: r.before == r.after, formattingKept: r.kept == 'b em a img details iframe svg', noDeadControls: r.dead == 0, noScriptLinks: r.jsHrefs == 0, newTabEach: r.targets == '_blank',
        buttonContentKept: r.card, noscriptNotLoaded: r.noscripts == 0 && r.noscriptAsked == 0, parsedAsThePage: !r.tableInP})
    await ctx.close()
  })

  // a deploy's worker installing while a portal answers the app's files with its login page: the
  // install fails and the saved app stays, rather than the login page becoming the app
  test('deploy installed through a captive portal', async () => {
    var ctx = await context()
    await prime(ctx, POST, 'fresh')
    var files = /\/slinks\/static-rss\/(script\.js|style\.css|d3_\.js)$/
    await ctx.route(files, r => r.fulfill({status: 200, contentType: 'text/html', body: '<h1>Welcome aboard</h1><form><button>Connect</button></form>'}))
    S.state.build = 7
    var v = await visit(ctx, POST, 3000)
    var portalSaved = await v.page.evaluate(() => caches.keys().then(async keys => {
      for (var k of keys.filter(k => k.includes(' shell-'))) for (var req of await (await caches.open(k)).keys())
        if (/Welcome aboard/.test(await (await (await caches.open(k)).match(req)).text())) return true
      return false
    }))
    await v.page.close()
    await ctx.unroute(files)
    S.set('shell', 'down')
    S.set('data', 'down')
    var w = await visit(ctx, POST, 2000)
    row('deploy through a captive portal: the login page is never saved as the app', {portalSaved, items: w.items, build: w.build, footer: w.footer},
      {noPortalSaved: !portalSaved, savedAppStillRuns: w.items > 0 && w.build == 0 && w.footer.includes(SHELL_NAME.replace('shell-', 'app '))})
    await ctx.close()
  })

  // the saved app thrown away with no signal left nothing to load: the version and 'reload' ask
  // the server first, and keep the saved copy when it doesn't answer
  test('footer: no signal, reload and the version keep the saved app', async () => {
    var ctx = await context()
    await prime(ctx, POST, 'fresh')
    var v = await visit(ctx, POST, 2000)
    var page = v.page
    var navs = 0
    page.on('framenavigated', f => { if (f == page.mainFrame()) navs++ })
    var tap = async (sel, mode, ms) => {
      if (mode == 'offline') await ctx.setOffline(true)
      else { S.set('shell', mode); S.set('data', mode) }
      await page.click(sel)
      await sleep(ms)
      var said = await page.textContent('.rss-status a')
      await ctx.setOffline(false)
      S.reset()
      await sleep(4500)
      return said
    }
    var offline = await tap('.rss-status a:last-child', 'offline', 800)
    var hang = await tap('.rss-status a:first-of-type', 'hang', 6000)
    var portal = await tap('.rss-status a:last-child', 'portal', 800)
    var kept = await page.evaluate(async () => ({reg: !!(await navigator.serviceWorker.getRegistration()),
      shell: (await caches.keys()).some(k => k.includes(' shell-')), ver: document.querySelector('.rss-status a').textContent}))
    await page.close()
    S.set('shell', 'down')
    S.set('data', 'down')
    var w = await visit(ctx, POST, 2000)
    row('footer: no signal — reload and the version keep the saved app', {offline, hang, portal, navs, kept, items: w.items},
      {saysNoSignal: [offline, hang, portal].every(t => t == 'no signal'), noReload: navs == 0, workerKept: kept.reg, shellKept: kept.shell,
        versionBack: kept.ver == SHELL_NAME.replace('shell-', 'app '), loadsWithNoSignal: w.items > 0})
    await ctx.close()
  })

  test('long post: cache-first after a full reload, offline', async () => {
    var ctx = await context()
    await prime(ctx, POST, 'fresh')
    var v = await visit(ctx, POST, 2000)
    var page = v.page
    var opened = await page.evaluate(() => {
      var n = Array.from(document.querySelectorAll('.item')).find(n => n.__data__.longPost)
      if (!n) return null
      n.querySelector('.post-title').dispatchEvent(new MouseEvent('click', {bubbles: true}))
      return n.__data__.longPost
    })
    await sleep(1500)
    await page.close()
    if (!opened) return row('long post', {opened}, {hasLongPost: false})
    var rendered = async (mode) => {
      S.reset()
      S.set('data', mode)
      var w = await visit(ctx, POST, 2500)
      var t0 = Date.now()
      await w.page.evaluate(lp => {
        var n = Array.from(document.querySelectorAll('.item')).find(n => n.__data__.longPost == lp)
        n.querySelector('.post-title').dispatchEvent(new MouseEvent('click', {bubbles: true}))
      }, opened)
      var ok = await w.page.waitForFunction(lp => {
        var n = Array.from(document.querySelectorAll('.item')).find(n => n.__data__.longPost == lp)
        return n && /long post/.test(n.querySelector('.raw-html').textContent)
      }, opened, {timeout: 3000}).then(() => Date.now() - t0, () => null)
      await w.page.close()
      return ok
    }
    var down = await rendered('down')
    var hang = await rendered('hang')
    // a long post that never got saved, on a hung connection, must not say loading… forever
    S.reset()
    S.set('data', 'hang')
    var w = await visit(ctx, POST, 2000)
    var other = await w.page.evaluate(async lp => {
      var n = Array.from(document.querySelectorAll('.item')).find(n => n.__data__.longPost && n.__data__.longPost != lp)
      if (!n) return null
      for (var k of await caches.keys()) await (await caches.open(k)).delete(dataURL('longposts/' + n.__data__.longPost))
      n.querySelector('.post-title').dispatchEvent(new MouseEvent('click', {bubbles: true}))
      return n.__data__.longPost
    }, opened)
    await sleep(16e3)
    var neverOpened = other && await w.page.evaluate(lp => {
      var n = Array.from(document.querySelectorAll('.item')).find(n => n.__data__.longPost == lp)
      return n.querySelector('.raw-html').textContent
    }, other)
    row('long post: opened before renders with no network; never-opened gives up', {downMs: down, hangMs: hang, neverOpened},
      {down: down != null && down < 500, hang: hang != null && hang < 500, neverOpenedGivesUp: !other || /couldn't load/.test(neverOpened)})
    await ctx.close()
  })

  test('long posts: all saved in the background, one never opened reads offline', async () => {
    var ctx = await context()
    await prime(ctx, POST, 'fresh')
    var v = await visit(ctx, POST, 2500)
    // a real month has ~180 long posts, three at a time: wait for the count to settle
    await v.page.waitForFunction(() => /(\d+)\/\1 saved/.test(document.querySelector('.rss-status span').textContent), null, {timeout: 30e3}).catch(() => {})
    var saved = ((await v.page.textContent('.rss-status span')).match(/(\d+)\/(\d+) saved/) || []).slice(1).map(Number)
    await v.page.close()
    S.reset()
    S.set('data', 'down')
    var w = await visit(ctx, POST, 1500)
    var text = await w.page.evaluate(async () => {
      var ns = Array.from(document.querySelectorAll('.item')).filter(n => n.__data__.longPost)
      var n = ns[ns.length - 1]
      n.querySelector('.post-title').dispatchEvent(new MouseEvent('click', {bubbles: true}))
      await new Promise(r => setTimeout(r, 400))
      return n.querySelector('.raw-html').textContent
    })
    // dropped partway: what is left is saved once the signal is back
    await w.page.evaluate(async () => {
      for (var k of await caches.keys()) for (var q of await (await caches.open(k)).keys()) if (q.url.includes('/longposts/')) await (await caches.open(k)).delete(q)
      savedSet.clear()
      saveLongPosts()
    })
    await sleep(500)
    var none = await w.page.evaluate(() => savedSet.size)
    S.reset()
    await w.page.evaluate(() => window.dispatchEvent(new Event('online')))
    await w.page.waitForFunction(n => savedSet.size >= n, saved[1], {timeout: 30e3}).catch(() => {})
    var after = await w.page.evaluate(() => savedSet.size)
    row('long posts: saved in the background', {saved, text: text.slice(0, 30), none, after},
      {all: saved[0] > 0 && saved[0] == saved[1], readsOffline: /long post/.test(text), noneWhileDown: none == 0, resumes: after == saved[1]})
    await ctx.close()
  })

  test('pill: up over a saved list, gone once fresh, nothing moves', async () => {
    var ctx = await context()
    await prime(ctx)
    S.set('data', 'slow', 2500)
    var v = await visit(ctx, POST, 1600)
    var pill = () => v.page.evaluate(() => {
      var n = document.querySelector('.rss-pill')
      var i = document.querySelector('.item').getBoundingClientRect()
      return {shown: getComputedStyle(n).visibility == 'visible', text: n.textContent, top: i.top, w: document.documentElement.scrollWidth,
        spinning: document.getAnimations().some(a => a.animationName == 'rss-spin' && a.playState == 'running')}
    })
    var up = await pill()
    await sleep(2500)
    var gone = await pill()
    S.set('data', 'down')
    await v.page.close()
    v = await visit(ctx, POST, 1600)
    var off = await pill()
    row('pill', {up, gone, off}, {up: up.shown && /checking/.test(up.text), gone: !gone.shown, noSignal: off.shown && /no signal/.test(off.text), still: up.top == gone.top && up.w == gone.w,
      spinsOnlyWhileUp: up.spinning && !gone.spinning && !off.spinning})
    await ctx.close()
  })

  // the Boox: Chrome 111 on Android, a slow CPU. The page was dark with grey .4-opacity text and
  // a spinning pill, which on e-ink is a black slab that never stops refreshing. html.eink makes it
  // black on white with nothing moving and no grey (a read row has a "read" mark), the list is up fast, and a post opens and is marked read
  test('e-ink: Boox (Chrome 111, 8x slower CPU)', async () => {
    var ctx = await browser.newContext({viewport: {width: 412, height: 824}, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
      userAgent: 'Mozilla/5.0 (Linux; Android 11; NoteAir2P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/111.0.5563.116 Safari/537.36'})
    await ctx.route(/^https?:\/\/(?!localhost)/, r => r.abort())
    await prime(ctx, POST, 'fresh')
    S.set('data', 'slow', 1500)
    var page = await ctx.newPage()
    var cdp = await ctx.newCDPSession(page)
    await cdp.send('Emulation.setCPUThrottlingRate', {rate: 8})
    var t0 = Date.now()
    page.goto(POST, {waitUntil: 'commit'}).catch(() => {})
    await page.waitForSelector('.item', {timeout: 15e3}).catch(() => {})
    var firstItem = Date.now() - t0
    var look = () => page.evaluate(() => {
      var css = n => n ? getComputedStyle(n) : {}
      var pill = document.querySelector('.rss-pill')
      return {eink: document.documentElement.classList.contains('eink'), bg: css(document.documentElement).backgroundColor, color: css(document.querySelector('.post-title')).color,
        moving: document.getAnimations().filter(a => a.playState == 'running').length, pillUp: !!pill && css(pill).visibility == 'visible', spinner: !!pill && pill.classList.contains('spin') && getComputedStyle(pill, '::before').display != 'none'}
    })
    var loading = await look()
    await page.waitForFunction(() => /(\d+)\/\1 saved/.test((document.querySelector('.rss-status span') || {}).textContent || ''), null, {timeout: 30e3}).catch(() => {})
    var settled = await look()
    var title = await page.$('.item .post-title')
    await title.tap()
    await page.waitForFunction(() => { var n = document.querySelector('.item.active .raw-html'); return n && n.textContent.length > 10 }, null, {timeout: 10e3}).catch(() => {})
    var opened = await page.evaluate(() => { var n = document.querySelector('.item'); return {active: n.classList.contains('active'), read: n.classList.contains('read') && !!localStorage.getItem(n.__data__.href),
      band: getComputedStyle(n.querySelector('.post-title')).backgroundColor, mark: getComputedStyle(n.querySelector('.post-title'), '::after').content,
      footer: (f => f.color + ' ' + f.opacity)(getComputedStyle(document.querySelector('.rss-status')))} })
    row('e-ink: Boox (Chrome 111, 8x slower CPU)', {firstItem, loading, settled, opened},
      {einkOn: settled.eink, white: settled.bg == 'rgb(255, 255, 255)', black: settled.color == 'rgb(0, 0, 0)', still: !loading.moving && !settled.moving && !loading.spinner,
        fast: firstItem < 3000, opens: opened.active, marksRead: opened.read, openBand: opened.band == 'rgb(0, 0, 0)',
        readMark: opened.mark == '"read"', footerBlack: opened.footer == 'rgb(0, 0, 0) 1'})
    await ctx.close()
  })

  // the body's deadline starts over with every chunk: one still arriving is let finish, one that
  // has stopped is dropped. BODY_MS is shortened here so the row doesn't take a minute
  test('body: a trickle finishes, a stall is dropped', async () => {
    var ctx = await context()
    await prime(ctx, POST, 'fresh')
    var v = await visit(ctx, POST, 2000)
    var tap = async (mode, ms, wait) => {
      S.set('data', mode)
      await v.page.evaluate(ms => BODY_MS = ms, ms)
      await v.page.click('.rss-status span')
      await sleep(wait)
      return v.page.textContent('.rss-status span')
    }
    // the list at 20 KB/s (1s of body, 11s with RSS_DATA) against a 500ms window
    var trickle = await tap('trickle', 500, 500)
    for (var t = 0; t < 30 && /checking/.test(trickle); t++){ await sleep(500); trickle = await v.page.textContent('.rss-status span') }
    var during = await tap('stall', 1500, 700)
    await sleep(2000)
    var stalled = await v.page.textContent('.rss-status span')
    S.reset()
    row('body: a trickle finishes, a stall is dropped', {trickle, during, stalled},
      {trickleFinishes: !/no answer|checking/.test(trickle), waitsWhileArriving: /checking/.test(during), stallDropped: /no answer/.test(stalled)})
    await ctx.close()
  })

  test('repeat visit, month saved under a day ago: drawn from the save, not asked for', async () => {
    var ctx = await context()
    await prime(ctx)
    var v = await visit(ctx, POST, 2000)
    var asked = S.state.hits['/slinks/static-rss/generated/items-recent.json'] || 0
    row('repeat visit, month saved today', {items: v.items, asked}, {notAsked: asked == 0, monthDrawn: v.items > fx.lists.fresh.length, endsFresh: v.fresh})
    await ctx.close()
  })

  test('back after days away: the days between the saved month and today show up', async () => {
    var ctx = await context()
    S.state.recentCut = 20
    await prime(ctx)
    S.state.recentCut = 0
    S.set('data', 'slow', 1000)
    var v = await visit(ctx, POST, 1200)
    var before = v.items
    await sleep(2500)
    var s = await look(v.page)
    var dupes = await v.page.evaluate(() => { var h = d3.selectAll('.item').data().map(d => d.href); return h.length - new Set(h).size })
    row('back after days away', {before, after: s.items, dupes}, {all: s.items == fx.lists.fresh.length + fx.recent.length, noDupes: dupes == 0})
    await ctx.close()
  })

  test('back after days away, offline at load: the month list is asked for again once signal is back', async () => {
    var ctx = await context()
    S.state.recentCut = 20
    await prime(ctx)
    S.set('data', 'down')
    var v = await visit(ctx, POST, 3000)
    var before = v.items
    S.state.recentCut = 0
    S.set('data', 'normal')
    await v.page.evaluate(() => dispatchEvent(new Event('online')))
    await sleep(2500)
    var s = await look(v.page)
    // a tab left open for a day: the month list is asked for again when the next fresh list lands
    S.state.recentCut = 0
    var h0 = S.state.hits['/slinks/static-rss/generated/items-recent.json'] || 0
    await v.page.evaluate(() => { recent.at -= 25*3600e3; refresh.at -= 11*60e3 })
    await setHidden(v.page, true)
    await setHidden(v.page, false)
    await sleep(1500)
    var again = (S.state.hits['/slinks/static-rss/generated/items-recent.json'] || 0) - h0
    var dupes = await v.page.evaluate(() => { var h = d3.selectAll('.item').data().map(d => d.href); return h.length - new Set(h).size })
    row('back after days away, offline at load', {before, after: s.items, again, dupes},
      {gapFilled: s.items == fx.lists.fresh.length + fx.recent.length, askedAfterADay: again == 1, noDupes: dupes == 0})
    await ctx.close()
  })

  // a ?feed= page: the site's own file (test/server.js has none, so it is answered here)
  test('?feed= page', async () => {
    var ctx = await context()
    await prime(ctx, POST, 'fresh')
    var asked = 0, served = fx.lists.fresh.slice(0, 30)
    await ctx.route(/\/generated\/feeds\/example\.com\.json/, r => { asked++; r.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify(served)}) })
    var v = await visit(ctx, POST + '?feed=example.com', 2500)
    row('?feed= page: its file is asked for once', {asked, items: v.items}, {askedOnce: asked == 1, drawn: v.items == served.length})
    await ctx.close()
  })

  // a reload (or a tab Android threw away, or back without the bfcache): the row at the top of the
  // screen comes back where it was, from today's list or the month's, with signal or none. An open
  // post's title was stuck at the top, and comes back there with the post shut
  test('reading position after a reload', async () => {
    var ctx = await context()
    await prime(ctx, POST, 'fresh')
    var page = (await visit(ctx, POST, 2000)).page
    var all = fx.lists.fresh.length + fx.recent.length
    var at = () => page.evaluate(() => {
      var n = Array.from(document.querySelectorAll('.item')).find(n => n.getBoundingClientRect().bottom > 0)
      return [n.__data__.href, Math.round(n.querySelector('.post-title').getBoundingClientRect().top), Math.round(scrollY)]
    })
    var res = {}
    var todays = fx.lists.fresh.map(d => d.href)
    for (var [name, y, offline, open] of [['today', 1500], ['end of today', 'end'], ['month', 8000], ['month, offline', 8000, true], ['post open', 1500, false, true], ['top', 0]]){
      await page.evaluate(([y, open, todays]) => {
        // the month's first row a third of the way down the screen: drawn alone, today's posts
        // don't reach far enough down for the row at the top to get back to where it was
        var month = y == 'end' && Array.from(document.querySelectorAll('.item')).find(n => !todays.includes(n.__data__.href))
        if (month) y = scrollY + month.getBoundingClientRect().top - innerHeight/3
        scrollTo(0, y)
        var n = open && Array.from(document.querySelectorAll('.item')).find(n => n.getBoundingClientRect().top > 300)
        if (n){ n.querySelector('.post-title').click(); scrollBy(0, n.getBoundingClientRect().top + 30) }
      }, [y, open, todays])
      await sleep(300)
      var before = await at()
      if (offline) await ctx.setOffline(true)
      await page.reload({waitUntil: 'load'}).catch(() => {})
      await page.waitForFunction(n => document.querySelectorAll('.item').length >= n, all, {timeout: 10e3}).catch(() => {})
      await sleep(500)
      res[name] = {before, after: await at()}
      await ctx.setOffline(false)
    }
    var back = r => r.after[0] == r.before[0] && Math.abs(r.after[1] - r.before[1]) <= 1
    row('reading position: back where it was after a reload', res,
      {today: back(res.today), endOfToday: back(res['end of today']), month: back(res.month), offline: back(res['month, offline']),
        openPostTitleAtTop: back(res['post open']) && res['post open'].before[1] == 0, topStaysTop: res.top.after[2] == 0})
    await ctx.close()
  })

  test('standalone /slinks/static-rss/, stale cache, slow 2000', async () => {
    var ctx = await context()
    await prime(ctx, STANDALONE)
    S.set('data', 'slow', 2000)
    var v = await visit(ctx, STANDALONE, 7000)
    row('standalone, stale cache, slow 2000, idle', {firstItem: v.firstItem, firstFresh: v.firstFresh, reloads: v.reloads},
      {paintsBy1500: v.firstItem < 1500, endsFresh: v.fresh, atMostOneReload: v.reloads <= 1})
    await ctx.close()
  })

  /* a connection that comes back while the page stays open (see "keeping the list fresh") */

  var hitsOf = () => S.state.hits['/slinks/static-rss/generated/items-today.json'] || 0
  var hasMarker = page => page.evaluate(m => Array.from(document.querySelectorAll('.item')).some(n => n.__data__ && n.__data__.href == m), fx.marker).catch(() => false)
  async function waitFresh(page, ms){
    var t0 = Date.now()
    while (Date.now() - t0 < ms){
      if (await hasMarker(page)) return Date.now() - t0
      await sleep(100)
    }
    return null
  }
  var navCounter = page => {
    var c = {n: 0}
    page.on('framenavigated', f => { if (f == page.mainFrame()) c.n++ })
    return c
  }
  // the first row whose bottom is on screen, and where it sits
  var anchorOf = (page, href) => page.evaluate(h => {
    var items = Array.from(document.querySelectorAll('.item'))
    var n = h ? items.find(n => n.__data__.href == h) : items.find(n => n.getBoundingClientRect().bottom > 0)
    return n && {href: n.__data__.href, top: Math.round(n.getBoundingClientRect().top), scrollY}
  }, href)
  var setHidden = (page, hidden) => page.evaluate(h => {
    Object.defineProperty(document, 'hidden', {configurable: true, get: () => h})
    Object.defineProperty(document, 'visibilityState', {configurable: true, get: () => h ? 'hidden' : 'visible'})
    document.dispatchEvent(new Event('visibilitychange'))
  }, hidden)

  test('recover: hang, then signal returns with the page open', async () => {
    var ctx = await context()
    await prime(ctx)
    S.set('data', 'hang')
    var v = await visit(ctx, POST, 3000)
    var page = v.page
    var navs = navCounter(page)
    var cachedFooter = v.footer
    // reading: a post open, scrolled down the list
    var opened = fx.lists.stale.concat(fx.recent).find((d, i) => i > 25 && d['content:encoded']).href
    await openPost(page, opened)
    await page.evaluate(() => scrollTo(0, 1500))
    await sleep(200)
    var before = await anchorOf(page)
    // the signal comes back, but the request already sent stays hung, as on a phone
    S.set('data', 'normal')
    var freshMs = await waitFresh(page, 30e3)
    await sleep(500)
    var after = before && await anchorOf(page, before.href)
    var s = await look(page)
    var stillOpen = await page.evaluate(h => !!Array.from(document.querySelectorAll('.item.active')).find(n => n.__data__.href == h), opened)
    row('recover: hang, then signal returns — fresh posts appear without a reload', {freshMs, reloads: navs.n, cachedFooter, footer: s.footer, before, after, items: s.items},
      {staleFirst: !v.fresh && v.items > 0, saysCached: /cached/.test(cachedFooter), endsFresh: freshMs != null, noReload: navs.n == 0,
        saysFresh: /fresh/.test(s.footer) && !/cached/.test(s.footer), moreItems: s.items > v.items,
        scrollKept: !!(after && Math.abs(after.top - before.top) <= 2), readKept: await isRead(page, opened), postStillOpen: stillOpen,
        rareFirstAfterMerge: await rareFirstOn(page)})
    await ctx.close()
  })

  test('recover: flapping connection', async () => {
    var ctx = await context()
    await prime(ctx)
    var cycle = [['hang', 4000], ['down', 2000], ['normal', 2000]]
    var stop = false
    ;(async () => { for (var i = 0; !stop; i++){ var [m, ms] = cycle[i % 3]; S.set('data', m); await sleep(ms) } })()
    var v = await visit(ctx, POST, 1500)
    var navs = navCounter(v.page)
    var freshMs = await waitFresh(v.page, 45e3)
    stop = true
    S.set('data', 'normal')
    await sleep(3000)
    var s = await look(v.page)
    var hits = hitsOf()
    row('recover: flapping connection — ends fresh, no reload, no hammering', {freshMs, reloads: navs.n, hits, footer: s.footer},
      {endsFresh: freshMs != null, noReload: navs.n == 0, fewRequests: hits < 25, saysFresh: /fresh/.test(s.footer) && !/checking/.test(s.footer), staysFresh: s.fresh})
    await ctx.close()
  })

  test('recover: online event retries at once', async () => {
    var ctx = await context()
    await prime(ctx)
    S.set('data', 'down')
    var v = await visit(ctx, POST, 9000)
    var offFooter = v.footer
    S.set('data', 'normal')
    await v.page.evaluate(() => window.dispatchEvent(new Event('online')))
    var freshMs = await waitFresh(v.page, 5000)
    row('recover: down, then online — fresh at once', {offFooter, freshMs},
      {saysOffline: /cached/.test(offFooter) && /offline/.test(offFooter), freshOnOnline: freshMs != null && freshMs < 2000})
    await ctx.close()
  })

  test('recover: no retries while hidden, one on becoming visible', async () => {
    var ctx = await context()
    await prime(ctx)
    S.set('data', 'hang')
    var v = await visit(ctx, POST, 1500)
    await setHidden(v.page, true)
    S.set('data', 'down')
    var h0 = hitsOf()
    await sleep(16e3)
    var hiddenHits = hitsOf() - h0
    var hiddenFresh = await hasMarker(v.page)
    S.set('data', 'normal')
    await setHidden(v.page, false)
    var freshMs = await waitFresh(v.page, 5000)
    row('recover: hidden tab waits, visible tab refreshes', {hiddenHits, freshMs},
      {quietWhileHidden: hiddenHits == 0 && !hiddenFresh, freshOnVisible: freshMs != null && freshMs < 2000})
    await ctx.close()
  })

  // Adam's phone, 2027-01-01: loaded at 10:23 with the 09:24 run's list, the 10:24 run wrote a new
  // one at 10:26, and coming back to the tab at 10:28 asked for nothing (under STALE_MS)
  test('recover: back on the tab after the hourly run wrote a new list', async () => {
    var ctx = await context()
    await prime(ctx)
    S.state.list = 'stale'    // the server's answer, written 3h ago: the next run has written since
    var v = await visit(ctx, POST, 2500)
    var fresh0 = await hasMarker(v.page)
    S.state.list = 'fresh'
    await setHidden(v.page, true)
    await setHidden(v.page, false)
    var freshMs = await waitFresh(v.page, 5000)
    row('recover: back on the tab a few minutes after an hourly run — its new posts show', {freshMs, footer: (await look(v.page)).footer},
      {staleServerFirst: !fresh0 && /fresh/.test(v.footer), freshOnVisible: freshMs != null && freshMs < 2000})
    await ctx.close()
  })

  /* read-mark sync (see "read marks across devices" in script.js) ***********************/

  var hrefAt = i => fx.lists.fresh[i].href
  var isRead = (page, href) => page.evaluate(h => {
    var n = Array.from(document.querySelectorAll('.item')).find(n => n.__data__.href == h)
    return !!(n && n.classList.contains('read'))
  }, href)
  var openPost = (page, href) => page.evaluate(h => {
    var n = Array.from(document.querySelectorAll('.item')).find(n => n.__data__.href == h)
    n.querySelector('.post-title').dispatchEvent(new MouseEvent('click', {bubbles: true}))
  }, href)
  var queueOf = page => page.evaluate(() => JSON.parse(localStorage.getItem('rss-sync-queue') || '{}'))

  test('sync: signed out', async () => {
    var ctx = await context()
    await prime(ctx, POST, 'fresh')
    var page = await ctx.newPage()
    var errors = []
    // net::ERR_FAILED is context() aborting everything off localhost (the blog's google fonts)
    page.on('console', m => { if (m.type() == 'error' && !/net::ERR_FAILED/.test(m.text())) errors.push(m.text()) })
    page.on('pageerror', e => errors.push(e.message))
    await page.goto(POST, {waitUntil: 'load'})
    await sleep(2500)
    await openPost(page, hrefAt(2))
    await sleep(2500)
    var afterOpen = S.state.sync.log.slice()
    // a reload in the same tab doesn't ask again
    await page.reload({waitUntil: 'load'})
    await sleep(2500)
    var s = await look(page)
    var prompt = await page.evaluate(() => /sign|log.?in|sync/i.test(document.querySelector('.rss-status').textContent) || !!document.querySelector('a[href*="/auth/"], button'))
    var queue = await queueOf(page)
    var readLocally = await isRead(page, hrefAt(2))
    row('sync: signed out — one 401, then nothing, no prompt', {requests: S.state.sync.log, afterOpen, errors, footer: s.footer},
      {oneGet: afterOpen.length == 1 && afterOpen[0] == 'GET', noneAfterReload: S.state.sync.log.length == 1, noPrompt: !prompt,
        noQueue: !Object.keys(queue).length, readLocally, onlyThe401: errors.length <= 1 && errors.every(e => /401/.test(e))})
    await ctx.close()
  })

  test('sync: signed in, marks merge both ways', async () => {
    var ctx = await context()
    await prime(ctx, POST, 'fresh')
    // a mark only this device has, and one only the server has
    var page = await ctx.newPage()
    await page.goto(STANDALONE, {waitUntil: 'load'})
    var early = new Date(Date.now() - 2*864e5).toISOString()
    await page.evaluate(([h, t]) => localStorage.setItem(h, t), [hrefAt(5), early])
    await page.close()
    S.reset()
    S.state.sync.mode = 'signedin'
    S.state.sync.marks = {[hrefAt(3)]: early}
    var v = await visit(ctx, POST, 3000)
    var pulled = await isRead(v.page, hrefAt(3))
    var pushed = S.state.sync.marks[hrefAt(5)] == early
    var footer = v.footer
    await openPost(v.page, hrefAt(7))
    await sleep(3000)
    var opened = !!S.state.sync.marks[hrefAt(7)]
    var queue = await queueOf(v.page)
    row('sync: signed in — server marks show, local marks and new opens go up', {requests: S.state.sync.log, footer, marks: Object.keys(S.state.sync.marks).length},
      {pulled, pushed, opened, queueEmpty: !Object.keys(queue).length, saysSynced: /synced/.test(footer), firstPaint: v.firstItem != null && v.firstItem < 1500})
    await ctx.close()
  })

  test('sync: a tab left open picks up marks from other devices on coming back', async () => {
    var ctx = await context()
    await prime(ctx, POST, 'fresh')
    S.state.sync.mode = 'signedin'
    var v = await visit(ctx, POST, 2500)
    var page = v.page
    await setHidden(page, true)
    // read on the phone meanwhile
    S.state.sync.marks[hrefAt(13)] = new Date().toISOString()
    var gets = () => S.state.sync.log.filter(d => d == 'GET').length
    var g0 = gets()
    // back within a minute: no second pull
    await setHidden(page, false)
    await sleep(800)
    var soon = gets() - g0
    await setHidden(page, true)
    await page.evaluate(() => { sync.at -= 61e3 })
    await setHidden(page, false)
    await sleep(1500)
    row('sync: a tab left open picks up marks from other devices on coming back', {soon, gets: gets() - g0, requests: S.state.sync.log},
      {notWithinAMinute: soon == 0, pulledOnReturn: gets() - g0 == 1, marked: await isRead(page, hrefAt(13))})
    await ctx.close()
  })

  test('sync: offline opens queue and flush later', async () => {
    var ctx = await context()
    await prime(ctx, POST, 'fresh')
    S.state.sync.mode = 'signedin'
    var v = await visit(ctx, POST, 2500)
    var page = v.page
    await ctx.setOffline(true)
    await openPost(page, hrefAt(9))
    await sleep(2500)
    var queued = !!(await queueOf(page))[hrefAt(9)]
    var notYet = !S.state.sync.marks[hrefAt(9)]
    var offFooter = await page.textContent('.rss-status span')
    await ctx.setOffline(false)
    await sleep(2500)
    var onOnline = !!S.state.sync.marks[hrefAt(9)]
    var onFooter = await page.textContent('.rss-status span')
    // queued with no signal, tab closed, sent by the next load
    await ctx.setOffline(true)
    await openPost(page, hrefAt(11))
    await sleep(500)
    await page.close()
    await ctx.setOffline(false)
    var w = await visit(ctx, POST, 3000)
    var nextLoad = !!S.state.sync.marks[hrefAt(11)]
    var queueAfter = await queueOf(w.page)
    row('sync: offline open queues, flushes on online and on the next load', {offFooter, onFooter, requests: S.state.sync.log},
      {queued, notYet, onOnline, nextLoad, queueEmpty: !Object.keys(queueAfter).length, saysToSync: /1 to sync/.test(offFooter), saysSynced: /synced/.test(onFooter)})
    await ctx.close()
  })

  test('sync: hung endpoint', async () => {
    var ctx = await context()
    await prime(ctx, POST, 'fresh')
    S.state.sync.mode = 'hang'
    var v = await visit(ctx, POST, 2500)
    await openPost(v.page, hrefAt(4))
    await sleep(500)
    var marked = await isRead(v.page, hrefAt(4))
    var stored = await v.page.evaluate(h => !!localStorage.getItem(h), hrefAt(4))
    row('sync: hung endpoint — page paints and marks locally', {firstItem: v.firstItem, footer: v.footer, requests: S.state.sync.log},
      {paintsBy1500: v.firstItem != null && v.firstItem < 1500, marked, stored, oneRequest: S.state.sync.log.length == 1, noSynced: !/synced/.test(v.footer)})
    await ctx.close()
  })

  /* reading log (see "reading log" in script.js) ***************************************/

  var logQueueOf = page => page.evaluate(() => JSON.parse(localStorage.getItem('rss-log-queue') || '[]'))
  var logPosts = () => S.state.sync.log.filter(d => d.startsWith('LOG')).length
  var uniqueIds = () => new Set(S.state.sync.events.map(e => e.id)).size
  // open a post whose body is three screens tall, read 2/3 of the way down it for ~2s, collapse it
  async function readPost(page, href){
    await openPost(page, href)
    var h = await page.evaluate(h => {
      var n = Array.from(document.querySelectorAll('.item')).find(n => n.__data__.href == h)
      var c = n.querySelector('.content')
      c.style.minHeight = 3*innerHeight + 'px'
      scrollTo(0, scrollY + c.getBoundingClientRect().top)
      return innerHeight
    }, href)
    await sleep(400)
    // the bottom of the screen at 2/3 of the body
    await page.evaluate(h => scrollBy(0, h), h)
    await sleep(1800)
    await openPost(page, href)
  }

  test('log: signed out', async () => {
    var ctx = await context()
    await prime(ctx, POST, 'fresh')
    var page = await ctx.newPage()
    await page.goto(POST, {waitUntil: 'load'})
    await sleep(2500)
    await readPost(page, hrefAt(2))
    await openPost(page, hrefAt(6))
    await sleep(2000)
    var queue = await logQueueOf(page)
    await page.close()
    await sleep(500)
    row('log: signed out — nothing logged, no log requests', {requests: S.state.sync.log, queued: queue.length},
      {noLogRequests: logPosts() == 0, onlyTheGet: S.state.sync.log.length == 1, nothingQueued: !queue.length, noEvents: !S.state.sync.events.length})
    await ctx.close()
  })

  test('log: signed in, open scroll close', async () => {
    var ctx = await context()
    await prime(ctx, POST, 'fresh')
    S.state.sync.mode = 'signedin'
    var v = await visit(ctx, POST, 2500)
    await readPost(v.page, hrefAt(5))
    await sleep(2500)
    var e = S.state.sync.events[0] || {}
    var queue = await logQueueOf(v.page)
    row('log: signed in — open, scroll, close sends one event', {event: e, requests: S.state.sync.log},
      {oneEvent: S.state.sync.events.length == 1, href: e.href == hrefAt(5), feed: e.feed == fx.lists.fresh[5].feedName,
        title: typeof e.title == 'string' && e.title.length > 0 && e.title.length <= 120, at: !isNaN(Date.parse(e.at)), id: !!e.id,
        maxScroll: e.maxScroll > 0.55 && e.maxScroll < 0.8, seconds: e.seconds >= 2 && e.seconds <= 4, device: e.device == 'desktop',
        queueEmpty: !queue.length, firstPaint: v.firstItem != null && v.firstItem < 1500})
    await ctx.close()
  })

  test('log: offline queues, then flushes', async () => {
    var ctx = await context()
    await prime(ctx, POST, 'fresh')
    S.state.sync.mode = 'signedin'
    var v = await visit(ctx, POST, 2500)
    await ctx.setOffline(true)
    await readPost(v.page, hrefAt(8))
    await sleep(2500)
    var queued = (await logQueueOf(v.page)).length
    var notYet = S.state.sync.events.length
    var offFooter = await v.page.textContent('.rss-status span')
    await ctx.setOffline(false)
    await sleep(2500)
    var queueAfter = (await logQueueOf(v.page)).length
    row('log: offline — queued, sent on online', {queued, notYet, offFooter, events: S.state.sync.events.length, requests: S.state.sync.log},
      {queued: queued == 1, notYet: notYet == 0, sent: S.state.sync.events.length == 1 && S.state.sync.events[0].href == hrefAt(8), queueEmpty: !queueAfter,
        countsIt: /to sync/.test(offFooter)})
    await ctx.close()
  })

  test('log: retry after a lost answer', async () => {
    var ctx = await context()
    await prime(ctx, POST, 'fresh')
    S.state.sync.mode = 'signedin'
    S.state.sync.dropLog = 1
    var v = await visit(ctx, POST, 2500)
    await readPost(v.page, hrefAt(10))
    await sleep(2500)
    var stillQueued = (await logQueueOf(v.page)).length
    await v.page.evaluate(() => dispatchEvent(new Event('online')))
    await sleep(2500)
    var queueAfter = (await logQueueOf(v.page)).length
    row('log: retry — the same event again, never a second one', {received: S.state.sync.events.length, unique: uniqueIds(), stillQueued, requests: S.state.sync.log},
      {resent: S.state.sync.events.length == 2, sameId: uniqueIds() == 1, keptUntilAnswered: stillQueued == 1, queueEmpty: !queueAfter})
    await ctx.close()
  })

  // the 30-day sign-in lapses on a device that has synced: what was waiting to go up is kept,
  // the tab doesn't switch sync off, and it all goes up once signed in again
  test('sync: a lapsed sign-in keeps the queue and the log', async () => {
    var ctx = await context()
    await prime(ctx, POST, 'fresh')
    S.state.sync.mode = 'signedin'
    var v = await visit(ctx, POST, 2500)
    var page = v.page
    await readPost(page, hrefAt(2))
    await sleep(2500)
    await ctx.setOffline(true)
    for (var i of [4, 6, 8]) await readPost(page, hrefAt(i))
    await sleep(500)
    var queued = {marks: Object.keys(await queueOf(page)).length, log: (await logQueueOf(page)).length}
    S.state.sync.mode = 'signedout'
    await ctx.setOffline(false)
    await sleep(2500)
    var lapsed = {marks: Object.keys(await queueOf(page)).length, log: (await logQueueOf(page)).length,
      off: await page.evaluate(() => sessionStorage.getItem('rss-sync-off')), footer: await page.textContent('.rss-status span')}
    S.state.sync.mode = 'signedin'
    await page.reload({waitUntil: 'load'})
    await sleep(3000)
    var after = {marks: Object.keys(await queueOf(page)).length, log: (await logQueueOf(page)).length}
    row('sync: a lapsed sign-in keeps the queue and the log, sent once signed in again', {queued, lapsed, after, events: S.state.sync.events.length, requests: S.state.sync.log},
      {queued: queued.marks == 3 && queued.log == 3, kept: lapsed.marks == 3 && lapsed.log == 3, notOff: !lapsed.off, saysSignedOut: /signed out, 6 to sync/.test(lapsed.footer),
        marksSent: [2, 4, 6, 8].every(i => S.state.sync.marks[hrefAt(i)]), logSent: uniqueIds() == 4, queuesEmpty: !after.marks && !after.log})
    await ctx.close()
  })

  for (var [name, fn] of rows) if (!only || name.includes(only)) await fn().catch(e => { failed++; console.log('FAIL ' + name + ' threw ' + e.message) })

  await browser.close()
  S.stop()
  console.log(failed ? `\n${failed} failed` : '\nall ok')
  if (process.env.RESULTS) fs.writeFileSync(process.env.RESULTS, JSON.stringify(results, null, 2))
  process.exitCode = failed ? 1 : 0
}

main().catch(e => { console.error(e); process.exitCode = 1 })
