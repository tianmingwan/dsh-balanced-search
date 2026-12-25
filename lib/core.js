// lib/core.js — shared provider pool and Balancer for every runtime surface.
//
// Pure ESM, zero npm dependencies (Node globals: fetch, AbortController, URL).
// Runs in both DeepSeek Harness (Node >= 20) and OpenCode's server runtime.
//
// Key resolution NEVER hardcodes credentials in source. Callers pass an env-like
// object (process.env merged with an optional local env file, or explicit
// per-plugin `options.keys` supplied by the host config).

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const TIME_RANGES = ['day', 'week', 'month', 'year']
const DAYS_BY_RANGE = { day: 1, week: 7, month: 30, year: 365 }
const KEENABLE_REL = { day: '1d', week: '7d', month: '1mo', year: '1y' }
/** Firecrawl expresses recency as Google's `tbs` relative-window codes. */
const FIRECRAWL_TBS = { day: 'qdr:d', week: 'qdr:w', month: 'qdr:m', year: 'qdr:y' }

/**
 * Per-request timeouts, split by capability and deliberately NOT shared.
 *
 * dsh's own tool layer allows a search far longer than a fetch
 * (`searchTimeoutMs` 60000 vs the 30000 fetch default), and the vendors differ
 * the same way: a search is a single fast index query, while an extraction
 * (Tavily's advanced extract in particular) has a server-side 30s budget of its
 * own. A 45s fetch budget therefore lets the Balancer fail over to a second
 * vendor instead of dying on the first one's timeout.
 */
const SEARCH_TIMEOUT_MS = 20_000
const FETCH_TIMEOUT_MS = 45_000

const NO_KEY_MESSAGE =
  '未配置任何搜索 API key（请设置 KEENABLE_API_KEY / EXA_API_KEY / TAVILY_API_KEY / FIRECRAWL_API_KEY / ANYSEARCH_API_KEY / TINYFISH_API_KEY）'

/** Provider id registered into the `ctx.web` seam; the `web` row pins this value. */
const WEB_PROVIDER_ID = 'balanced'

/**
 * Body cap applied to seam fetches.
 *
 * The seam's `WebFetchRequest` carries only `url` — no `maxChars`/`live`
 * (those are deployment policy there), so this fixed cap IS the deployment
 * policy. 100_000 matches what dsh's shipped HTTP fetch provider hands the tool
 * layer, so a takeover does not silently shorten fetched pages. It is passed to
 * the vendors that accept one AND enforced locally on the way back, so
 * `truncated` reports what was actually cut.
 */
const WEB_FETCH_MAX_CHARS = 100_000

/**
 * A vendor call that failed.
 *
 * `kind` classifies *why*, because the Balancer treats the classes differently:
 * a wrong key or a spent quota must park that vendor for a while (retrying a
 * free plan that is out of credits just burns latency on every rotation),
 * while a plain 5xx or a timeout should be retried on the next call.
 */
class ProviderError extends Error {
  /** @param {'generic'|'auth'|'quota'|'rate'} [kind] */
  constructor(message, kind = 'generic') {
    super(message)
    this.kind = kind
  }
}

function json(value) {
  return JSON.stringify(value, null, 2)
}

function isoDaysAgo(days) {
  return new Date(Date.now() - days * 86_400_000).toISOString().replace(/\.\d{3}Z$/, '.000Z')
}

/**
 * Map an HTTP status (and its body) onto a {@link ProviderError} kind.
 *
 * 429 is overloaded across the pool: for some vendors it is a rate limit, for
 * others it is a spent credit balance. Matching the body is the only portable
 * way to tell them apart, and the difference matters — a quota failure parks
 * the provider for far longer than a rate limit does.
 */
