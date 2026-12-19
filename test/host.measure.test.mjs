// Tests for DSH-measured occupancy, the compaction-model route and persisted settings.
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  __resetForTests, apply, patrol, snapshot, measuredTokens, recentRoutes, parseConfigPatch, settingsPath, DEFAULTS,
} from '../index.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'guardian-'))
process.env.DSH_CONTEXT_GUARDIAN_SETTINGS = path.join(tmp, 'settings.json')

function agent(id, status = 'running') {
  const cancels = []
  const events = []
  const session = {
    id, header: {}, events,
    get seq() { return events.length },
    eventAt: (i) => events[i],
    requestContext: () => { for (let i = events.length - 1; i >= 0; i--) if (events[i].type === 'request/context') return events[i].data },
  }
  return { status, options: { provider: 'p', model: 'm' }, session, cancel: (c) => cancels.push(c), _cancels: cancels }
}

function world({ pressure, measured, window = 262144 } = {}) {
  const a = agent('a')
  a.session.events.push({ type: 'request/context', data: { provider: 'tx', model: 'd', contextWindow: window }, time: Date.now() })
  const state = { pressure, measured, calls: 0 }
  const routes = new Map()
  const handlers = {}
  const services = {
    tokenMeter: { measure: () => { state.calls++; return { totalTokens: state.measured } } },
  }
  const ctx = {
    agents: { list: () => [a], get: (id) => (id === 'a' ? a : undefined) },
    sessionProjections: { stateOf: (s, k) => (k === 'contextPressure' ? state.pressure : undefined) },
    connection: { fetch: { register: (r) => routes.set(r.path, r) } },
    on: (name, fn) => { handlers[name] = fn },
    get: (n) => services[n],
    logger: { info() {}, warn() {} },
  }
  return { a, state, ctx, routes, handlers, services }
}

beforeEach(() => {
  __resetForTests()
  fs.rmSync(settingsPath(), { force: true })
})

test('stale post-compaction projection is overruled by DSH measurement (the df304639 case)', () => {
  const w = world({ pressure: { contextWindow: 262144, projectedTokens: 262200 }, measured: 92100 })
  patrol(w.ctx)
  assert.equal(w.a._cancels.length, 0)
  const row = snapshot(w.ctx, { measureFor: 'a' })[0]
  assert.equal(row.over, false)
  assert.equal(row.pressure.measuredTokens, 92100)
  assert.equal(row.pressure.projectedTokens, 262200)
  assert.ok(Math.abs(row.ratio - 92100 / 262144) < 1e-9)
})

test('a genuinely oversized session still trips, and the reason says what was measured', () => {
  const w = world({ pressure: { contextWindow: 262144, projectedTokens: 790112 }, measured: 790112 })
  patrol(w.ctx)
  assert.equal(w.a._cancels.length, 1)
  assert.match(w.a._cancels[0].reason, /DSH 实时测量/)
  assert.match(w.a._cancels[0].reason, /790112/)
  assert.doesNotMatch(w.a._cancels[0].reason, /预测/)
})

test('without a token meter the projection decides, labelled as an estimate', () => {
  const w = world({ pressure: { contextWindow: 262144, projectedTokens: 262200 } })
  delete w.services.tokenMeter
  patrol(w.ctx)
  assert.equal(w.a._cancels.length, 1)
  assert.match(w.a._cancels[0].reason, /服务商用量采样估算/)
})

test('the strict 100% boundary applies to the confirmed measurement too', () => {
  const w = world({ pressure: { contextWindow: 262144, projectedTokens: 262145 }, measured: 262144 })
  patrol(w.ctx)
  assert.equal(w.a._cancels.length, 0, 'measured exactly 100% is safe even when the projection is over')
  w.state.measured = 262145
  w.a.session.events.push({ type: 'user/message', data: {}, time: Date.now() })
  patrol(w.ctx)
  assert.equal(w.a._cancels.length, 1, 'measured above 100% trips')
  assert.match(w.a._cancels[0].reason, /DSH 实时测量/)
})

test('a parked session is released as soon as the measurement drops', () => {
  const w = world({ pressure: { contextWindow: 262144, projectedTokens: 790112 }, measured: 790112 })
  patrol(w.ctx)
  assert.ok(snapshot(w.ctx)[0].tripped)
  w.state.measured = 90000
  w.a.session.events.push({ type: 'user/message', data: {}, time: Date.now() })
  assert.equal(snapshot(w.ctx)[0].tripped, null)
})

