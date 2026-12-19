import {
  __resetForTests, judge, trip, release, patrol, snapshot, DEFAULTS,
} from '../index.js'

let passed = 0, failed = 0
function eq(a, b, msg) {
  const ok = JSON.stringify(a) === JSON.stringify(b)
  if (ok) { passed++ } else { failed++; console.error('FAIL:', msg, 'expected', b, 'got', a) }
}
function truthy(v, msg) { if (v) passed++; else { failed++; console.error('FAIL:', msg) } }

function fakeAgent(id, opts = {}) {
  const appended = [], cancels = []
  return {
    status: opts.status ?? 'running',
    options: { model: 'm', provider: 'p' },
    session: { id, header: { origin: opts.origin }, append: (t, d) => appended.push({ type: t, data: d }) },
    cancel: (c) => cancels.push(c),
    _appended: appended, _cancels: cancels,
  }
}
const fakeCtx = (agents, pressures) => ({
  agents: { list: () => agents, get: (id) => agents.find((a) => a.session.id === id) },
  sessionProjections: { stateOf: (s, k) => k === 'contextPressure' ? pressures[s.id] : undefined },
})

__resetForTests()
eq(judge({ contextWindow: 256000, projectedTokens: 100000 }).over, false, 'below threshold safe')
eq(DEFAULTS.tripRatio, 1, 'default threshold is the full window')
eq(judge({ contextWindow: 256000, projectedTokens: Math.ceil(256000 * 0.95) }).over, false, '95% is safe')
eq(judge({ contextWindow: 256000, pressureTokens: 256000 }).over, false, 'exact 100% is safe')
eq(judge({ contextWindow: 256000, pressureTokens: 256001 }).reason, 'hard-ceiling', 'strictly over 100% trips')
const inc = judge({ contextWindow: 256000, projectedTokens: 700000, pressureTokens: 699000 })
eq(inc.over, true, '7eab72c4 shape over')
eq(inc.reason, 'hard-ceiling', 'incident reason')
truthy(inc.ratio > 2, 'incident ratio > 2')
eq(judge(undefined).over, false, 'undefined safe')
eq(judge({}).over, false, 'empty safe')
eq(judge({ contextWindow: 1 }).over, false, 'no pressure safe')

__resetForTests()
{
  const a = fakeAgent('s1')
  const ctx = fakeCtx([a], {})
  const v = { over: true, numerator: 700000, denominator: 256000, ratio: 2.73, reason: 'hard-ceiling' }
  const r1 = trip(ctx, a, v); const r2 = trip(ctx, a, v)
  truthy(r1 === r2, 'trip idempotent')
  eq(a._appended.length, 0, 'no custom session event: history remains portable')
  eq(a._cancels[0].kind, 'hook', 'hook cancel cause')
  truthy(a._cancels[0].reason.includes('700000'), 'cancellation preserves numerator')
  truthy(a._cancels[0].reason.includes('上下文守卫'), 'Chinese cancellation names guard')
}

__resetForTests()
{
  const safe = fakeAgent('safe'), hot = fakeAgent('hot'), parked = fakeAgent('parked')
  const ctx = fakeCtx([safe, hot, parked], {
    safe: { contextWindow: 256000, projectedTokens: 50000 },
    hot: { contextWindow: 256000, projectedTokens: 260000 },
    parked: { contextWindow: 256000, projectedTokens: 900000 },
  })
  patrol(ctx)
  eq(safe._cancels.length, 0, 'safe untouched')
  eq(hot._cancels.length, 1, 'hot cancelled')
  eq(parked._cancels.length, 1, 'parked cancelled')
  patrol(ctx)
  eq(hot._appended.length, 0, 'no custom event on repeated patrol')
  eq(hot._cancels.length, 1, 'same activity is not cancelled twice')
}