function classifyFailure(status, body) {
  if (status === 401 || status === 403) return 'auth'
  if (status === 402) return 'quota'
  if (status === 429) {
    // Rate-limit bodies talk about a rate/limit ("User rate limit exceeded",
    // "Rate limit exceeded. Limit: 30 requests per minute"); a spent balance
    // talks about funds/credits. Some quota bodies contain "exceeded" too, so
    // the rate-limit phrase has to win first.
    if (/rate[ _-]?limit/i.test(body)) return 'rate'
    return /insufficient|quota|credit|balance|allowance|payment/i.test(body) ? 'quota' : 'rate'
  }
  return 'generic'
}

/**
 * One request with its own timeout, abort wiring and error normalisation.
 *
 * The response BODY is read inside the guarded window, not handed back as a
 * `Response`: a body read that happened after `finally` had already torn this
 * timer down and removed the outer abort listener would be unbounded, and dsh's
 * tool timeout policy awaits the handler rather than abandoning it — so a
 * server that sent headers and then stalled the body would hang the whole tool
 * call instead of failing over.
 */
async function requestJson(url, options = {}) {
  const { timeoutMs = FETCH_TIMEOUT_MS, signal, ...rest } = options
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs)
  const onOuterAbort = () => controller.abort(signal?.reason)
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason)
    else signal.addEventListener('abort', onOuterAbort, { once: true })
  }
  try {
    const response = await fetch(url, { ...rest, signal: controller.signal })
    const text = await response.text()
    if (!response.ok) {
      // Keep the vendor's own words (they carry the actionable detail, e.g.
      // "Remaining funds: 0. Required funds: 0.005") but classify the failure
      // so the Balancer can decide between retrying and parking the provider.
      throw new ProviderError(
        `HTTP ${response.status}: ${text.slice(0, 200)}`,
        classifyFailure(response.status, text),
      )
    }
    try {
      return JSON.parse(text)
    } catch {
      throw new ProviderError(`响应不是合法 JSON: ${text.slice(0, 200)}`)
    }
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new ProviderError(`请求超时（${timeoutMs}ms）`)
    }
    throw error
  } finally {
    clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', onOuterAbort)
  }
}

class KeenableProvider {
  name = 'keenable'
  constructor(apiKey) {
    this.apiKey = apiKey
  }

  async search(query, maxResults, timeRange, signal, timeoutMs) {
    // `max_results` is NOT optional in practice: left out, the endpoint applies
    // its own default of 10, so an explicit 1-20 request would be silently
    // ignored (Keenable SearchRequest: 1-50, default 10).
    const body = { query, mode: 'realtime', max_results: maxResults }
    if (timeRange) body.published_after = KEENABLE_REL[timeRange]
    const data = await requestJson('https://api.keenable.ai/v1/search', {
      method: 'POST',
      headers: { 'X-API-Key': this.apiKey, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
      timeoutMs,
    })
    return (data.results || []).map((item) => ({
      title: item.title || '',
      url: item.url || '',
      content: (item.snippet || item.description || '').trim(),
      published_at: item.published_at || '',
      provider: this.name,
    }))
  }

  async fetch(url, maxChars, live, signal, timeoutMs) {
    const params = new URLSearchParams({ url })
    if (maxChars) params.set('max_chars', String(maxChars))
    if (live) params.set('live', 'true')
    const data = await requestJson(`https://api.keenable.ai/v1/fetch?${params}`, {
      headers: { 'X-API-Key': this.apiKey },
      signal,
      timeoutMs,
    })
    return {
      url: data.url || url,
      title: data.title || '',
      content: (data.content || '').trim(),
      provider: this.name,
    }
  }
}

class ExaProvider {
  name = 'exa'
  constructor(apiKey) {
    this.apiKey = apiKey
  }

