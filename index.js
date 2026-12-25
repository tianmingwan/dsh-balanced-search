// index.js — native DeepSeek Harness (dsh) plugin entry (`exports["."]`).
// OpenCode loads `opencode/index.js` via `exports["./server"]` instead; both share
// the provider pool in `lib/core.js`.
//
// Two surfaces, one provider pool:
//
//   1. The `balanced_search` / `balanced_fetch` tools, for callers that want
//      `time_range`, an explicit result count, or `max_chars`/`live` — the
//      controls the seam does not carry.
//   2. A `ctx.web` seam provider with id `balanced`, which takes over dsh's
//      built-in `web_search` / `web_fetch` through cordis.patch.yml's pin.
//
// Both surfaces share one {@link Balancer}, so round-robin and failover behave
// identically no matter which one is called.
//
// The GUI draws its search card, globe icon and step wording from the literal
// tool names `web_search` / `web_fetch`, so those two keep the official look
// via the seam. The two plugin-owned tools are given the same look by this
// package's client half (lib/client.js), which claims their views through the
// public `tool.call.toolview` slot and appends a "· balanced" suffix — see the
// `dsh.client` declaration in package.json. `output.presentationMeta` feeds
// that view the structured result (sources, provider, elapsed time).
//
// Zero npm dependencies: relative import of ./lib/core.js plus Node globals only,
// so it resolves cleanly from a profile `node_modules` symlink.

import {
  ProviderError,
  TIME_RANGES,
  WEB_FETCH_MAX_CHARS,
  WEB_PROVIDER_ID,
  buildBalancer,
  toJsonSchema,
} from './lib/core.js'

export const name = 'dsh-balanced-search'
export const inject = ['tools']

export { buildBalancer }

function json(value) {
  return JSON.stringify(value, null, 2)
}

let _balancer = null

/**
 * The pool, built once per process for the dsh runtime.
 * Keys are read from `process.env` (dsh loads `~/.dsh/.env` into it at boot).
 */
function getBalancer(env = process.env) {
  if (!_balancer) _balancer = buildBalancer(env)
  return _balancer
}

function hasProviderKeys(env = process.env) {
  return Boolean(
    env.KEENABLE_API_KEY ||
      env.EXA_API_KEY ||
      env.TAVILY_API_KEY ||
      env.FIRECRAWL_API_KEY ||
      env.ANYSEARCH_API_KEY ||
      env.TINYFISH_API_KEY,
  )
}

/**
 * The `ctx.web` seam provider (id WEB_PROVIDER_ID).
 * One instance is registered into BOTH the search and the fetch registry.
 */
class BalancedWebProvider {
  id = WEB_PROVIDER_ID

  available() {
    return hasProviderKeys()
  }

  async search(request, signal) {
    const balancer = getBalancer()
    const { results } = await balancer.search(request.query, request.maxResults ?? 8, null, signal)
    return {
      sources: results
        .filter((item) => item?.url)
        .map((item) => ({
          url: item.url,
          title: item.title || undefined,
          snippet: item.content || undefined,
          publishedAt: item.published_at || undefined,
        })),
      truncated: false,
    }
  }

  async fetch(request, signal) {
    const balancer = getBalancer()
    const { result } = await balancer.fetch(request.url, WEB_FETCH_MAX_CHARS, false, signal)
    const raw = (result.content || '').trim()
    const content = raw.length > WEB_FETCH_MAX_CHARS ? raw.slice(0, WEB_FETCH_MAX_CHARS) : raw
    return {
      url: result.url || request.url,
      statusCode: Number.isInteger(result.statusCode) ? result.statusCode : 200,
      body: { kind: 'text', content },
      truncated: raw.length > WEB_FETCH_MAX_CHARS,
    }
  }
}

/**
 * Structured meta for lib/client.js, which draws the tool card from it.
 *
 * The registry deep-freezes the result and requires losslessly serializable
 * JSON, so every field is always present — no `undefined`, which would drop the
 * key and leave the view branching on a missing member.
 */