test('measurement is cached per log length', () => {
  const w = world({ pressure: { contextWindow: 262144, projectedTokens: 790112 }, measured: 100 })
  assert.equal(measuredTokens(w.ctx, w.a), 100)
  assert.equal(measuredTokens(w.ctx, w.a), 100)
  assert.equal(w.state.calls, 1)
  w.a.session.events.push({ type: 'user/message', data: {}, time: Date.now() })
  assert.equal(measuredTokens(w.ctx, w.a), 100)
  assert.equal(w.state.calls, 2)
})

test('an unusable measurement is ignored', () => {
  const w = world({ pressure: { contextWindow: 262144, projectedTokens: 1 }, measured: Number.NaN })
  assert.equal(measuredTokens(w.ctx, w.a), undefined)
})

test('recentRoutes lists unique routes newest first', () => {
  const a = agent('r')
  const e = a.session.events
  e.push({ type: 'request/context', data: { provider: 'g', model: 'm1', contextWindow: 1 } })
  e.push({ type: 'model/selection', data: { provider: 'tx', model: 'd' } })
  e.push({ type: 'request/context', data: { provider: 'g', model: 'm1', contextWindow: 1 } })
  e.push({ type: 'user/message', data: {} })
  assert.deepEqual(recentRoutes(a).map((r) => r.provider + '/' + r.model), ['g/m1', 'tx/d'])
})

test('parseConfigPatch validates every field', () => {
  const base = { tripRatio: DEFAULTS.tripRatio, hardCeiling: true, compaction: { mode: 'off', provider: '', model: '' } }
  assert.equal(parseConfigPatch({ tripRatio: 2 }, base).ok, false)
  assert.equal(parseConfigPatch({ tripRatio: 0.95 }, base).ok, false)
  assert.equal(parseConfigPatch({ hardCeiling: 'yes' }, base).ok, false)
  assert.equal(parseConfigPatch({ hardCeiling: false }, base).ok, false)
  assert.equal(parseConfigPatch({ compaction: 'x' }, base).ok, false)
  assert.equal(parseConfigPatch({ compaction: { mode: 'sometimes' } }, base).ok, false)
  assert.equal(parseConfigPatch({ compaction: { mode: 'always' } }, base).code, 'config/incomplete-compaction')
  assert.equal(parseConfigPatch({ compaction: { provider: 'a\nb' } }, base).ok, false)
  assert.equal(parseConfigPatch({ compaction: { provider: 'x'.repeat(201) } }, base).ok, false)
  const good = parseConfigPatch({ compaction: { mode: 'overflow', provider: ' tx ', model: 'd' } }, base)
  assert.equal(good.ok, true)
  assert.deepEqual(good.next.compaction, { mode: 'overflow', provider: 'tx', model: 'd' })
  assert.equal(base.compaction.mode, 'off', 'the base is never mutated')
})

async function post(w, body) {
  const route = w.routes.get('/api/dsh-context-guardian.config')
  const res = await route.fetch(new Request('http://x/api/dsh-context-guardian.config', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }))
  return { status: res.status, body: await res.json() }
}

test('config route saves, persists across a reload, and refuses bad input', async () => {
  const w = world()
  apply(w.ctx)
  assert.equal((await post(w, { compaction: { mode: 'always' } })).status, 400)
  const saved = await post(w, { compaction: { mode: 'overflow', provider: 'tx', model: 'deepseek-v4.1-flash' } })
  assert.equal(saved.status, 200)
  assert.equal(saved.body.value.config.compaction.mode, 'overflow')
  assert.equal(JSON.parse(fs.readFileSync(settingsPath(), 'utf8')).compaction.model, 'deepseek-v4.1-flash')
  __resetForTests()
  const again = world()
  apply(again.ctx)
  const res = await again.routes.get('/api/dsh-context-guardian.status').fetch(new Request('http://x/api/dsh-context-guardian.status'))
  assert.equal((await res.json()).value.config.compaction.provider, 'tx')
})

test('a damaged settings file leaves the defaults in force', async () => {
  fs.writeFileSync(settingsPath(), '{not json')
  const w = world()
  apply(w.ctx)
  const res = await w.routes.get('/api/dsh-context-guardian.status').fetch(new Request('http://x/api/dsh-context-guardian.status'))
  assert.equal((await res.json()).value.config.compaction.mode, 'off')
})