  async search(query, maxResults, timeRange, signal, timeoutMs) {
    // `type: 'auto'` is Exa's own default and their documented recommendation.
    // `contents.title` is NOT a member of the current ContentsOptions (title
    // arrives on the result itself), so sending it was noise at best; the text
    // budget is trimmed to 2000 because sources are rendered as card snippets,
    // not read whole.
    const body = {
      query,
      type: 'auto',
      numResults: maxResults,
      contents: { text: { maxCharacters: 2000 } },
    }
    if (timeRange) body.startPublishedDate = isoDaysAgo(DAYS_BY_RANGE[timeRange])
    const data = await requestJson('https://api.exa.ai/search', {
      method: 'POST',
      headers: { 'x-api-key': this.apiKey, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
      timeoutMs,
    })
    return (data.results || []).map((item) => ({
      title: item.title || '',
      url: item.url || '',
      content: (item.text || '').trim(),
      published_at: item.publishedDate || '',
      provider: this.name,
    }))
  }

  async fetch(url, maxChars, live, signal, timeoutMs) {
    const body = {
      urls: [url],
      text: { maxCharacters: maxChars || 30_000 },
    }
    if (live) body.maxAgeHours = 0
    const data = await requestJson('https://api.exa.ai/contents', {
      method: 'POST',
      headers: { 'x-api-key': this.apiKey, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
      timeoutMs,
    })
    const results = data.results || []
    const item = results.find((r) => r.url === url || r.id === url) || results[0]
    if (!item) throw new ProviderError('exa 抓取无结果')
    return {
      url: item.url || url,
      title: item.title || '',
      content: (item.text || '').trim(),
      provider: this.name,
    }
  }
}

class TavilyProvider {
  name = 'tavily'
  constructor(apiKey) {
    this.apiKey = apiKey
  }

  async search(query, maxResults, timeRange, signal, timeoutMs) {
    // `search_depth: 'advanced'` costs 2 credits per call against 1 for
    // 'basic'; the Balancer spreads calls over five vendors, so one provider's
    // quota is spent roughly a fifth as fast, and the extra depth is affordable
    // and materially better for research-shaped queries.
    const body = {
      query,
      search_depth: 'advanced',
      max_results: maxResults,
    }
    if (timeRange) body.time_range = timeRange
    const data = await requestJson('https://api.tavily.com/search', {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
      timeoutMs,
    })
    return (data.results || []).map((item) => ({
      title: item.title || '',
      url: item.url || '',
      content: (item.content || '').trim(),
      score: item.score ?? null,
      provider: this.name,
    }))
  }

  async fetch(url, maxChars, live, signal, timeoutMs) {
    const body = {
      urls: [url],
      extract_depth: 'advanced',
      format: 'markdown',
    }
    const data = await requestJson('https://api.tavily.com/extract', {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
      timeoutMs,
    })
    const results = data.results || []
    if (results.length === 0) {
      const failed = data.failed_results || []
      const err = failed[0]?.error || '无结果'
      throw new ProviderError(`tavily 抓取失败: ${err}`)
    }
    const item = results[0]
    // Tavily's extract API exposes no output-length control, so the cap has to
    // be applied here. Without it the seam receives far more text than it asked
    // for, and the caller's own truncation bookkeeping would be wrong.
    const raw = (item.raw_content || '').trim()
    return {
      url: item.url || url,
      title: item.title || '',
      content: maxChars && raw.length > maxChars ? raw.slice(0, maxChars) : raw,
      provider: this.name,
    }
  }
}

/**
 * Firecrawl — REST at api.firecrawl.dev, `Authorization: Bearer fc-…`.
 *
 * It is the only provider that serves both capabilities from a single vendor
 * *and* reports the origin page's status code, so it is also the only one whose
 * fetches can truthfully answer with something other than 200.
 *
 * Two costs drive the shaping of these calls:
 *   * search bills 2 credits per 10 results (rounded up), so asking for the
 *     caller's exact `maxResults` instead of a fat fixed window matters;
 *   * `scrapeOptions` on /search would turn a search into a scrape per result
 *     (1 credit each). The plugin only wants card snippets, so it requests the
 *     cheap default `description` and never asks for page content there.
 */
class FirecrawlProvider {
  name = 'firecrawl'

  constructor(apiKey) {
    this.apiKey = apiKey
  }

  async search(query, maxResults, timeRange, signal, timeoutMs) {
    // `sources: ['web']` pins the result group: without it the response may
    // also carry `news`/`images`, which this normalized result has no place for.
    const body = { query, limit: maxResults, sources: ['web'] }
    if (timeRange) body.tbs = FIRECRAWL_TBS[timeRange]
    const data = await requestJson('https://api.firecrawl.dev/v2/search', {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
      timeoutMs,
    })
    const web = data?.data?.web || []
    return web.map((item) => ({
      title: item.title || '',
      url: item.url || '',
      // `description` is the search snippet, but for some pages it is the
      // extracted page text — far too long for a card. Trim it the way the Exa
      // search trims its `text` budget.
      content: String(item.description ?? '').trim().slice(0, 2000),
      provider: this.name,
    }))
  }

  async fetch(url, maxChars, live, signal, timeoutMs) {
    const body = {
      url,
      formats: ['markdown'],
      // The rest of the page chrome (nav, footer, cookie banners) is noise for
      // every tool call this serves; `onlyMainContent` is what the markdown
      // output is normally wanted for.
      onlyMainContent: true,
    }
    // Firecrawl serves a cached copy up to 2 days old by default. `live` means
    // "bypass the index/cache" everywhere else in this plugin, and `maxAge: 0`
    // is Firecrawl's equivalent — at the cost of a slower, more failure-prone
    // full scrape.
    if (live) body.maxAge = 0
    const data = await requestJson('https://api.firecrawl.dev/v2/scrape', {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
      timeoutMs,
    })
    const doc = data?.data
    if (!doc) throw new ProviderError('firecrawl 抓取无结果')
    const raw = String(doc.markdown ?? '').trim()
    if (raw === '') throw new ProviderError('firecrawl 抓取返回空正文')
    const metadata = doc.metadata || {}
    return {
      url: metadata.sourceURL || doc.url || url,
      title: metadata.title || metadata.ogTitle || '',
      content: maxChars && raw.length > maxChars ? raw.slice(0, maxChars) : raw,
      // Unlike Keenable/Exa/Tavily, Firecrawl does not extract on its own
      // account: `metadata.statusCode` IS the page's HTTP status (`data.metadata
      // .error` may carry detail). Kept as-is so the fetch result can report the
      // origin's own status instead of a hardcoded 200.
      statusCode: Number.isInteger(metadata.statusCode) ? metadata.statusCode : undefined,
      provider: this.name,
    }
  }
}
/**
 * AnySearch — POST api.anysearch.com/v1/search, `Authorization: Bearer as_sk_…`.
 *
 * Its free plan is a plain daily request budget (1,000 requests/day, 20 QPS per
 * key) shared by search and extract, and no parameter changes the price — one
 * call is one request. Two vendor limits shape this adapter instead:
 *
 *   * `max_results` is hard-capped at 10 server-side and anything above it is
 *     silently truncated. Clamping here is not cosmetic: a caller that asked
 *     for 20 and silently got 10 would report a short result set as complete.
 *   * there is NO recency parameter. `time_range`/`freshness` are ignored
 *     rather than rejected, so this provider advertises
 *     `supportsTimeRange = false` and the Balancer routes a time-filtered
 *     search to the vendors that can honour it.
 *
 * `extract` is the fetch capability, and its schema is strict: the JSON body
 * may hold `url` and nothing else. Anything extra 400s with the misleading
 * message "URL is invalid." (the real cause is surfaced as `error_code`).
 */
class AnySearchProvider {
  name = 'anysearch'
  supportsTimeRange = false

  constructor(apiKey) {
    this.apiKey = apiKey
  }

  async search(query, maxResults, timeRange, signal, timeoutMs) {
    // `timeRange` is deliberately not sent: the endpoint has no recency field,
    // so a filter here would be a lie. The Balancer keeps this provider out of
    // time-filtered calls when a recency-capable vendor is available.
    const body = { query, max_results: Math.min(maxResults, 10) }
    const data = await requestJson('https://api.anysearch.com/v1/search', {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
      timeoutMs,
    })
    // The envelope reports success as `code: 0`; a non-zero code on a 2xx
    // response would otherwise read as "no results".
    if (data && data.code !== undefined && data.code !== 0) {
      throw new ProviderError(`anysearch: ${data.message || '搜索失败'}`)
    }
    return (data?.data?.results || []).map((item) => ({
      title: item.title || '',
      url: item.url || '',
      // `snippet` and `content` are optional fields (absent, not null) and are
      // near-identical in length on ordinary web search; preferring `snippet`
      // keeps the card payload small.
      content: String(item.snippet ?? item.content ?? '').trim(),
      // No publication date is exposed at all — the only date-like text is an
      // English phrase inside the snippet, which is not worth parsing.
      provider: this.name,
    }))
  }

  async fetch(url, maxChars, live, signal, timeoutMs) {
    // Strict schema: exactly one key. `maxChars` and `live` have no equivalent
    // here (extraction is always live and the server caps the body near 50k),
    // so the cap is applied on the way back.
    const data = await requestJson('https://api.anysearch.com/v1/extract', {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ url }),
      signal,
      timeoutMs,
    })
    const doc = data?.data
    if (!doc) throw new ProviderError('anysearch 抓取无结果')
    const raw = String(doc.content ?? '').trim()
    if (raw === '') throw new ProviderError('anysearch 抓取返回空正文')
    return {
      url: doc.url || url,
      title: doc.title || '',
      content: maxChars && raw.length > maxChars ? raw.slice(0, maxChars) : raw,
      provider: this.name,
    }
  }
}

/** TinyFish expresses recency as a relative window in minutes. */
const TINYFISH_RECENCY_MINUTES = { day: 1440, week: 10080, month: 43200, year: 525600 }

/**
 * TinyFish — GET api.search.tinyfish.ai / POST api.fetch.tinyfish.ai,
 * `X-API-Key: sk-tinyfish-…` (NOT Bearer — the API rejects an
 * `Authorization` header outright).
 *
 * Search and Fetch are both free on every plan ($0.00, no wallet draw), with
 * generous daily allowances (12,000 searches/day at 500/hour, 1,000 fetched
 * URLs/day), so the adapter's job is fitting the shape, not saving money:
 *
 *   * search is a GET with all parameters in the query string;
 *   * it has NO `maxResults` parameter — every page is exactly 10 results.
 *     Asking for more than 10 costs a second request with `page=1`; pages
 *     overlap by a result or so, so the merge dedupes by URL.
 *   * `recency_minutes` is a relative window, so a time-filtered search is
 *     honoured precisely (unlike AnySearch).
 *   * fetch returns HTTP 200 even when the page failed: the per-URL failure
 *     lives in `errors[]`, which must be checked before trusting `results`.
 */
class TinyFishProvider {
  name = 'tinyfish'

