// Node smoke tests for the dsh-context-guardian host half.
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  __resetForTests,
  judge,
  trip,
  release,
  patrol,
  snapshot,
  inspectRoute,
  DEFAULTS,
} from '../index.js'

function fakeAgent(id, pressure, opts = {}) {
  const appended = []
  const cancels = []
  const agent = {
    status: opts.status ?? 'running',
    options: { model: opts.model ?? 'm', provider: opts.provider ?? 'p' },
    session: {
      id,
      header: { origin: opts.origin },
      append: (type, data) => appended.push({ type, data }),
    },
    cancel: (cause) => cancels.push(cause),
    _appended: appended,
    _cancels: cancels,
  }
  return agent
}

function fakeCtx(agents, pressures) {
  return {
    agents: { list: () => agents, get: (id) => agents.find((a) => a.session.id === id) },
    sessionProjections: {
      stateOf: (session, key) => key === 'contextPressure' ? pressures[session.id] : undefined,
    },
  }
}

/** Give a fake agent a session log shaped like the real Session (eventAt/seq/requestContext). */
function withLog(agent, events) {
  const session = agent.session
  session.events = events
  Object.defineProperty(session, 'seq', { get: () => session.events.length, configurable: true })
  session.eventAt = (i) => session.events[i]
  session.requestContext = () => {
    for (let i = session.events.length - 1; i >= 0; i--) {
      if (session.events[i].type === 'request/context') return session.events[i].data
    }
    return undefined
  }
  return agent
}
const ev = (type, data = {}, time = Date.now()) => ({ type, data, time })
const GPT = { provider: 'yapi-gpt-default', model: 'gpt-6.1-sol', contextWindow: 262144 }
const TX = { provider: 'tx', model: 'deepseek-v4.1-flash', contextWindow: 1000000 }
const TX_SEL = { provider: 'tx', model: 'deepseek-v4.1-flash' }

beforeEach(() => __resetForTests())

test('judge: below threshold is safe', () => {
  const v = judge({ contextWindow: 256000, projectedTokens: 100000 })
  assert.equal(v.over, false)
  assert.ok(Math.abs(v.ratio - 100000 / 256000) < 1e-9)
})

test('judge: 95% is safe under the default full-window threshold', () => {
  const v = judge({ contextWindow: 256000, projectedTokens: Math.ceil(256000 * 0.95) })
  assert.equal(v.over, false)
  assert.equal(v.reason, undefined)
})

test('judge: reaching exactly 100% does not trip', () => {
  const v = judge({ contextWindow: 256000, pressureTokens: 256000 })
  assert.equal(v.over, false)
  assert.equal(v.reason, undefined)
  assert.equal(v.ratio, 1)
})

test('judge: strictly above 100% trips by hard ceiling', () => {
  const v = judge({ contextWindow: 256000, pressureTokens: 256001 })
  assert.equal(v.over, true)
  assert.equal(v.reason, 'hard-ceiling')
})

test('judge: over 100% always trips even with the projected shadow price', () => {
  // The 7eab72c4 incident shape: provider kept answering past the window.
  const v = judge({ contextWindow: 256000, projectedTokens: 700000, pressureTokens: 699000 })
  assert.equal(v.over, true)
  assert.equal(v.reason, 'hard-ceiling')
  assert.ok(v.ratio > 2)
})

test('judge: missing window or pressure is safe', () => {
  assert.equal(judge(undefined).over, false)
  assert.equal(judge({}).over, false)
  assert.equal(judge({ contextWindow: 256000 }).over, false)
  assert.equal(judge({ projectedTokens: 100 }).over, false)
})

test('trip: never appends a custom event, cancels with Chinese cause, parks once', () => {
  const agent = fakeAgent('s1', undefined)
  const ctx = fakeCtx([agent], {})
  const verdict = { over: true, numerator: 700000, denominator: 256000, ratio: 2.73, reason: 'hard-ceiling' }
  const rec1 = trip(ctx, agent, verdict)
  const rec2 = trip(ctx, agent, verdict)
  assert.equal(rec1, rec2, 'second trip returns the same record')
  assert.equal(agent._appended.length, 0, 'no custom event; append has no ignorable option')
  assert.equal(agent._cancels.length, 1)
  assert.equal(agent._cancels[0].kind, 'hook')
})

