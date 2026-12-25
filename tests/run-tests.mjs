#!/usr/bin/env node
// Offline unit tests for dsh-balanced-search (DSH + OpenCode + MCP-shared core).
// No real API keys or network calls are used: globalThis.fetch is mocked.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildBalancer, buildKeyEnv, hasProviderKeysIn } from '../lib/core.js'
import { apply, buildBalancer as exportedBuildBalancer } from '../index.js'
import opencodePlugin from '../opencode/index.js'

const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

// Save and restore globals
const originalFetch = globalThis.fetch
const ENV_KEYS = [
  'KEENABLE_API_KEY', 'EXA_API_KEY', 'TAVILY_API_KEY',
  'FIRECRAWL_API_KEY', 'ANYSEARCH_API_KEY', 'TINYFISH_API_KEY',
  'BALANCED_SEARCH_ENV_FILE',
]
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
function clearKeys() {
  for (const k of ENV_KEYS) delete process.env[k]
}

// ── Core Balancer ──────────────────────────────────────────────────────────

test('buildBalancer rejects when no keys are set', () => {
  assert.throws(() => buildBalancer({}), /未配置任何搜索 API key/)
})

test('round-robin rotates across configured providers independently for search and fetch', async () => {
  const seen = []
  globalThis.fetch = async (url, opts) => {
    seen.push(url)
    if (url.includes('exa.ai/search')) {
      return new Response(JSON.stringify({ results: [{ title: 'exa', url: 'https://a.com', text: 'a' }] }), { status: 200 })
    }
    if (url.includes('tavily.com/search')) {
      return new Response(JSON.stringify({ results: [{ title: 'tavily', url: 'https://b.com', content: 'b' }] }), { status: 200 })
    }
    if (url.includes('exa.ai/contents')) {
      return new Response(JSON.stringify({ results: [{ title: 'exa-f', url: 'https://a.com', text: 'fa' }] }), { status: 200 })
    }
    if (url.includes('tavily.com/extract')) {
      return new Response(JSON.stringify({ results: [{ url: 'https://b.com', raw_content: 'fb' }] }), { status: 200 })
    }
    throw new Error('unexpected url ' + url)
  }
  const bal = buildBalancer({ EXA_API_KEY: 'k1', TAVILY_API_KEY: 'k2' })
  const s1 = await bal.search('q', 8, null)
  const s2 = await bal.search('q', 8, null)
  const s3 = await bal.search('q', 8, null)
  assert.deepEqual([s1.provider, s2.provider, s3.provider], ['exa', 'tavily', 'exa'])
  // Separate fetch cursor
  const f1 = await bal.fetch('https://a.com', 1000, false)
  const f2 = await bal.fetch('https://b.com', 1000, false)
  assert.deepEqual([f1.provider, f2.provider], ['exa', 'tavily'])
})

test('failover skips a provider that fails with auth/quota and parks it in cooldown', async () => {
  let exaCalls = 0
  let tavilyCalls = 0
  globalThis.fetch = async (url) => {
    if (url.includes('exa.ai')) {
      exaCalls++
      return new Response('invalid api key', { status: 401 })
    }
    tavilyCalls++
    return new Response(JSON.stringify({ results: [{ title: 'ok', url: 'https://ok.com', content: 'c' }] }), { status: 200 })
  }
  const bal = buildBalancer({ EXA_API_KEY: 'bad', TAVILY_API_KEY: 'good' })
  const r1 = await bal.search('q', 8, null)
  assert.equal(r1.provider, 'tavily')
  assert.equal(exaCalls, 1)
  // Next call must go straight to tavily (exa parked on auth failure)
  const r2 = await bal.search('q', 8, null)
  assert.equal(r2.provider, 'tavily')
  assert.equal(exaCalls, 1)
})