  constructor(apiKey) {
    this.apiKey = apiKey
  }

  async #searchPage(query, timeRange, page, signal, timeoutMs) {
    const params = new URLSearchParams({ query })
    if (timeRange) params.set('recency_minutes', String(TINYFISH_RECENCY_MINUTES[timeRange]))
    if (page > 0) params.set('page', String(page))
    const data = await requestJson(`https://api.search.tinyfish.ai?${params}`, {
      headers: { 'X-API-Key': this.apiKey },
      signal,
      timeoutMs,
    })
    return data.results || []
  }

  async search(query, maxResults, timeRange, signal, timeoutMs) {
    const first = await this.#searchPage(query, timeRange, 0, signal, timeoutMs)
    // The second page only pays off when the caller asked for more than one
    // page worth of results; below that the Balancer trims to maxResults.
    const pages = maxResults > 10 ? [first, await this.#searchPage(query, timeRange, 1, signal, timeoutMs)] : [first]
    const seen = new Set()
    const results = []
    for (const item of pages.flat()) {
      const url = item?.url || ''
      if (url === '' || seen.has(url)) continue
      seen.add(url)
      results.push({
        title: item.title || '',
        url,
        content: String(item.snippet ?? '').trim(),
        // `results[].date` is a human string ("8 hours ago", "May 4, 2026"),
        // not ISO 8601 and often absent. Guessing an instant from it would
        // fabricate precision the vendor never provided, so it stays unset.
        provider: this.name,
      })
    }
    return results
  }

  async fetch(url, maxChars, live, signal, timeoutMs) {
    const body = { urls: [url], format: 'markdown' }
    // Omitting `ttl` accepts any cached copy; `ttl: 0` is the vendor's "go to
    // the origin" and is what `live` maps to everywhere in this plugin.
    if (live) body.ttl = 0
    const data = await requestJson('https://api.fetch.tinyfish.ai', {
      method: 'POST',
      headers: { 'X-API-Key': this.apiKey, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
      timeoutMs,
    })
    const item = (data.results || [])[0]
    if (!item) {
      const failure = (data.errors || [])[0]
      throw new ProviderError(
        failure
          ? `tinyfish 抓取失败: ${failure.error}${failure.status ? ` (HTTP ${failure.status})` : ''}`
          : 'tinyfish 抓取无结果',
      )
    }
    const raw = String(item.text ?? '').trim()
    if (raw === '') throw new ProviderError('tinyfish 抓取返回空正文')
    return {
      url: item.final_url || item.url || url,
      title: item.title || item.description || '',
      content: maxChars && raw.length > maxChars ? raw.slice(0, maxChars) : raw,
      provider: this.name,
    }
  }
}

/**
 * How long a provider is skipped after a classified failure.
 *
 * A quota/auth failure parks the vendor for tens of minutes: the free plans in
 * this pool are monthly, so hammering a dry key on every rotation buys nothing
 * but latency. A rate limit only needs a short pause. These stay far below the
 * quota period on purpose — the user may top a vendor up mid-session, and an
 * unnecessary restart to notice that would be worse than one wasted attempt.
 */
const COOLDOWN_MS = { auth: 30 * 60_000, quota: 20 * 60_000, rate: 30_000 }

class Balancer {
  constructor(providers) {
    if (!providers.length) {
      throw new Error('至少需要一个 provider')
    }
    this.providers = providers
    // Capability-scoped lists: a vendor that only sells search, or one whose
    // fetch endpoint this adapter does not implement, must not consume a slot
    // in the fetch rotation — otherwise every Nth fetch pays a guaranteed
    // failed round trip before the failover moves on.
    this.searchProviders = providers.filter((provider) => provider.canSearch !== false)
    this.fetchProviders = providers.filter((provider) => provider.canFetch !== false)
    // One cursor per capability, deliberately NOT shared: search and fetch are
    // consumed at different rates, and a shared cursor makes the rotation
    // collapse. With exactly two providers and an alternating
    // search/fetch workload a single cursor pins every search to provider A and
    // every fetch to provider B, defeating the round-robin entirely.
    this.nextSearch = 0
    this.nextFetch = 0
    // provider.name → epoch ms until which this provider is skipped.
    this.cooldownUntil = new Map()
  }

  /** Claim the next starting index for one capability and advance its cursor. */
  #take(list, cursor) {
    const start = this[cursor] % list.length
    this[cursor] = (this[cursor] + 1) % list.length
    return start
  }

  /**
   * The providers worth trying now, preserving round-robin order.
   *
   * If every provider is cooling down, they are all returned anyway: a stale
   * cooldown must never escalate into "no provider configured".
   */
  #usable(list) {
    const now = Date.now()
    const fresh = list.filter((provider) => (this.cooldownUntil.get(provider.name) ?? 0) <= now)
    return fresh.length ? fresh : list
  }

