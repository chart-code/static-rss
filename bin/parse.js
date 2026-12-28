var fs = require('fs')
var util = require('./util.js')
var fulltext = require('./fulltext.js')
var {rewriteEmbeds} = require('./embeds.js')

var sanitize = require('sanitize-filename')

var longpostdir = __dirname + '/../public/generated/longposts/'
util.mkdir(longpostdir)

var Parser = require('rss-parser')
var parser = new Parser()

// drop newsletter sponsor blocks: a short label-like element matching a marker,
// plus following siblings until the next heading/hr (capped so a bad match can't eat a post)
var sponsorRegex = /^(a word from our sponsors?|together with|presented by|sponsored by|in partnership with|todays? (newsletter|issue|edition) is (sponsored|presented))\b/i
function stripSponsors(d){
  var str = 'content:encoded' in d ? 'content:encoded' : 'content'
  var html = d[str]
  // cheap strict pre-check so we only pay for jsdom when a sponsor LABEL is present
  if (!html || html.length > 120000 || !/>\s*(a word from our sponsors?|together with\b|presented by\b|sponsored by\b|in partnership with\b)/i.test(html)) return
  try {
    var {JSDOM, VirtualConsole} = require('jsdom')
    var dom = new JSDOM('<body>' + html, {virtualConsole: new VirtualConsole()})
    var doc = dom.window.document
    var removed = 0
    doc.body.querySelectorAll('*').forEach(el => {
      if (!el.isConnected) return
      var own = el.textContent.replace(/\s+/g, ' ').trim()
      if (own.length > 60 || !sponsorRegex.test(own)) return
      var chunk = [el], n = el.nextElementSibling
      while (n && removed < 4000 && !/^(h1|h2|h3|h4|h5|h6|hr)$/i.test(n.tagName)){
        chunk.push(n)
        removed += n.textContent.length
        n = n.nextElementSibling
      }
      if (removed < 4000) chunk.forEach(c => c.remove())
    })
    if (removed){
      d[str] = doc.body.innerHTML
      console.log('SPONSOR stripped', removed, 'chars:', d.href)
    }
    dom.window.close()
  } catch (e){}
}

var authorOf = d => {
  var a = d['dc:creator'] || d.creator || d.author
  if (a && typeof a == 'object') a = a.name || a['#text']
  return typeof a == 'string' ? a.trim() : ''
}

var str = d => typeof d == 'string' ? d : ''
var hasPodcastUrl = d => /podcast/i.test(str(d.href))
var titledPodcast = d => /\bpodcast:\s/i.test(str(d.title))
var podcastFilters = {
  'The City': d => /^\s*listen\b/i.test(str(d.title)) || hasPodcastUrl(d),
  'Streetsblog NYC': d => titledPodcast(d) || hasPodcastUrl(d),
  // not a bare /^listen/ here: propublica runs investigations like "Listen to 911 Calls ..."
  'ProPublica Articles and Investigations': d => titledPodcast(d) || hasPodcastUrl(d),
}

