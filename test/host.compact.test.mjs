// Tests for the guard's manual-compaction entry (the button in the overflow dialog).
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { __resetForTests, apply, patrol, snapshot, startCompaction, describeCompactionError } from '../index.js'

process.env.DSH_CONTEXT_GUARDIAN_SETTINGS = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'guardian-c-')), 's.json')

function world({ status = 'idle', engine } = {}) {
  const cancels = []
  const events = [{ type: 'request/context', data: { provider: 'tx', model: 'd', contextWindow: 262144 }, time: Date.now() }]
  const session = {
    id: 'a', header: {}, events,
    get seq() { return events.length },
    eventAt: (i) => events[i],
    requestContext: () => events[0].data,
  }
  const a = { status, options: {}, session, cancel: (c) => cancels.push(c), _cancels: cancels }
  const state = { measured: 790112 }
  const services = { tokenMeter: { measure: () => ({ totalTokens: state.measured }) }, ...(engine ? { compaction: engine } : {}) }
  const routes = new Map()
  const ctx = {
    agents: { list: () => [a], get: (id) => (id === 'a' ? a : undefined) },
    sessionProjections: { stateOf: (s, k) => (k === 'contextPressure' ? { contextWindow: 262144, projectedTokens: 790112 } : undefined) },
    connection: { fetch: { register: (r) => routes.set(r.path, r) } },
    on() {}, get: (n) => services[n], logger: { info() {}, warn() {} },
  }
  return { a, ctx, state, routes }
}
const tick = () => new Promise((r) => setTimeout(r, 5))
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b }); return { promise, resolve, reject } }

beforeEach(() => __resetForTests())

test('compaction runs in the background and releases the parking once the session is small', async () => {
  const gate = deferred()
  const w = world({ engine: { compactNow: async (agent, signal) => { assert.ok(signal instanceof AbortSignal); await gate.promise; w.state.measured = 90000; w.a.session.events.push({ type: 'user/message', data: {}, time: Date.now() }); return { ok: true } } } })
  patrol(w.ctx)
  assert.ok(snapshot(w.ctx)[0].tripped, 'parked first')
  startCompaction(w.ctx, w.a)
  assert.equal(snapshot(w.ctx)[0].compactJob.state, 'running')
  gate.resolve()
  await tick()
  const row = snapshot(w.ctx)[0]
  assert.equal(row.compactJob.state, 'done')
  assert.equal(row.tripped, null)
  assert.equal(row.pressure.measuredTokens, 90000)
})

test('the patrol never cancels a compaction this plugin started', async () => {
  const gate = deferred()
  const w = world({ engine: { compactNow: () => gate.promise } })
  patrol(w.ctx)
  assert.equal(w.a._cancels.length, 1)
  startCompaction(w.ctx, w.a)
  w.a.status = 'maintenance'
  patrol(w.ctx); patrol(w.ctx)
  assert.equal(w.a._cancels.length, 1, 'compaction is left alone while it runs')
  gate.resolve(null)
  await tick()
  assert.equal(snapshot(w.ctx)[0].compactJob.empty, true)
})

test('a running session, a missing service and a double start are refused with reasons', async () => {
  const busy = world({ status: 'running', engine: { compactNow: async () => ({}) } })
  assert.throws(() => startCompaction(busy.ctx, busy.a), (e) => e.code === 'compact/busy' && e.status === 409 && /先停止/.test(e.message))
  const none = world()
  assert.throws(() => startCompaction(none.ctx, none.a), (e) => e.code === 'compact/unsupported' && e.status === 501)
  const gate = deferred()
  const twice = world({ engine: { compactNow: () => gate.promise } })
  startCompaction(twice.ctx, twice.a)
  assert.throws(() => startCompaction(twice.ctx, twice.a), (e) => e.code === 'compact/running')
  gate.resolve(null); await tick()
})

test('a failed compaction reports the reason in Chinese plus the provider cause', async () => {
  const cause = new Error("Unsupported value: 'none' is not supported with the 'gpt-6.1-sol' model")
  const error = Object.assign(new Error('manual compaction could not produce a smaller summary', { cause }), { code: 'summary' })
  const w = world({ engine: { compactNow: async () => { throw error } } })
  patrol(w.ctx)
  startCompaction(w.ctx, w.a)
  await tick()
  const job = snapshot(w.ctx)[0].compactJob
  assert.equal(job.state, 'failed')
  assert.match(job.message, /压缩模型没能生成可用的摘要/)
  assert.match(job.message, /gpt-6\.1-sol/)
  assert.ok(snapshot(w.ctx)[0].tripped, 'a failed compaction keeps the session parked')
  assert.equal(describeCompactionError(new Error('x')), '压缩失败：x')
})

test('the compact route validates, starts, and reports unknown sessions', async () => {
  const w = world({ engine: { compactNow: async () => null } })
  apply(w.ctx)
  const call = async (body, type = 'application/json') => {
    const res = await w.routes.get('/api/dsh-context-guardian.compact').fetch(new Request('http://x/c', { method: 'POST', headers: { 'content-type': type }, body }))
    return { status: res.status, body: await res.json() }
  }
  assert.equal((await call('{"sessionId":"missing"}')).status, 404)
  assert.equal((await call('{}')).status, 400)
  assert.equal((await call('{"sessionId":"a"}', 'text/plain')).status, 415)
  const ok = await call('{"sessionId":"a"}')
  assert.equal(ok.status, 200)
  assert.equal(ok.body.value.started, true)
  await tick()
})
