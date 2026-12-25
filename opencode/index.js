// opencode/index.js — OpenCode v2 server plugin entry for dsh-balanced-search.
//
// Loaded by OpenCode through package.json `exports["./server"]` (OpenCode gives
// `./server` priority over `.`), or via a thin `opencode-server.js` / local
// `.opencode/plugins` loader. DeepSeek Harness never touches this file: it loads
// `exports["."]` (`./index.js`) instead.
//
// Zero external npm dependencies: exports a plain `{ id, setup }` object, which
// OpenCode's server plugin loader accepts directly (same shape as `Plugin.define`).
//
// Three surfaces on OpenCode, sharing ONE Balancer pool (round-robin + failover):
//
//   1. Built-in `websearch` provider `balanced` (`ctx.websearch.transform` +
//      `editor.default.set`). Keeps OpenCode's native `websearch` tool, its
//      `{query}` schema, native permission checks and native search UI cards.
//   2. Built-in `webfetch` tool takeover (`ctx.tool.transform` wrapping
//      `tool.execute`). Routes page extraction through the vendor pool (bypasses
//      origin blocks/Cloudflare challenges from this machine), re-asserts the
//      native `webfetch` permission, and falls back to OpenCode's own HTTP fetch
//      when `format: "html"` is requested or no pool key is configured.
//   3. Plugin-owned `balanced_search` / `balanced_fetch` tools with the extra
//      knobs (`time_range`, `max_results`, `max_chars`, `live`).

import {
  TIME_RANGES,
  WEB_PROVIDER_ID,
  buildKeyEnv,
  createBalancerCache,
  hasProviderKeysIn,
  toJsonSchema,
} from '../lib/core.js'

const WEB_FETCH_DEFAULT_MAX_CHARS = 30_000

const SEARCH_DESCRIPTION = [
  'Search the web through a Keenable / Exa / Tavily / Firecrawl / AnySearch / TinyFish round-robin pool with automatic failover.',
  'Use for current web information, links, or content summaries; supports a recency window.',
  'Prefer a single call: issue one query per call and do not fan out several searches in parallel — each query is a separate vendor request.',
  'At least one of KEENABLE_API_KEY / EXA_API_KEY / TAVILY_API_KEY / FIRECRAWL_API_KEY / ANYSEARCH_API_KEY / TINYFISH_API_KEY must be configured.',
  '',
  '中文：轮流调用 Keenable / Exa / Tavily / Firecrawl / AnySearch / TinyFish 搜索网页，自动故障切换。支持 time_range 时间范围过滤。',
].join('\n')

const FETCH_DESCRIPTION = [
  'Fetch a URL and return clean markdown text through the same Keenable / Exa / Tavily / Firecrawl / AnySearch / TinyFish round-robin pool, with automatic failover.',
  'Use when you need the full text of a web page rather than just search summaries.',
  'Prefer a single call: one URL per call.',
  '',
  '中文：轮流调用 Keenable / Exa / Tavily / Firecrawl / AnySearch / TinyFish 抓取网页正文并返回 clean markdown。',
].join('\n')

function parsePublishedMs(value) {
  if (!value || typeof value !== 'string') return undefined
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : undefined
}

/** Format balancer search results as clean markdown for tool content. */
function renderSearchMarkdown(results) {
  if (!results.length) return 'No search results found. Please try a different query.'
  return results
    .map((item) => {
      const title = item.title || item.url
      const pub = item.published_at ? `\nPublished: ${item.published_at}` : ''
      const body = item.content ? `\n\n${item.content}` : ''
      return `## [${title}](${item.url})${pub}${body}`
    })
    .join('\n\n')
}

/**
 * Assert permission through OpenCode's permission service when the call belongs
 * to a live session. Direct programmatic calls (no sessionID) skip assertion,
 * matching OpenCode's own `ctx.websearch.query` behaviour.
 */
