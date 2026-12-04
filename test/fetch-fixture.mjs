// Offline web.fetch checks through a fake public-only HTTP broker.
import { services } from '../module/index.js'
import { cacheBytes, cacheSize, clearCache } from '../module/lib/fetch.js'

let checks = 0
let failures = 0
function check(label, condition, detail = '') {
  checks += 1
  if (condition) {
    console.log(`ok   ${label}`)
  } else {
    failures += 1
    console.log(`FAIL ${label}${detail === '' ? '' : ` — ${detail}`}`)
  }
}

async function errorOf(fn) {
  try {
    await fn()
    return '(no error)'
  } catch (error) {
    return error.message
  }
}

const call = (ctx, name, args) => services.tools(ctx).call(name, args)

function refusalFor(url) {
  const host = new URL(url).hostname
  return ['127.0.0.1', '[::1]', 'localhost'].includes(host)
    ? 'loopback is outside the granted patterns' : undefined
}

/** Fake host broker: enforces the grant, records each request, routes by URL. */
function broker(route = () => ({ status: 200, headers: { 'content-type': 'text/html' }, body: '<html><body><p>public page</p></body></html>' })) {
  const requests = []
  const ctx = {
    net: {
      async request(request) {
        const refusal = refusalFor(request.url)
        if (refusal !== undefined) throw new Error(refusal)
        requests.push(request)
        return { status: 200, headers: {}, body: '', truncated: false, ...route(request.url) }
      },
    },
  }
  return { ctx, requests }
}

const html = (body) => ({ status: 200, headers: { 'content-type': 'text/html' }, body })

for (const url of ['http://127.0.0.1:35545/x', 'http://127.0.0.1:8888/x', 'http://[::1]:8888/x']) {
  const { ctx, requests } = broker()
  const refused = await errorOf(() => call(ctx, 'web.fetch', { url }))
  check('web.fetch refuses loopback before making a request',
    refused.startsWith('web.fetch: url must point to a public host') && requests.length === 0, refused)
}

// --- cache ----------------------------------------------------------------

clearCache()
{
  const page = `<html><head><title>Page</title></head><body><p>${'body text '.repeat(40)}</p></body></html>`
  const { ctx, requests } = broker(() => html(page))
  const first = await call(ctx, 'web.fetch', { url: 'https://a.test/p#section' })
  const second = await call(ctx, 'web.fetch', { url: 'https://a.test/p' })
  check('a fragment is stripped, so #section and the bare URL share one entry',
    requests.length === 1 && cacheSize() === 1, `${requests.length} requests, ${cacheSize()} entries`)
  check('the fragment never reaches the broker', !(requests[0]?.url ?? '').includes('#'), requests[0]?.url)
  check('the repeat is answered from cache', second.includes('cached: yes'), second.split('\n')[1])
  check('the two answers differ only in the cached flag',
    second.replace('cached: yes', 'cached: no') === first)

  const slice = await call(ctx, 'web.fetch', { url: 'https://a.test/p', offset: 2, maxChars: 1000 })
  check('offset and maxChars are not part of the key (paging costs no request)',
    requests.length === 1, `${requests.length} requests`)
  check('the slice is served from the same cached page', slice.includes('cached: yes'), slice.split('\n')[1])
  // The page is ~399 chars, so `maxChars: 1000` is deliberately not filled: the
  // footer must show the whole-document size and stop at the real end.
  check('the slice keeps the whole-document size in the footer', /· \d+ chars · showing 2–\d+ ·/.test(slice), slice.split('\n')[1])
}

clearCache()
{
  const huge = `<html><body><p>${'y'.repeat(2_200_000)}</p></body></html>`
  const { ctx, requests } = broker(() => html(huge))
  await call(ctx, 'web.fetch', { url: 'https://a.test/big-1' })
  check('one large page is cached', cacheSize() === 1, `${cacheSize()}`)
  await call(ctx, 'web.fetch', { url: 'https://a.test/big-2' })
  check('the byte cap evicts by weight, not by entry count', cacheSize() === 1, `${cacheSize()}`)
  check('cached text stays inside the 8 MiB budget', cacheBytes() <= 8 * 1024 * 1024, `${cacheBytes()}`)
  await call(ctx, 'web.fetch', { url: 'https://a.test/big-1' })
  check('the evicted page is fetched again', requests.length === 3, `${requests.length}`)
  check('the cache is keyed by URL, so the other page is still there', cacheSize() === 1)
}

console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILURE(S)`} — ${checks} checks`)
process.exit(failures === 0 ? 0 : 1)