test('patrol: trips over-line sessions once and never re-cancels inside one activity', () => {
  const safe = fakeAgent('safe')
  const hot = fakeAgent('hot')
  const parked = fakeAgent('parked', undefined, { status: 'running' })
  const ctx = fakeCtx([safe, hot, parked], {
    safe: { contextWindow: 256000, projectedTokens: 50000 },
    hot: { contextWindow: 256000, projectedTokens: 260000 },
    parked: { contextWindow: 256000, projectedTokens: 900000 },
  })
  patrol(ctx)
  assert.equal(safe._cancels.length, 0)
  assert.equal(hot._cancels.length, 1)
  assert.equal(parked._cancels.length, 1)
  // Second pass inside the same activity: no repeated cancellation.
  patrol(ctx)
  assert.equal(hot._appended.length, 0)
  assert.equal(hot._cancels.length, 1, 'same activity is not cancelled twice')
  assert.equal(parked._cancels.length, 1)
})

test('patrol: still-over parked session is cancelled once per NEW activity after idle', () => {
  const a = fakeAgent('a', undefined, { status: 'running' })
  const ctx = fakeCtx([a], { a: { contextWindow: 256000, projectedTokens: 300000 } })
  patrol(ctx)
  assert.equal(a._cancels.length, 1)
  a.status = 'idle'; patrol(ctx)
  assert.equal(a._cancels.length, 1, 'idle never cancels')
  a.status = 'running'; patrol(ctx)
  assert.equal(a._cancels.length, 2, 'new activity after idle is cancelled')
  assert.match(a._cancels[1].reason, /300000/, 'reason carries the CURRENT numbers')
  patrol(ctx)
  assert.equal(a._cancels.length, 2, 'not repeated within that activity')
})

test('patrol: manual compaction auto-releases the parking and stops cancelling', () => {
  const a = fakeAgent('a', undefined, { status: 'running' })
  const pressures = { a: { contextWindow: 262144, projectedTokens: 348270 } }
  const ctx = fakeCtx([a], pressures)
  patrol(ctx)
  assert.equal(snapshot(ctx)[0].tripped !== null, true)
  pressures.a = { contextWindow: 262144, projectedTokens: 68200 } // 用户手动压缩后 27%
  a.status = 'idle'; patrol(ctx); a.status = 'running'; patrol(ctx)
  assert.equal(a._cancels.length, 1, 'no cancellation after recovery')
  assert.equal(snapshot(ctx)[0].tripped, null, 'parking record is gone')
})

test('patrol: switching to a larger window auto-releases the parking', () => {
  const a = fakeAgent('a', undefined, { status: 'running' })
  const pressures = { a: { contextWindow: 262144, projectedTokens: 348270 } }
  const ctx = fakeCtx([a], pressures)
  patrol(ctx)
  pressures.a = { contextWindow: 1000000, projectedTokens: 348270 } // 切到 1M
  patrol(ctx)
  assert.equal(a._cancels.length, 1)
  assert.equal(snapshot(ctx)[0].tripped, null)
})

test('patrol: a vanished measurement fails open', () => {
  const a = fakeAgent('a', undefined, { status: 'running' })
  const pressures = { a: { contextWindow: 262144, projectedTokens: 348270 } }
  const ctx = fakeCtx([a], pressures)
  patrol(ctx)
  delete pressures.a
  a.status = 'idle'; patrol(ctx); a.status = 'running'; patrol(ctx)
  assert.equal(a._cancels.length, 1)
  assert.equal(snapshot(ctx)[0].tripped, null)
})