test('time_range filters out providers without recency support (anysearch)', async () => {
  let anysearchCalled = 0
  globalThis.fetch = async (url) => {
    if (url.includes('anysearch.com')) {
      anysearchCalled++
      return new Response(JSON.stringify({ code: 0, data: { results: [] } }), { status: 200 })
    }
    return new Response(JSON.stringify({ results: [{ title: 'k', url: 'https://k.com', snippet: 's' }] }), { status: 200 })
  }
  const bal = buildBalancer({ ANYSEARCH_API_KEY: 'ak', KEENABLE_API_KEY: 'kk' })
  for (let i = 0; i < 4; i++) {
    const r = await bal.search('q', 5, 'week')
    assert.equal(r.provider, 'keenable')
  }
  assert.equal(anysearchCalled, 0)
  // Without time_range, anysearch joins rotation
  await bal.search('q', 5, null)
  await bal.search('q', 5, null)
  assert.equal(anysearchCalled >= 1, true)
})

test('key env precedence: options.keys > process.env > env file', () => {
  clearKeys()
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'balanced-env-'))
  const envFile = path.join(tmpDir, '.env')
  fs.writeFileSync(envFile, [
    '# comment',
    'export EXA_API_KEY="from-file"',
    'TAVILY_API_KEY=file-tavily # inline comment',
    'KEENABLE_API_KEY=file-keen',
  ].join('\n'))

  const fromFile = buildKeyEnv({ envFile })
  assert.equal(fromFile.EXA_API_KEY, 'from-file')
  assert.equal(fromFile.TAVILY_API_KEY, 'file-tavily')

  process.env.EXA_API_KEY = 'from-env'
  const envWins = buildKeyEnv({ envFile })
  assert.equal(envWins.EXA_API_KEY, 'from-env')

  const optsWin = buildKeyEnv({ envFile, keys: { EXA_API_KEY: 'from-options' } })
  assert.equal(optsWin.EXA_API_KEY, 'from-options')

  fs.rmSync(tmpDir, { recursive: true, force: true })
})

// ── DSH entry ──────────────────────────────────────────────────────────────

test('dsh entry exposes apply + buildBalancer and registers expected tools and seam', async () => {
  clearKeys()
  assert.equal(exportedBuildBalancer, buildBalancer)
  const tools = new Map()
  const searchProviders = new Map()
  const fetchProviders = new Map()
  const ctx = {
    tools: { register: (t) => tools.set(t.name, t) },
    web: {
      registerSearchProvider: (p) => searchProviders.set(p.id, p),
      registerFetchProvider: (p) => fetchProviders.set(p.id, p),
    },
    inject: (deps, cb) => {
      assert.deepEqual(deps, ['web'])
      cb(ctx)
    },
  }
  apply(ctx)
  assert.equal(tools.has('balanced_search'), true)
  assert.equal(tools.has('balanced_fetch'), true)
  assert.equal(searchProviders.get('balanced')?.id, 'balanced')
  assert.equal(fetchProviders.get('balanced')?.id, 'balanced')

  // Verify tool execution returns string with presentationMeta-compatible JSON
  globalThis.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body)
    assert.equal(body.max_results, 3)
    assert.equal(body.published_after, '7d')
    return new Response(JSON.stringify({ results: [{ title: 'T', url: 'https://u', snippet: 'S' }] }), { status: 200 })
  }
  process.env.KEENABLE_API_KEY = 'k-test'
  const out = JSON.parse(await tools.get('balanced_search').execute({ query: 'q', max_results: 3, time_range: 'week' }, {}))
  assert.equal(out.provider, 'keenable')
  assert.equal(out.count, 1)
  assert.equal(out.results[0].url, 'https://u')
})

// ── OpenCode entry ─────────────────────────────────────────────────────────