test('a setting that cannot be saved is not applied', async () => {
  const blocker = path.join(tmp, 'blocker')
  fs.writeFileSync(blocker, 'file')
  process.env.DSH_CONTEXT_GUARDIAN_SETTINGS = path.join(blocker, 'settings.json')
  try {
    const w = world()
    apply(w.ctx)
    const res = await post(w, { compaction: { mode: 'overflow', provider: 'tx', model: 'deepseek-v4.1-flash' } })
    assert.equal(res.status, 500)
    const status = await w.routes.get('/api/dsh-context-guardian.status').fetch(new Request('http://x/s'))
    assert.equal((await status.json()).value.config.compaction.mode, 'off')
  } finally {
    process.env.DSH_CONTEXT_GUARDIAN_SETTINGS = path.join(tmp, 'settings.json')
  }
})

test('legacy warning settings migrate to the fixed strict-over-100% rule', async () => {
  fs.writeFileSync(settingsPath(), JSON.stringify({
    version: 1,
    tripRatio: 0.95,
    hardCeiling: false,
    compaction: { mode: 'always', provider: 'tx', model: 'deepseek-v4.1-flash' },
  }))
  const w = world()
  apply(w.ctx)
  const res = await w.routes.get('/api/dsh-context-guardian.status').fetch(new Request('http://x/s'))
  const saved = (await res.json()).value.config
  assert.equal(saved.tripRatio, 1)
  assert.equal(saved.hardCeiling, true)
  assert.equal(saved.compaction.mode, 'always')
  const res2 = await post(w, { tripRatio: 0.95 })
  assert.equal(res2.status, 400)
})

/** A fake llm whose stream runs the registered llm/stream listener, like the real waterfall. */
function llmWorld({ window = 262144, measured = 100000 } = {}) {
  const w = world({ pressure: { contextWindow: window, projectedTokens: 1 }, measured })
  const served = []
  async function* base(o) { served.push(o.provider + '/' + o.model); yield { type: 'finish', route: o.provider + '/' + o.model } }
  w.services.llm = {
    resolveModelInfo: async () => ({ context: { contextWindow: window } }),
    stream: (o) => w.handlers['llm/stream'](o, () => base(o)),
  }
  apply(w.ctx)
  w.served = served
  return w
}
const compact = (extra = {}) => ({ purpose: 'compaction', sessionId: 'a', provider: 'gpt', model: 'sol', maxTokens: 65536, messages: [], ...extra })
async function run(w, options) {
  const out = []
  for await (const chunk of w.services.llm.stream(options)) out.push(chunk.route)
  return out
}

test('compaction model: off keeps the original route', async () => {
  const w = llmWorld()
  assert.deepEqual(await run(w, compact()), ['gpt/sol'])
})

test('compaction model: always reroutes only compaction calls, once, without recursion', async () => {
  const w = llmWorld()
  await post(w, { compaction: { mode: 'always', provider: 'tx', model: 'd' } })
  assert.deepEqual(await run(w, compact()), ['tx/d'])
  assert.deepEqual(w.served, ['tx/d'], 'the original route was never dispatched')
  assert.deepEqual(await run(w, compact({ purpose: undefined })), ['gpt/sol'], 'normal requests are untouched')
  assert.deepEqual(await run(w, compact({ provider: 'tx', model: 'd' })), ['tx/d'])
})

test('compaction model: overflow reroutes only when the summarizer cannot hold the context', async () => {
  const small = llmWorld({ window: 262144, measured: 100000 })
  await post(small, { compaction: { mode: 'overflow', provider: 'tx', model: 'd' } })
  assert.deepEqual(await run(small, compact()), ['gpt/sol'], '100K + 64K output fits in 262K')
  const big = llmWorld({ window: 262144, measured: 250000 })
  await post(big, { compaction: { mode: 'overflow', provider: 'tx', model: 'd' } })
  assert.deepEqual(await run(big, compact()), ['tx/d'], '250K + 64K output does not fit in 262K')
  const status = await big.routes.get('/api/dsh-context-guardian.status').fetch(new Request('http://x/s'))
  const body = await status.json()
  assert.equal(body.value.lastCompaction.to, 'tx/d')
  assert.equal(body.value.lastCompaction.from, 'gpt/sol')
})

test('compaction model: unanswerable questions keep Harness behaviour', async () => {
  const w = llmWorld({ measured: 250000 })
  await post(w, { compaction: { mode: 'overflow', provider: 'tx', model: 'd' } })
  w.services.llm.resolveModelInfo = async () => { throw new Error('boom') }
  assert.deepEqual(await run(w, compact()), ['gpt/sol'])
  w.services.llm.resolveModelInfo = async () => ({})
  assert.deepEqual(await run(w, compact()), ['gpt/sol'])
  delete w.services.tokenMeter
  w.services.llm.resolveModelInfo = async () => ({ context: { contextWindow: 262144 } })
  assert.deepEqual(await run(w, compact()), ['gpt/sol'])
})