  #park(provider, error) {
    const ms = COOLDOWN_MS[error?.kind]
    if (ms) this.cooldownUntil.set(provider.name, Date.now() + ms)
  }

  async search(query, maxResults, timeRange, signal) {
    let list = this.#usable(this.searchProviders)
    if (timeRange) {
      // Not every vendor can filter by recency (AnySearch has no such
      // parameter at all), and serving unfiltered results for a filtered
      // request silently breaks the caller's contract. Keep the capable
      // vendors in the rotation and fall back to the whole pool only when
      // none of them can serve the request.
      const capable = list.filter((provider) => provider.supportsTimeRange !== false)
      if (capable.length) list = capable
    }
    const start = this.#take(list, 'nextSearch')
    const errors = []
    for (let offset = 0; offset < list.length; offset++) {
      const provider = list[(start + offset) % list.length]
      try {
        const results = await provider.search(query, maxResults, timeRange, signal, SEARCH_TIMEOUT_MS)
        return { provider: provider.name, results: results.slice(0, maxResults) }
      } catch (error) {
        this.#park(provider, error)
        errors.push(`${provider.name}: ${error?.message || error}`)
      }
    }
    throw new ProviderError('全部搜索 provider 均失败 → ' + errors.join(' | '))
  }

  async fetch(url, maxChars, live, signal) {
    if (!this.fetchProviders.length) {
      throw new ProviderError('没有支持抓取的 provider')
    }
    const list = this.#usable(this.fetchProviders)
    const start = this.#take(list, 'nextFetch')
    const errors = []
    for (let offset = 0; offset < list.length; offset++) {
      const provider = list[(start + offset) % list.length]
      try {
        const result = await provider.fetch(url, maxChars, live, signal, FETCH_TIMEOUT_MS)
        return { provider: provider.name, result }
      } catch (error) {
        this.#park(provider, error)
        errors.push(`${provider.name}: ${error?.message || error}`)
      }
    }
    throw new ProviderError('全部抓取 provider 均失败 → ' + errors.join(' | '))
  }
}

