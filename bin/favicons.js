var fs = require('fs')
var fetch = require('node-fetch')
var {JSDOM, VirtualConsole} = require('jsdom')
var util = require('./util.js')

var UA = 'static-rss/1.0 (+https://roadtolarissa.com/static-rss)'

// an icon the page can show: http(s) with a host, or a data: url with something in it. The old
// lookup kept a site's 'data:;base64,=' placeholder, relative srcs (which the page resolved
// against roadtolarissa.com: 404s) and protocol-relative ones glued onto the domain
// ('https://x.tumblr.com//assets.tumblr.com/...'); an entry holding one is looked up again
var usable = src => /^https?:\/\/[^/]+(\/(?!\/)|$)/.test(src) || (/^data:/.test(src) && !/^data:[^,]*,=?$/.test(src))

async function main(){
  var outpath = __dirname + '/../public/generated/favicons.json'
  var favicons = []
  try {
    favicons = JSON.parse(fs.readFileSync(outpath, 'utf8'))
  } catch(e){}

  var name2favicon = Object.fromEntries(favicons.map(d => [d.feedName, d.favicon]))

  // one href per feed, the first one seen. Streamed a year at a time: loading the whole
  // ~100 MB corpus for this was the other way to OOM a 2 GB box.
  var firstHref = new Map()
  util.eachItem(d => {
    if (!firstHref.has(d.feedName)) firstHref.set(d.feedName, d.href)
  })
  var domains = [...firstHref].map(([feedName, href]) => ({feedName, href}))

  var newCount = 0
  var cachedCount = 0
  var errorCount = 0

  for (d of domains){
    d.domain = util.hostname(d.href)

    var m = name2favicon[d.feedName]
    if (m && m.icons && m.icons.length && m.icons.every(i => usable(i.src))){
      d.favicon = m
      cachedCount++
    } else {
      try{
        d.favicon = await getFavicon(d.href)
        newCount++
      } catch(e){
        errorCount++
        d.favicon = {domain: d.domain, icons: []}
      }
    }

    if (d.domain == 'gettingsimple.com') d.favicon = {}
  }

  console.log(`favicons: ${cachedCount} cached, ${newCount} new, ${errorCount} errors`)
  util.writeAtomic(outpath, JSON.stringify(domains, null, 2))
}
main()

// the site's front page, not the post: a post from years ago is often gone. Its <link rel~=icon>s
// (rel='Shortcut Icon' too), resolved against the page they're on, else its /favicon.ico if
// that is an image (favicongrabber.com, the old fallback, answers 502)
async function getFavicon(url) {
  var domain = util.hostname(url)
  var opts = {headers: {'User-Agent': UA}, timeout: 5000}
  var res = await fetch(new URL('/', url).href, opts)
  var dom = new JSDOM(await res.text(), {url: res.url, virtualConsole: new VirtualConsole()})
  var favicon = {domain, icons: []}
  dom.window.document.querySelectorAll("link[rel~='icon']").forEach(el => {
    if (!usable(el.href)) return
    var sizes = el.getAttribute('sizes') ?? undefined
    favicon.icons.push({src: el.href, sizes})
  })
  dom.window.close()
  if (!favicon.icons.length){
    var ico = await fetch(new URL('/favicon.ico', res.url).href, opts)
    await ico.arrayBuffer()
    if (ico.ok && /^image\//.test(ico.headers.get('content-type'))) favicon.icons.push({src: ico.url})
  }
  return favicon
}