async function assertPermission(ctx, context, action, resource) {
  const sessionID = context?.sessionID
  if (!sessionID || typeof ctx.permission?.assert !== 'function') return
  const source =
    context?.messageID && context?.id
      ? { type: 'tool', messageID: context.messageID, id: context.id }
      : undefined
  await ctx.permission.assert({
    sessionID,
    ...(context?.agent !== undefined ? { agent: context.agent } : {}),
    ...(source ? { source } : {}),
    action,
    resources: [resource],
    save: [action === 'websearch' ? '*' : resource],
  })
}

export default {
  id: 'dsh-balanced-search',
  async setup(ctx) {
    const options = ctx.options ?? {}
    // Default on; pass { "takeoverWebsearch": false } / { "takeoverWebfetch": false }
    // in the plugin `options` to opt out of either built-in tool.
    const takeoverWebsearch = options.takeoverWebsearch !== false
    const takeoverWebfetch = options.takeoverWebfetch !== false
    const getForEnv = createBalancerCache()
    const getBalancer = () => getBalancerFromEnv(options)

    // Resolve merged key env per call so keys rotated in an env file are picked
    // up on a reload without leaking secrets into logs.
    function getBalancerFromEnv(opts) {
      return getForEnv(buildKeyEnv(opts))
    }

    // ── 1. Built-in `websearch` provider ─────────────────────────────────────
    if (takeoverWebsearch) {
      await ctx.websearch.transform((editor) => {
        editor.add({
          id: WEB_PROVIDER_ID,
          name: 'Balanced Pool',
          execute: async (input, { signal } = {}) => {
            const balancer = getBalancer()
            const query = String(input?.query ?? '').trim()
            if (!query) return []
            const { results } = await balancer.search(query, 8, null, signal)
            return results
              .filter((item) => item?.url)
              .map((item) => {
                const published = parsePublishedMs(item.published_at)
                return {
                  url: item.url,
                  ...(item.title ? { title: item.title } : {}),
                  ...(item.content ? { content: item.content } : {}),
                  time: published !== undefined ? { published } : {},
                }
              })
          },
        })
        // Sets the plugin default without overriding an explicit user
        // `websearch.provider` in opencode.jsonc (OpenCode's config wins when set).
        editor.default.set(WEB_PROVIDER_ID)
      })
    }

    // ── 2 & 3. Tools ─────────────────────────────────────────────────────────
    await ctx.tool.transform((editor) => {
      // Plugin-owned tools with full knobs.
      editor.add({
        name: 'balanced_search',
        description: SEARCH_DESCRIPTION,
        input: toJsonSchema({
          query: { type: 'string', required: true, description: '搜索关键词或自然语言问题 / Search keyword or natural language question' },
          max_results: { type: 'number', description: '返回结果条数，1-20，默认 8 / Number of results, 1-20, default 8' },
          time_range: { type: 'string', enum: TIME_RANGES, description: '可选：day / week / month / year / Optional: day / week / month / year' },
        }),
        options: { codemode: false, permission: 'websearch' },
        async execute(args, context) {
          const query = String(args?.query ?? '').trim()
          if (!query) return { content: JSON.stringify({ error: 'query 不能为空', results: [] }) }

          const maxResults = Math.max(1, Math.min(20, Number(args?.max_results) || 8))
          const timeRange = args?.time_range ?? null
          if (timeRange != null && !TIME_RANGES.includes(timeRange)) {
            return { content: JSON.stringify({ error: `time_range 必须是 ${TIME_RANGES.join(' / ')} 之一`, results: [] }) }
          }

          await assertPermission(ctx, context, 'websearch', query)
          const startedAt = Date.now()
          try {
            const { provider, results } = await getBalancer().search(query, maxResults, timeRange, context?.signal)
            return { content: JSON.stringify({ provider, count: results.length, elapsed_ms: Date.now() - startedAt, truncated: false, results }) }
          } catch (error) {
            return { content: JSON.stringify({ error: error?.message || String(error), elapsed_ms: Date.now() - startedAt, results: [] }) }
          }
        },
      })

      editor.add({
        name: 'balanced_fetch',
        description: FETCH_DESCRIPTION,
        input: toJsonSchema({
          url: { type: 'string', required: true, description: '要抓取的网页地址 / URL of the web page to fetch' },
          max_chars: { type: 'number', description: '返回内容的最大字符数，默认 30000，上限 50000 / Maximum characters to return, default 30000, max 50000' },
          live: { type: 'boolean', description: '是否实时从源站抓取（绕过索引/缓存），默认 false / Fetch live from the source, default false' },
        }),
        options: { codemode: false, permission: 'webfetch' },
        async execute(args, context) {
          const url = String(args?.url ?? '').trim()
          if (!url) return { content: JSON.stringify({ error: 'url 不能为空' }) }
          const maxChars = Math.max(1, Math.min(50_000, Number(args?.max_chars) || 30_000))

          await assertPermission(ctx, context, 'webfetch', url)
          const startedAt = Date.now()
          try {
            const { provider, result } = await getBalancer().fetch(url, maxChars, Boolean(args?.live), context?.signal)
            return { content: JSON.stringify({ provider, elapsed_ms: Date.now() - startedAt, result }) }
          } catch (error) {
            return { content: JSON.stringify({ error: error?.message || String(error), elapsed_ms: Date.now() - startedAt }) }
          }
        },
      })

      // Built-in `webfetch` takeover (keeps native input/output schema + UI card).
      if (takeoverWebfetch && editor.get('webfetch')) {
        editor.update('webfetch', (tool) => {
          const nativeExecute = tool.execute
          tool.description = [
            tool.description,
            '',
            '[balanced-fetch plugin active] Markdown/text fetches are extracted through the balanced vendor pool (Keenable / Exa / Tavily / Firecrawl / AnySearch / TinyFish, round-robin + failover). `format: "html"` still uses direct HTTP.',
          ].join('\n')
          tool.execute = async (input, context) => {
            const url = String(input?.url ?? '').split('#')[0]
            const format = input?.format ?? 'markdown'
            // Delegate HTML requests to OpenCode's native HTTP fetch (vendors return markdown).
            if (format === 'html' || !/^https?:\/\//i.test(url)) {
              return nativeExecute(input, context)
            }

            await assertPermission(ctx, context, 'webfetch', url)

            // Fall back to native fetch only when no pool key is configured at all.
            if (!hasProviderKeysIn(buildKeyEnv(options))) {
              return nativeExecute(input, context)
            }

            try {
              const { provider, result } = await getBalancer().fetch(url, WEB_FETCH_DEFAULT_MAX_CHARS, false, context?.signal)
              let text = String(result.content ?? '').trim()
              // For plain-text requests strip markdown links only if very light; otherwise markdown is fine,
              // but honour an explicit small timeout or caller expectation via metadata.
              if (format === 'text') {
                text = text.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
              }
              const contentType = format === 'text' ? 'text/plain' : 'text/markdown'
              return {
                output: { contentType, output: text },
                content: text,
                metadata: { contentType, provider, url: result.url || url },
              }
            } catch (error) {
              // Last-resort fallback: try direct fetch via native tool before failing.
              try {
                return await nativeExecute(input, context)
              } catch {
                throw error
              }
            }
          }
        })
      }

      // Mention the pool in built-in `websearch` description so models know it is handled.
      if (takeoverWebsearch && editor.get('websearch')) {
        editor.update('websearch', (tool) => {
          tool.description = [
            'Search the web through the user’s balanced multi-vendor pool (Keenable / Exa / Tavily / Firecrawl / AnySearch / TinyFish round-robin with automatic failover). Use for current information, links, and summaries; cite the returned URLs. For `time_range` or a custom result count use `balanced_search`.',
          ].join(' ')
        })
      }
    })
  },
}