function buildBalancer(env = process.env) {
  const providers = []
  if (env.KEENABLE_API_KEY) providers.push(new KeenableProvider(env.KEENABLE_API_KEY))
  if (env.EXA_API_KEY) providers.push(new ExaProvider(env.EXA_API_KEY))
  if (env.TAVILY_API_KEY) providers.push(new TavilyProvider(env.TAVILY_API_KEY))
  if (env.FIRECRAWL_API_KEY) providers.push(new FirecrawlProvider(env.FIRECRAWL_API_KEY))
  if (env.ANYSEARCH_API_KEY) providers.push(new AnySearchProvider(env.ANYSEARCH_API_KEY))
  if (env.TINYFISH_API_KEY) providers.push(new TinyFishProvider(env.TINYFISH_API_KEY))
  if (!providers.length) {
    throw new Error(NO_KEY_MESSAGE)
  }
  return new Balancer(providers)
}


export {
  ProviderError,
  TIME_RANGES,
  SEARCH_TIMEOUT_MS,
  FETCH_TIMEOUT_MS,
  WEB_FETCH_MAX_CHARS,
  WEB_PROVIDER_ID,
  KeenableProvider,
  ExaProvider,
  TavilyProvider,
  FirecrawlProvider,
  AnySearchProvider,
  TinyFishProvider,
  Balancer,
  buildBalancer,
}