function searchMeta(args, value) {
  const queries = [String(args?.query ?? '')]
  try {
    const parsed = JSON.parse(String(value))
    return {
      balanced: true,
      kind: 'search',
      queries,
      provider: typeof parsed?.provider === 'string' ? parsed.provider : '',
      elapsedMs: Number.isFinite(parsed?.elapsed_ms) ? parsed.elapsed_ms : 0,
      count: Number.isFinite(parsed?.count) ? parsed.count : 0,
      truncated: parsed?.truncated === true,
      sources: Array.isArray(parsed?.results)
        ? parsed.results.map((item) => ({
            title: String(item?.title ?? ''),
            url: String(item?.url ?? ''),
            snippet: String(item?.content ?? ''),
          }))
        : [],
      error: typeof parsed?.error === 'string' ? parsed.error : '',
    }
  } catch {
    return { balanced: true, kind: 'search', queries, provider: '', elapsedMs: 0, count: 0, truncated: false, sources: [], error: '' }
  }
}

function fetchMeta(args, value) {
  const url = String(args?.url ?? '')
  try {
    const parsed = JSON.parse(String(value))
    const result = parsed?.result ?? {}
    const content = typeof result?.content === 'string' ? result.content : ''
    return {
      balanced: true,
      kind: 'fetch',
      url: typeof result?.url === 'string' && result.url ? result.url : url,
      provider: typeof parsed?.provider === 'string' ? parsed.provider : '',
      elapsedMs: Number.isFinite(parsed?.elapsed_ms) ? parsed.elapsed_ms : 0,
      // Only Firecrawl reports the origin's own status; the rest extract
      // server-side and never see it, so they report `null` and the card omits
      // the HTTP token rather than claiming a status nobody observed. (`0` here
      // would render as a literal `HTTP 0`: the client half only skips `null`.)
      statusCode: Number.isInteger(result?.statusCode) ? result.statusCode : null,
      length: content.length,
      truncated: false,
      error: typeof parsed?.error === 'string' ? parsed.error : '',
    }
  } catch {
    return { balanced: true, kind: 'fetch', url, provider: '', elapsedMs: 0, statusCode: null, length: 0, truncated: false, error: '' }
  }
}

function registerSearchTool(ctx) {
  ctx.tools.register({
    name: 'balanced_search',
    description: [
      'Search the web through a Keenable / Exa / Tavily / Firecrawl / AnySearch / TinyFish round-robin pool with automatic failover.',
      'Use for current web information, links, or content summaries; supports a recency window.',
      'Prefer a single call: issue one query per call and do not fan out several searches in parallel — each query is a separate vendor request.',
      'Configure at least one of KEENABLE_API_KEY / EXA_API_KEY / TAVILY_API_KEY / FIRECRAWL_API_KEY / ANYSEARCH_API_KEY / TINYFISH_API_KEY in the environment.',
      '',
      '中文：轮流调用 Keenable / Exa / Tavily / Firecrawl / AnySearch / TinyFish 搜索网页，自动故障切换。',
      '当需要最新网页信息、链接或内容摘要时使用，支持时间范围过滤。',
      '建议一次只发一个查询，不要并行发起多个搜索——每个查询都是一次独立的厂商调用。',
      '需要配置 KEENABLE_API_KEY / EXA_API_KEY / TAVILY_API_KEY / FIRECRAWL_API_KEY / ANYSEARCH_API_KEY / TINYFISH_API_KEY 中的至少一个。',
    ].join('\n'),
    parameters: toJsonSchema({
      query: { type: 'string', required: true, description: '搜索关键词或自然语言问题 / Search keyword or natural language question' },
      max_results: { type: 'number', required: false, description: '返回结果条数，1-20，默认 8 / Number of results, 1-20, default 8' },
      time_range: { type: 'string', required: false, description: '可选：day / week / month / year / Optional: day / week / month / year' },
    }),
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
      presentationMeta: searchMeta,
    },
    timeoutMs: 60_000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const query = String(args?.query ?? '').trim()
      if (!query) return json({ error: 'query 不能为空', results: [] })

      let maxResults = 8
      try {
        maxResults = Math.max(1, Math.min(20, Number(args?.max_results) || 8))
      } catch {
        maxResults = 8
      }

      const timeRange = args?.time_range ?? null
      if (timeRange != null && !TIME_RANGES.includes(timeRange)) {
        return json({ error: `time_range 必须是 ${TIME_RANGES.join(' / ')} 之一`, results: [] })
      }

      const startedAt = Date.now()
      try {
        const { provider, results } = await getBalancer().search(query, maxResults, timeRange, exec?.signal)
        return json({ provider, count: results.length, elapsed_ms: Date.now() - startedAt, truncated: false, results })
      } catch (error) {
        return json({
          error: error instanceof ProviderError ? error.message : `内部错误: ${error?.message || error}`,
          elapsed_ms: Date.now() - startedAt,
          results: [],
        })
      }
    },
  })
}