__resetForTests()
{
  const a = fakeAgent('a'); const p = { a: { contextWindow: 256000, projectedTokens: 300000 } }
  const ctx = fakeCtx([a], p)
  patrol(ctx); eq(a._cancels.length, 1, 'tripped once')
  a.status = 'idle'; patrol(ctx); a.status = 'running'; patrol(ctx)
  eq(a._cancels.length, 2, 'new activity after idle cancelled once')
  patrol(ctx); eq(a._cancels.length, 2, 'not repeated inside that activity')
  p.a = { contextWindow: 256000, projectedTokens: 68200 }
  a.status = 'idle'; patrol(ctx); a.status = 'running'; patrol(ctx)
  eq(a._cancels.length, 2, 'manual compaction: no further cancel')
  eq(snapshot(ctx)[0].tripped, null, 'manual compaction: parking auto-released')
}

__resetForTests()
{
  const a = fakeAgent('a'); const p = { a: { contextWindow: 262144, projectedTokens: 348270 } }
  const ctx = fakeCtx([a], p)
  patrol(ctx); p.a = { contextWindow: 1000000, projectedTokens: 348270 }
  patrol(ctx); eq(snapshot(ctx)[0].tripped, null, '1M window auto-releases')
  patrol(ctx); eq(a._cancels.length, 1, '1M window: no further cancel')
  patrol(ctx); delete p.a; eq(snapshot(ctx)[0].tripped, null, 'missing measurement stays released')
}

__resetForTests()
{
  const a = fakeAgent('s1')
  const ctx = fakeCtx([a], { s1: { contextWindow: 100, projectedTokens: 200 } })
  patrol(ctx)
  eq(a._cancels.length, 1, 'tripped')
  eq(release('s1'), true, 'release true')
  eq(release('s1'), false, 'release idempotent false')
  patrol(ctx)
  eq(a._cancels.length, 2, 're-trips after release when still over')
}

__resetForTests()
{
  const a = fakeAgent('a'), b = fakeAgent('b', { status: 'idle' })
  const ctx = fakeCtx([a, b], { a: { contextWindow: 256000, projectedTokens: 128000 } })
  const rows = snapshot(ctx)
  eq(rows.length, 2, 'snapshot all')
  eq(rows.find(r => r.sessionId === 'a').over, false, 'a safe at 50%')
  eq(rows.find(r => r.sessionId === 'b').pressure, undefined, 'b unmeasured')
}

__resetForTests()
{
  const GPT = { provider: 'g', model: 'm', contextWindow: 262144 }
  const a = fakeAgent('a')
  const log = [{ type: 'request/context', data: GPT, time: Date.now() }, { type: 'model/selection', data: { provider: 'tx', model: 'd' }, time: Date.now() }]
  a.session.eventAt = (i) => log[i]
  Object.defineProperty(a.session, 'seq', { get: () => log.length })
  a.session.requestContext = () => GPT
  const ctx = fakeCtx([a], { a: { contextWindow: 262144, projectedTokens: 790112 } })
  patrol(ctx)
  eq(a._cancels.length, 0, 'stale route window never cancels')
  eq(snapshot(ctx)[0].staleRoute, true, 'snapshot reports staleRoute')
  log.push({ type: 'request/context', data: { provider: 'tx', model: 'd', contextWindow: 1000000 }, time: Date.now() })
  a.session.requestContext = () => log[log.length - 1].data
  ctx.sessionProjections.stateOf = (s, k) => k === 'contextPressure' ? { contextWindow: 1000000, projectedTokens: 790112 } : undefined
  patrol(ctx)
  eq(a._cancels.length, 0, 'fresh 1M window keeps 790K safe')
  log.push({ type: 'compaction/start', data: {}, time: Date.now() })
  ctx.sessionProjections.stateOf = (s, k) => k === 'contextPressure' ? { contextWindow: 1000000, projectedTokens: 1200000 } : undefined
  patrol(ctx)
  eq(a._cancels.length, 0, 'in-flight compaction is never cancelled')
}

console.log('passed:', passed, 'failed:', failed)
process.exit(failed === 0 ? 0 : 1)