export const KEY_ENV_NAMES = [
  'KEENABLE_API_KEY',
  'EXA_API_KEY',
  'TAVILY_API_KEY',
  'FIRECRAWL_API_KEY',
  'ANYSEARCH_API_KEY',
  'TINYFISH_API_KEY',
]

/** Minimal JSON schema compiler for tool parameters (zero dependencies). */
export function toJsonSchema(spec) {
  const properties = {}
  const required = []
  for (const [key, meta] of Object.entries(spec || {})) {
    const prop = { type: meta.type }
    if (meta.description) prop.description = meta.description
    if (Array.isArray(meta.enum)) prop.enum = meta.enum
    properties[key] = prop
    if (meta.required) required.push(key)
  }
  return { type: 'object', properties, required, additionalProperties: false }
}

/**
 * Parse a dotenv-style file into a plain object. Only strips surrounding quotes
 * and `export ` prefixes; never expands variables or executes anything.
 * Never throws on a missing file.
 */
export function parseEnvFile(filePath) {
  const out = {}
  let text
  try {
    text = fs.readFileSync(filePath, 'utf8')
  } catch {
    return out
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
    if (!m) continue
    let value = m[2].trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    } else {
      const hash = value.indexOf(' #')
      if (hash >= 0) value = value.slice(0, hash).trim()
    }
    out[m[1]] = value
  }
  return out
}