test('snapshot: stale parking is reconciled on read', () => {
  const a = fakeAgent('a', undefined, { status: 'running' })
  const pressures = { a: { contextWindow: 262144, projectedTokens: 348270 } }
  const ctx = fakeCtx([a], pressures)
  patrol(ctx)
  pressures.a = { contextWindow: 262144, projectedTokens: 1000 }
  assert.equal(snapshot(ctx)[0].tripped, null, 'banner would disappear without a manual release')
})

test('release: unparks the session', () => {
  const agent = fakeAgent('s1')
  const ctx = fakeCtx([agent], { s1: { contextWindow: 100, projectedTokens: 200 } })
  patrol(ctx)
  assert.equal(agent._cancels.length, 1)
  assert.equal(release('s1'), true)
  assert.equal(release('s1'), false)
  // After release the next patrol trips again if still over (fresh record).
  patrol(ctx)
  assert.equal(agent._cancels.length, 2)
})

test('snapshot: reports every live agent with numbers', () => {
  const a = fakeAgent('a')
  const b = fakeAgent('b', undefined, { status: 'idle' })
  const ctx = fakeCtx([a, b], {
    a: { contextWindow: 256000, projectedTokens: 128000, pressureTokens: 127000 },
  })
  const rows = snapshot(ctx)
  assert.equal(rows.length, 2)
  const ra = rows.find((r) => r.sessionId === 'a')
  assert.equal(ra.pressure.contextWindow, 256000)
  assert.equal(ra.over, false)
  assert.ok(Math.abs(ra.ratio - 0.5) < 1e-9)
  const rb = rows.find((r) => r.sessionId === 'b')
  assert.equal(rb.pressure, undefined)
  assert.equal(rb.over, false)
})

test('inspectRoute: selection that differs from the last routed request is stale', () => {
  const a = withLog(fakeAgent('a'), [ev('request/context', GPT), ev('model/selection', TX_SEL)])
  assert.deepEqual(inspectRoute(a), { staleRoute: true, compacting: false })
})

test('inspectRoute: effort-only change or same route is not stale', () => {
  const a = withLog(fakeAgent('a'), [ev('request/context', GPT), ev('model/selection', { provider: GPT.provider, model: GPT.model, reasoningEffort: 'high' })])
  assert.equal(inspectRoute(a).staleRoute, false)
})

test('inspectRoute: a request sent after the selection makes the route current', () => {
  const a = withLog(fakeAgent('a'), [ev('request/context', GPT), ev('model/selection', TX_SEL), ev('request/context', TX)])
  assert.equal(inspectRoute(a).staleRoute, false)
})

test('inspectRoute: unreadable logs fail open', () => {
  assert.deepEqual(inspectRoute(fakeAgent('a')), { staleRoute: false, compacting: false })
  const broken = fakeAgent('b'); broken.session.eventAt = () => { throw new Error('boom') }
  Object.defineProperty(broken.session, 'seq', { get: () => 5 })
  assert.deepEqual(inspectRoute(broken), { staleRoute: false, compacting: false })
})

test('patrol: stale window after a model switch never trips (the 5014c4a1 deadlock)', () => {
  const a = withLog(fakeAgent('a', undefined, { status: 'running' }), [ev('request/context', GPT), ev('model/selection', TX_SEL)])
  const ctx = fakeCtx([a], { a: { contextWindow: 262144, projectedTokens: 790112 } })
  patrol(ctx)
  assert.equal(a._cancels.length, 0, 'no cancellation against a window from the old route')
  const row = snapshot(ctx)[0]
  assert.equal(row.staleRoute, true)
  assert.equal(row.tripped, null)
})

test('patrol: parked session is released once the user switches route', () => {
  const a = withLog(fakeAgent('a', undefined, { status: 'running' }), [ev('request/context', GPT)])
  const ctx = fakeCtx([a], { a: { contextWindow: 262144, projectedTokens: 790112 } })
  patrol(ctx)
  assert.equal(a._cancels.length, 1)
  a.session.events.push(ev('model/selection', TX_SEL))
  a.status = 'idle'; patrol(ctx); a.status = 'running'; patrol(ctx)
  assert.equal(a._cancels.length, 1)
  assert.equal(snapshot(ctx)[0].tripped, null)
})