function registerFetchTool(ctx) {
  ctx.tools.register({
    name: 'balanced_fetch',
    description: [
      'Fetch a URL and return clean markdown text through the same Keenable / Exa / Tavily / Firecrawl / AnySearch / TinyFish round-robin pool, with automatic failover.',
      'Use when you need the full text of a web page rather than just search summaries.',
      'Prefer a single call: one URL per call.',
      '',
      '中文：轮流调用 Keenable / Exa / Tavily / Firecrawl / AnySearch / TinyFish 抓取网页正文并返回 clean markdown。',
      '当你需要网页全文而不是搜索摘要时使用，建议一次只抓一个 URL。',
    ].join('\n'),
    parameters: toJsonSchema({
      url: { type: 'string', required: true, description: '要抓取的网页地址 / URL of the web page to fetch' },
      max_chars: { type: 'number', required: false, description: '返回内容的最大字符数，默认 30000，上限 50000 / Maximum characters to return, default 30000, max 50000' },
      live: { type: 'boolean', required: false, description: '是否实时从源站抓取（绕过索引/缓存），默认 false / Fetch live from the source (bypass index/cache), default false' },
    }),
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
      presentationMeta: fetchMeta,
    },
    timeoutMs: 60_000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const url = String(args?.url ?? '').trim()
      if (!url) return json({ error: 'url 不能为空' })

      let maxChars = 30_000
      try {
        maxChars = Math.max(1, Math.min(50_000, Number(args?.max_chars) || 30_000))
      } catch {
        maxChars = 30_000
      }

      const live = Boolean(args?.live)
      const startedAt = Date.now()
      try {
        const { provider, result } = await getBalancer().fetch(url, maxChars, live, exec?.signal)
        return json({ provider, elapsed_ms: Date.now() - startedAt, result })
      } catch (error) {
        return json({
          error: error instanceof ProviderError ? error.message : `内部错误: ${error?.message || error}`,
          elapsed_ms: Date.now() - startedAt,
        })
      }
    },
  })
}

export function apply(ctx) {
  // Surface 1: the two plugin-owned tools.
  registerSearchTool(ctx)
  registerFetchTool(ctx)

  // Surface 2: the seam provider that takes over dsh's built-in
  // `web_search` / `web_fetch`. cordis.patch.yml pins the `web` row's
  // searchProvider/fetchProvider to WEB_PROVIDER_ID.
  //
  // Written as a dynamic injection rather than an `inject` entry on purpose:
  // Cordis' `inject` has no optional form (every listed service is required and
  // gates the whole plugin), so a hard `web` dependency would keep the provider
  // registration PENDING in any composition that does not mount
  // @deepseek-ai/dsh-web.
  ctx.inject(['web'], (ctx) => {
    const provider = new BalancedWebProvider()
    ctx.web.registerSearchProvider(provider)
    ctx.web.registerFetchProvider(provider)
  })
}