/**
 * Build the effective key environment for a runtime.
 *
 * Precedence (lowest → highest):
 *   1. explicit local env file(s): `options.envFile` (string or array),
 *      `process.env.BALANCED_SEARCH_ENV_FILE`, or `<cwd>/.env` when present
 *   2. `process.env` (real environment always beats file values)
 *   3. `options.keys` (host plugin options, e.g. `{env:...}` substitutions)
 *
 * The returned object is only ever used for HTTP auth headers — it is never
 * logged or serialised into tool output.
 */
export function buildKeyEnv(options = {}, extra = {}) {
  const filePaths = []
  if (typeof options.envFile === 'string' && options.envFile.trim()) filePaths.push(options.envFile.trim())
  if (Array.isArray(options.envFile)) {
    for (const p of options.envFile) if (typeof p === 'string' && p.trim()) filePaths.push(p.trim())
  }
  if (process.env.BALANCED_SEARCH_ENV_FILE) filePaths.push(process.env.BALANCED_SEARCH_ENV_FILE)
  // Back-compat convenience: a repo-local `.env` if someone runs from a checkout
  // that already has one. Explicit options always override.
  filePaths.push(path.resolve(process.cwd(), '.env'))

  const fileEnv = {}
  for (const p of filePaths) {
    const expanded = p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p
    const parsed = parseEnvFile(expanded)
    for (const key of KEY_ENV_NAMES) {
      if (parsed[key]) fileEnv[key] = parsed[key]
    }
  }

  const merged = { ...fileEnv, ...extra }
  for (const key of KEY_ENV_NAMES) {
    if (process.env[key]) merged[key] = process.env[key]
  }
  if (options && typeof options.keys === 'object' && options.keys) {
    for (const key of KEY_ENV_NAMES) {
      const val = options.keys[key]
      if (typeof val === 'string' && val.trim()) merged[key] = val.trim()
    }
  }
  return merged
}

/**
 * Per-configuration Balancer cache so hosts that run multiple plugin instances
 * with different `options` (e.g. OpenCode per-project locations) do not share a
 * stale key pool, while instances with identical keys share round-robin state.
 */
export function createBalancerCache() {
  const cache = new Map()
  return function getBalancerForEnv(env) {
    const fingerprint = KEY_ENV_NAMES.map((k) => `${k}=${env[k] || ''}`).join('|')
    let bal = cache.get(fingerprint)
    if (!bal) {
      bal = buildBalancer(env)
      cache.set(fingerprint, bal)
    }
    return bal
  }
}

/** Cheap local availability check: true when at least one pool API key is set. */
export function hasProviderKeysIn(env = process.env) {
  return KEY_ENV_NAMES.some((k) => Boolean(env && env[k]))
}