test('patrol: after the first request on the new route, the NEW window decides', () => {
  const a = withLog(fakeAgent('a', undefined, { status: 'running' }), [ev('request/context', GPT), ev('model/selection', TX_SEL)])
  const pressures = { a: { contextWindow: 262144, projectedTokens: 790112 } }
  const ctx = fakeCtx([a], pressures)
  patrol(ctx); assert.equal(a._cancels.length, 0)
  // 请求发出后窗口刷新为 1M：790K 在 1M 内，仍然放行。
  a.session.events.push(ev('request/context', TX)); pressures.a = { contextWindow: 1000000, projectedTokens: 790112 }
  patrol(ctx); assert.equal(a._cancels.length, 0)
  // 但若新窗口同样被超出，则照常停止。
  pressures.a = { contextWindow: 1000000, projectedTokens: 1100000 }
  patrol(ctx); assert.equal(a._cancels.length, 1)
})

test('patrol: never cancels while Harness compaction is in flight', () => {
  const a = withLog(fakeAgent('a', undefined, { status: 'running' }), [ev('request/context', GPT), ev('compaction/start', { compactionId: 'c1' })])
  const ctx = fakeCtx([a], { a: { contextWindow: 262144, projectedTokens: 790112 } })
  patrol(ctx)
  assert.equal(a._cancels.length, 0, 'compaction gets to finish')
  assert.equal(snapshot(ctx)[0].compacting, true)
  a.session.events.push(ev('compaction/end', { compactionId: 'c1', error: 'x' }))
  patrol(ctx)
  assert.equal(a._cancels.length, 1, 'still over after compaction ended: stop as usual')
})

test('patrol: parked over-100% session is not re-cancelled for activity during compaction', () => {
  const a = withLog(fakeAgent('a', undefined, { status: 'running' }), [ev('request/context', GPT)])
  const ctx = fakeCtx([a], { a: { contextWindow: 262144, projectedTokens: 790112 } })
  patrol(ctx)
  assert.equal(a._cancels.length, 1)
  a.status = 'idle'; patrol(ctx)
  a.status = 'running'
  a.session.events.push(ev('compaction/start', { compactionId: 'c1' }))
  patrol(ctx)
  assert.equal(a._cancels.length, 1, 'new activity during compaction is not cancelled')
  assert.equal(snapshot(ctx)[0].compacting, true)
  a.session.events.push(ev('compaction/end', { compactionId: 'c1' }))
  patrol(ctx)
  assert.equal(a._cancels.length, 2, 'still over after compaction ends: new activity stops as usual')
})

test('patrol: a long-running compaction still shields a session over 100%', () => {
  const old = Date.now() - 10 * 60 * 1000
  const a = withLog(fakeAgent('a', undefined, { status: 'running' }), [ev('request/context', GPT), ev('compaction/start', { compactionId: 'c1' }, old)])
  const ctx = fakeCtx([a], { a: { contextWindow: 262144, projectedTokens: 790112 } })
  patrol(ctx)
  assert.equal(a._cancels.length, 0, 'slow summarization is still compaction in flight')
  assert.equal(snapshot(ctx)[0].compacting, true)
  a.session.events.push(ev('compaction/end', { compactionId: 'c1' }))
  patrol(ctx)
  assert.equal(a._cancels.length, 1)
})

test('patrol: a later session/end-seed boundary retires an older unmatched compaction/start', () => {
  const old = Date.now() - 10 * 60 * 1000
  const a = withLog(fakeAgent('a', undefined, { status: 'running' }), [
    ev('request/context', GPT),
    ev('compaction/start', { compactionId: 'c1' }, old),
    ev('session/end-seed'),
  ])
  const ctx = fakeCtx([a], { a: { contextWindow: 262144, projectedTokens: 790112 } })
  assert.equal(inspectRoute(a).compacting, false)
  patrol(ctx)
  assert.equal(a._cancels.length, 1)
})