async function main(){
  var items = []

  for (path of util.filesIn(__dirname + '/cache/xml/', '.xml')){
    var feedName = path.split('/').slice(-1)[0].replace('.xml', '')

    try {
      var xmlStr = fs.readFileSync(path, 'utf8')
        .replace(/&(?!amp;|lt;|gt;|quot;|apos;|#)/g, '&amp;')
        .replace(/<(?!\/?[a-zA-Z!?\[])/g, '&lt;')
      var feed = await parser.parseString(xmlStr)

      feed.items.forEach((d, i) => {
        d.feedName = feedName
        d.feedIndex = i
        if (d.title && typeof d.title !== 'string') d.title = d.title._ || d.title.toString()
        d.href = d.guid && d.guid.includes && d.guid.includes('//') ? d.guid : d.link
        // ParentData rewrites one page every week under one guid and link, so its weekly issues
        // shared a row, a read mark and the first issue's article (fulltext.js and the long post
        // file go by href). Each issue is its own post from 2026-12-28 on; the three already in
        // the month keep the shared href rather than turning up twice
        if (/parentdata\.org\/grown-ups\/latest\/?$/.test(d.link) && d.isoDate > '2026-12-28') d.href += '#' + d.isoDate.slice(0, 10)

        // trim feeds and delete unused properties
        delete d['content:encodedSnippet']
        delete d['content:contentSnippet']
        if (d['content:encoded']) delete d.content

        // relative links and images point at the publisher, not at us; substack's script-filled
        // embeds (tweets, videos, linked posts) become plain html (bin/embeds.js)
        var base = util.baseUrlOf(d.link || d.href, feed.link)
        ;['content:encoded', 'content', 'summary'].forEach(k => {
          if (d[k]) d[k] = util.absolutizeHtml(rewriteEmbeds(d[k], base), base)
        })


        items.push(d)
      })
    } catch (e){ console.log(feedName, '////', ('' + e).split('\n')[0]) }
  }

  items = items
    .filter(d => {
      if (!d['content:encoded']) return true

      var paywallStr = '              Read more'
      var isPaywall = d['content:encoded'].includes(paywallStr)

      if (isPaywall) console.log('PAYWALL', d.href)
      return !isPaywall
    }) 
    .filter(d => {
      return !d['content:encoded'] || !d['content:encoded'].includes('Listen to more mind-expanding audio on')
    })
    // sponcon the publisher tagged as such: westsiderag files ads under a SPONSORED /
    // 'sponsored post' / 'sponsored story' category. The body label varies ("SPONSORED: " in
    // the title, a <strong>Sponsored Content</strong> line), the category doesn't.
    .filter(d => {
      var cats = Array.isArray(d.categories) ? d.categories : []
      if (!cats.some(c => typeof c == 'string' && /^\s*sponsor/i.test(c))) return true
      console.log('SPONSORED', d.feedName, '//', d.href)
      return false
    })
    // podcast episodes from feeds worth reading but not listening to. Keyed by feed name, so
    // renaming one of these in the sheet turns its filter off. A news story that merely mentions
    // a podcast is kept: only a /podcast url, a LISTEN: headline or an "X Podcast:" title counts.
    .filter(d => {
      var isPodcast = podcastFilters[d.feedName]
      if (!isPodcast || !isPodcast(d)) return true
      console.log('PODCAST', d.feedName, '//', d.href)
      return false
    })

  items = await fulltext.addFullText(items)
  items.forEach(stripSponsors)

  // feeds that mix real writing with stubs: house of strauss posts a couple of lines for each
  // podcast/video episode. Runs after addFullText, so a feed that only summarises in rss keeps
  // its fetched article text. Measured on the text, not the html.
  // The Diff's paid posts come through as their subtitle alone ("Plus! Models; Benchmarks;
  // $1.4tr") and the article behind them is paywalled, so fulltext can't rescue them; its free
  // posts run thousands of characters. House Of Strauss posts two lines per podcast episode.
  var minChars = {'House Of Strauss': 1000, 'The Diff': 500}
  items = items.filter(d => {
    var min = minChars[d.feedName]
    if (!min) return true
    var text = (str(d['content:encoded']) || str(d.content)).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
    if (text.length >= min) return true
    console.log('SHORT', text.length, 'chars:', d.href)
    return false
  })

  // Multi-author blogs (crooked timber, the city) don't repeat the byline in the post body, so
  // the reader can't tell who wrote it. Counts per feed accumulate in a cache file. A feed with a
  // regular writer (scott alexander on acx, bruce schneier) only gets a byline on the exceptions:
  // naming the usual author on every post is noise. Runs after addFullText, since the fetched
  // article often carries the name the feed omitted.
  var authorsPath = __dirname + '/cache/feed-authors.json'
  var feedAuthors = {}
  try { feedAuthors = JSON.parse(fs.readFileSync(authorsPath, 'utf8')) } catch (e){}
  // the first version of this stored a plain list of names
  Object.keys(feedAuthors).forEach(f => {
    if (!Array.isArray(feedAuthors[f])) return
    feedAuthors[f] = Object.fromEntries(feedAuthors[f].map(a => [a, 1]))
  })

  items.forEach(d => {
    var author = authorOf(d)
    if (!author) return
    var counts = feedAuthors[d.feedName] = feedAuthors[d.feedName] || {}
    counts[author] = (counts[author] || 0) + 1
  })
  fs.writeFileSync(authorsPath, JSON.stringify(feedAuthors, null, 2))

  // 'B. Schneier' is 'Bruce Schneier' with a shorter first name, not a guest post
  var lastName = a => a.toLowerCase().replace(/[^a-z ]/g, '').trim().split(' ').slice(-1)[0]
  var samePerson = (a, b) => a == b || (!!a && !!b && lastName(a) == lastName(b))

  function regularAuthor(feed){
    var counts = feedAuthors[feed] || {}
    var names = Object.keys(counts)
    var total = names.reduce((sum, a) => sum + counts[a], 0)
    if (total < 4) return ''
    var top = names.sort((a, b) => counts[b] - counts[a])[0]
    return counts[top]/total >= .6 ? top : ''
  }

  items.forEach(d => {
    var author = authorOf(d)
    if (!author) return
    var names = Object.keys(feedAuthors[d.feedName] || {})
    if (names.length < 2) return
    if (samePerson(author, regularAuthor(d.feedName))) return
    var shown = str(d.title) + ' ' + str(d['content:encoded']) + ' ' + str(d.content)
    if (!shown.includes(author)) d.byline = author
  })

  // long posts are saved to their own file and fetched on click. Only a changed one is written:
  // rewriting all ~800 (70 MB) every hour gave each a new ETag, so the reader's worker fetched a
  // post opened before whole again, rather than a 304, every time it was opened
  items.forEach(d => {
    'content content:encoded'.split(' ').forEach(str => {
      if (d[str] && d[str].length > 40000){
        // a '#' in the name would end the file's url there
        d.longPost = sanitize(d.href || d.title).replace(/#/g, '-').slice(-150)
        var path = longpostdir + d.longPost + '.json', json = JSON.stringify([{html: d[str]}])
        if (!fs.existsSync(path) || fs.readFileSync(path, 'utf8') != json) fs.writeFileSync(path, json)
        d[str] = ''
      }
    })
  })

  util.saveItems(items)
}
main()