test('opencode entry registers websearch provider, sets default, wraps webfetch, and adds plugin tools', async () => {
  clearKeys()
  assert.equal(opencodePlugin.id, 'dsh-balanced-search')
  assert.equal(typeof opencodePlugin.setup, 'function')

  const wsProviders = new Map()
  let wsDefault = null
  const toolMap = new Map()
  // Seed built-in tools with native-like output and permission behaviour
  const nativeCalls = []
  toolMap.set('webfetch', {
    id: 'webfetch',
    name: 'webfetch',
    description: 'native fetch',
    input: { type: 'object' },
    output: { type: 'object' },
    options: { codemode: false },
    execute: async (input) => {
      nativeCalls.push(input)
      return { output: { contentType: 'text/markdown', output: 'NATIVE:' + input.url }, content: 'NATIVE:' + input.url }
    },
  })
  toolMap.set('websearch', {
    id: 'websearch',
    name: 'websearch',
    description: 'native search',
    input: { type: 'object' },
    options: { codemode: false },
    execute: async () => ({ content: 'NATIVE WS' }),
  })

  const permCalls = []
  const ctx = {
    options: {},
    permission: { assert: async (input) => { permCalls.push(input) } },
    websearch: {
      transform: async (cb) => {
        cb({
          add: (p) => wsProviders.set(p.id, p),
          default: { set: (v) => { wsDefault = v } },
        })
      },
    },
    tool: {
      transform: async (cb) => {
        cb({
          get: (id) => toolMap.get(id),
          add: (t) => toolMap.set(t.name, t),
          update: (id, fn) => { const t = toolMap.get(id); if (t) fn(t) },
          remove: (id) => toolMap.delete(id),
        })
      },
    },
  }

  await opencodePlugin.setup(ctx)
  assert.equal(wsDefault, 'balanced')
  assert.equal(wsProviders.has('balanced'), true)
  assert.equal(toolMap.has('balanced_search'), true)
  assert.equal(toolMap.has('balanced_fetch'), true)

  // Set key and run built-in websearch provider
  process.env.TINYFISH_API_KEY = 'tf-test'
  globalThis.fetch = async (url, opts) => {
    if (url.includes('api.fetch.tinyfish.ai')) {
      return new Response(JSON.stringify({ results: [{ title: 'TF Page', url: 'https://tf.example', text: 'hello full page body' }] }), { status: 200 })
    }
    if (url.includes('api.search.tinyfish.ai')) {
      return new Response(JSON.stringify({ results: [{ title: 'TF', url: 'https://tf.example', snippet: 'hello' }] }), { status: 200 })
    }
    if (url.includes('tavily') || url.includes('exa') || url.includes('keenable') || url.includes('firecrawl') || url.includes('anysearch')) {
      return new Response('fail', { status: 500 })
    }
    throw new Error('unexpected network call ' + url)
  }

  const wsOut = await wsProviders.get('balanced').execute({ query: 'OpenCode' }, { signal: undefined })
  assert.equal(wsOut.length, 1)
  assert.equal(wsOut[0].url, 'https://tf.example')
  assert.equal(wsOut[0].title, 'TF')

  // balanced_search tool + permission assert
  const sOut = JSON.parse((await toolMap.get('balanced_search').execute({ query: 'q2' }, { sessionID: 's1', agent: 'build' })).content)
  assert.equal(sOut.count, 1)
  assert.equal(permCalls.length, 1)
  assert.equal(permCalls[0].action, 'websearch')
  assert.equal(permCalls[0].sessionID, 's1')

  // webfetch takeover: markdown uses pool, html uses native
  const fOut = await toolMap.get('webfetch').execute({ url: 'https://example.com', format: 'markdown' }, { sessionID: 's1' })
  assert.equal(fOut.content.includes('hello'), true)
  assert.equal(fOut.metadata.provider, 'tinyfish')

  const hOut = await toolMap.get('webfetch').execute({ url: 'https://example.com', format: 'html' }, { sessionID: 's1' })
  assert.equal(hOut.content, 'NATIVE:https://example.com')
  assert.equal(nativeCalls.length, 1)
  // When all pool vendors fail, webfetch gracefully falls back to nativeExecute
  globalThis.fetch = async () => new Response('server error', { status: 503 })
  const fbOut = await toolMap.get('webfetch').execute({ url: 'https://fallback.example', format: 'markdown' }, { sessionID: 's1' })
  assert.equal(fbOut.content, 'NATIVE:https://fallback.example')
  assert.equal(nativeCalls.length, 2)

})

// Run
let passed = 0
let failed = 0
try {
  for (const t of tests) {
    clearKeys()
    try {
      await t.fn()
      passed++
      console.log(`✓ ${t.name}`)
    } catch (err) {
      failed++
      console.error(`✗ ${t.name}`)
      console.error(err)
    }
  }
} finally {
  globalThis.fetch = originalFetch
  clearKeys()
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v !== undefined) process.env[k] = v
  }
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exitCode = failed ? 1 : 0
