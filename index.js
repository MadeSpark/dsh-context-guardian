/**
 * dsh-context-guardian — Host half (v1.4.0).
 *
 * Watches every live Agent's context occupancy against the context window of
 * the route that last served a request, and force-stops a session that is
 * about to overflow.
 *
 * What "current context" means
 *   The contextPressure projection's `projectedTokens` is the newest provider
 *   usage sample plus a running estimate of what changed since. After DSH
 *   compacts, that estimate can stay at the pre-compaction figure, so it may
 *   read 256K while the real surface is 92K. The guard therefore confirms any
 *   alarm with `ctx.tokenMeter.measure(session).totalTokens`, the same
 *   measurement DSH's own compaction service uses for its thresholds.
 *
 * Guarantees
 *   1. NEVER append plugin-defined event types: Session.append() has no
 *      ignorable marker, so such records make an unextended Harness refuse the
 *      entire persisted history on its next load.
 *   2. Parking is re-validated against the current measurement on every patrol
 *      and status read, and released automatically once the session is no
 *      longer over the line. While it is still over, new activity after an
 *      idle period is cancelled once per activity, never repeatedly inside one
 *      turn. This polling policy is not a synchronous provider-dispatch gate.
 *   3. The guard only stops a session whose occupancy is strictly above 100%
 *      of its context window by default. It never judges against a stale
 *      window: after the user selects another provider/model, the recorded
 *      window still belongs to the last routed request, so the guard stands
 *      down until a request refreshes it. It also never cancels while Harness
 *      compaction is in flight, even if the session is already over 100%.
 *   4. Optional compaction model: when configured, compaction summarization
 *      requests (`llm/stream` with purpose "compaction") are routed to the
 *      user's model, either always or only when the context no longer fits the
 *      model that would otherwise summarize it.
 *
 * @module @local/dsh-context-guardian
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** Display/registration name of this plugin. */
export const name = 'dsh-context-guardian'

/** Host services required before the watcher and routes can exist. */
export const inject = ['connection', 'agents', 'sessionProjections']

/** Authenticated Fetch routes used by the browser half. */
export const STATUS_ROUTE = '/api/dsh-context-guardian.status'
export const RELEASE_ROUTE = '/api/dsh-context-guardian.release'
export const CONFIG_ROUTE = '/api/dsh-context-guardian.config'
export const ROUTES_ROUTE = '/api/dsh-context-guardian.routes'
export const COMPACT_ROUTE = '/api/dsh-context-guardian.compact'

/**
 * Default thresholds. The guard fires only when occupancy is strictly above
 * the full context window (100%). tripRatio and hardCeiling remain in the
 * settings schema for compatibility, fixed at 1 and true: earlier thresholds
 * cannot be configured, and reaching exactly 100% is not an overflow.
 */
export const DEFAULTS = {
  tripRatio: 1,
  hardCeiling: true,
  pollMs: 4000,
}

/** off: Harness decides; overflow: user model only when needed; always: user model. */
export const COMPACTION_MODES = ['off', 'overflow', 'always']
const COMPACTION_DEFAULTS = { mode: 'off', provider: '', model: '' }
/** Room kept for the compaction instruction and framing around the prefix. */
const COMPACTION_PROMPT_SLACK = 4096

/** Live guard configuration; persisted to the settings file on every change. */
const config = { ...DEFAULTS, compaction: { ...COMPACTION_DEFAULTS } }

/** sessionId -> trip record for sessions currently parked by the guard. */
const tripped = new Map()

/** session object -> { seq, total } so an unchanged log is measured once. */
let measureCache = new WeakMap()

/** The most recent compaction request this plugin rerouted (diagnostics only). */
let lastCompaction = null

/** sessionId -> latest user-started compaction job (memory only). */
const compactJobs = new Map()

/** One Host-side refusal with a stable machine code and HTTP status. */
class GuardError extends Error {
  constructor(code, message, status, details) {
    super(message)
    this.name = 'GuardError'
    this.code = code
    this.status = status
    this.details = details
  }
}

/** JSON response helper with the shared {ok} envelope. */
function json(status, body) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
}
function ok(value) { return json(200, { ok: true, value }) }
function fail(status, code, message, details) {
  return json(status, { ok: false, error: { code, message, ...(details === undefined ? {} : { details }) } })
}

/** Whether a value is a non-empty bounded string. */
function isId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && value.trim() === value
}

/** Narrow an unknown value to a plain record. */
function asRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined
}

/** Look a service up without requiring it at load time. */
function service(ctx, serviceName) {
  try {
    return ctx.get?.(serviceName) ?? ctx[serviceName]
  } catch {
    return undefined
  }
}

/** Find a live agent by session id. */
function findAgent(ctx, sessionId) {
  try {
    if (typeof sessionId !== 'string') return undefined
    return ctx.agents.get?.(sessionId) ?? ctx.agents.list().find((agent) => agent.session?.id === sessionId)
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------- settings

/** Where the settings survive a restart. */
export function settingsPath() {
  return process.env.DSH_CONTEXT_GUARDIAN_SETTINGS || path.join(os.homedir(), '.dsh', 'dsh-context-guardian.settings.json')
}

/** A bounded single-line string; '' is allowed (clears a field). */
function cleanText(value) {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (text.length > 200 || /[\u0000-\u001f\u007f]/.test(text)) return undefined
  return text
}

/**
 * Validate a configuration patch against a base. Pure: returns the merged
 * result or a classified refusal; never mutates the live configuration.
 */
export function parseConfigPatch(value, base) {
  const bad = (code, message) => ({ ok: false, status: 400, code, message })
  const next = { tripRatio: base.tripRatio, hardCeiling: base.hardCeiling, compaction: { ...base.compaction } }
  if (value.tripRatio !== undefined) {
    const v = value.tripRatio
    if (typeof v !== 'number' || !Number.isFinite(v) || v !== 1) {
      return bad('config/invalid-ratio', 'tripRatio 固定为 1：只有严格超过上下文窗口 100% 才会拦截')
    }
    next.tripRatio = 1
  }
  if (value.hardCeiling !== undefined) {
    if (value.hardCeiling !== true) return bad('config/invalid-ceiling', 'hardCeiling 固定为 true：超过 100% 必须拦截')
    next.hardCeiling = true
  }
  if (value.compaction !== undefined) {
    const c = asRecord(value.compaction)
    if (c === undefined) return bad('config/invalid-compaction', '压缩模型设置必须是对象')
    if (c.mode !== undefined) {
      if (!COMPACTION_MODES.includes(c.mode)) return bad('config/invalid-mode', '压缩模型模式只能是 off、overflow 或 always')
      next.compaction.mode = c.mode
    }
    for (const key of ['provider', 'model']) {
      if (c[key] === undefined) continue
      const text = cleanText(c[key])
      if (text === undefined) return bad('config/invalid-' + key, (key === 'provider' ? '服务商' : '模型') + '必须是不超过 200 字符的单行文本')
      next.compaction[key] = text
    }
    if (next.compaction.mode !== 'off' && (next.compaction.provider === '' || next.compaction.model === '')) {
      return bad('config/incomplete-compaction', '启用压缩模型时，服务商和模型都必须填写')
    }
  }
  return { ok: true, next }
}

/** Load persisted settings; any damage leaves the defaults in force. */
function loadSettings() {
  try {
    const record = asRecord(JSON.parse(fs.readFileSync(settingsPath(), 'utf8')))
    if (record === undefined) return
    // Migrate v1.3.x settings: an earlier warning ratio or disabled ceiling
    // can no longer lower the fixed strict-over-100% interception rule.
    if (typeof record.tripRatio === 'number' && Number.isFinite(record.tripRatio) && record.tripRatio > 0 && record.tripRatio < 1) {
      record.tripRatio = 1
    }
    if (record.hardCeiling === false) record.hardCeiling = true
    const parsed = parseConfigPatch(record, config)
    if (!parsed.ok) return
    Object.assign(config, parsed.next)
  } catch { /* no file or unreadable file: defaults */ }
}

/** Persist settings atomically (temp file + rename). */
function saveSettings() {
  const file = settingsPath()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.' + process.pid + '.tmp'
  const body = JSON.stringify({ version: 1, tripRatio: config.tripRatio, hardCeiling: config.hardCeiling, compaction: config.compaction }, null, 2)
  fs.writeFileSync(tmp, body)
  fs.renameSync(tmp, file)
}

// ------------------------------------------------------------- measurement

/**
 * Read one session's context-pressure projection.
 * Returns {contextWindow?, pressureTokens?, projectedTokens?} or undefined.
 */
export function pressureOf(ctx, agent) {
  try {
    const value = ctx.sessionProjections.stateOf(agent.session, 'contextPressure')
    const record = asRecord(value)
    if (record === undefined) return undefined
    const out = {}
    for (const key of ['contextWindow', 'pressureTokens', 'projectedTokens']) {
      const v = record[key]
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) out[key] = Math.floor(v)
    }
    return out
  } catch {
    return undefined
  }
}

/** Read one session's cumulative token-usage projection, when available. */
function usageOf(ctx, agent) {
  try {
    const value = ctx.sessionProjections.stateOf(agent.session, 'tokenUsage')
    const record = asRecord(value)
    if (record === undefined) return undefined
    const out = {}
    for (const key of ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']) {
      const v = record[key]
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) out[key] = Math.floor(v)
    }
    return out
  } catch {
    return undefined
  }
}

/**
 * DSH's own measurement of what the next request would carry, through the
 * durable tail. Cached per session log length; undefined when unavailable.
 */
export function measuredTokens(ctx, agent) {
  try {
    const meter = service(ctx, 'tokenMeter')
    if (typeof meter?.measure !== 'function') return undefined
    const key = agent.session
    const seq = Number(agent.session.seq)
    const hit = measureCache.get(key)
    if (hit !== undefined && Number.isFinite(seq) && hit.seq === seq) return hit.total
    const total = meter.measure(agent.session)?.totalTokens
    if (typeof total !== 'number' || !Number.isFinite(total) || total < 0) return undefined
    const floored = Math.floor(total)
    if (Number.isFinite(seq)) measureCache.set(key, { seq, total: floored })
    return floored
  } catch {
    return undefined
  }
}

// -------------------------------------------------------- route / verdict

/** Newest events scanned per session when inspecting route/compaction state. */
const SCAN_CAP = 6000
/** Newest events scanned when listing recently used routes. */
const ROUTE_SCAN_CAP = 40000
/**
 * Inspect the tail of one session log (back to its latest request/context):
 *  - staleRoute: the user selected a different provider/model AFTER the last
 *    request went out. The recorded context window then belongs to the old
 *    route; it only refreshes once a request is sent on the new one, so
 *    judging against it can deadlock a session whose cancelled turns never
 *    reach the provider.
 *  - compacting: Harness compaction is in flight (compaction/start with no
 *    later compaction/end, unless a session/end-seed boundary retired an older
 *    lifecycle). Cancelling then would abort the very repair that can bring
 *    the session back under the line. Mirrors DSH's durable compaction lock:
 *    no age cutoff, because a slow summarizer is still running.
 * Any missing or unexpected shape reports "neither" (fail-open).
 */
export function inspectRoute(agent) {
  const none = { staleRoute: false, compacting: false }
  try {
    const session = agent.session
    if (typeof session?.eventAt !== 'function') return none
    const end = Number(session.seq)
    if (!Number.isFinite(end) || end <= 0) return none
    let selection
    let newestCompaction
    let seedAfterNewestCompaction = false
    for (let i = end - 1, n = 0; i >= 0 && n < SCAN_CAP; i--, n++) {
      const event = session.eventAt(i)
      if (event === undefined || event === null) continue
      if (event.type === 'request/context') break
      if (event.type === 'session/end-seed') {
        if (newestCompaction === undefined) seedAfterNewestCompaction = true
      }
      if (event.type === 'model/selection' && selection === undefined) selection = event.data
      else if ((event.type === 'compaction/start' || event.type === 'compaction/end') && newestCompaction === undefined) {
        newestCompaction = event
      }
    }
    const routed = typeof session.requestContext === 'function' ? session.requestContext() : undefined
    const staleRoute = selection !== undefined && routed !== undefined &&
      typeof selection.provider === 'string' && typeof selection.model === 'string' &&
      (selection.provider !== routed.provider || selection.model !== routed.model)
    const compacting = newestCompaction?.type === 'compaction/start' && !seedAfterNewestCompaction
    return { staleRoute, compacting }
  } catch {
    return none
  }
}

/** Providers/models this session has used or selected, newest first. */
export function recentRoutes(agent, limit = 12) {
  const out = []
  const seen = new Set()
  try {
    const session = agent.session
    if (typeof session?.eventAt !== 'function') return out
    const end = Number(session.seq)
    for (let i = end - 1, n = 0; i >= 0 && n < ROUTE_SCAN_CAP && out.length < limit; i--, n++) {
      const event = session.eventAt(i)
      if (event?.type !== 'request/context' && event?.type !== 'model/selection') continue
      const d = event.data
      if (typeof d?.provider !== 'string' || typeof d?.model !== 'string' || d.provider === '' || d.model === '') continue
      const key = d.provider + '\u0000' + d.model
      if (seen.has(key)) continue
      seen.add(key)
      out.push({
        provider: d.provider,
        model: d.model,
        ...(Number.isFinite(d.contextWindow) ? { contextWindow: d.contextWindow } : {}),
      })
    }
  } catch { /* an unreadable log simply lists nothing */ }
  return out
}

/**
 * Decide whether one session is over the line.
 * Returns {over, numerator?, denominator?, ratio?, reason?}.
 */
export function judge(pressure) {
  if (pressure === undefined) return { over: false, reason: 'no-measurement' }
  const denominator = pressure.contextWindow
  const numerator = pressure.projectedTokens ?? pressure.pressureTokens
  if (denominator === undefined || denominator <= 0) return { over: false, reason: 'no-window' }
  if (numerator === undefined) return { over: false, reason: 'no-pressure' }
  const ratio = numerator / denominator
  if (numerator > denominator) {
    return { over: true, numerator, denominator, ratio, reason: 'hard-ceiling' }
  }
  return { over: false, numerator, denominator, ratio }
}

/**
 * Measure one agent: pressure, route state, and the verdict they imply.
 * The cheap projection screens first; an alarm (or a parked session, or an
 * explicit request) is confirmed with DSH's own measurement so a stale
 * pre-compaction sample can never stop a session that is in fact small.
 */
function assess(ctx, agent, force = false) {
  const sessionId = agent.session.id
  const pressure = pressureOf(ctx, agent)
  const route = inspectRoute(agent)
  // A compaction this plugin started is "in flight" even before its first log marker lands.
  if (compactJobs.get(sessionId)?.state === 'running') route.compacting = true
  let measured
  const measure = () => (measured === undefined ? (measured = measuredTokens(ctx, agent) ?? null) : measured)
  if (force) measure()
  let verdict
  if (route.staleRoute) {
    // A window recorded for a different route is not evidence about the next request.
    verdict = { over: false, reason: 'stale-route' }
  } else {
    verdict = judge(pressure)
    if (verdict.over || tripped.has(sessionId)) {
      const real = measure()
      if (real !== null && pressure?.contextWindow !== undefined) {
        verdict = { ...judge({ contextWindow: pressure.contextWindow, projectedTokens: real }), basis: 'measured' }
      }
    }
  }
  const shown = measured === undefined || measured === null ? pressure : { ...pressure, measuredTokens: measured }
  return { pressure: shown, route, verdict, measured: measured ?? undefined }
}

/** Human-readable numbers used in every cancellation reason. */
function describeNumbers(verdict) {
  const basis = verdict.basis === 'measured' ? 'DSH 实时测量' : '按服务商用量采样估算'
  return `当前上下文约 ${verdict.numerator} tokens（${basis}），模型窗口 ${verdict.denominator} tokens，占 ${(verdict.ratio * 100).toFixed(1)}%`
}

/**
 * Trip one agent: retain its diagnosis, cancel active work, park the session.
 * Deliberately no Session.append(): the session vocabulary belongs to the
 * Harness; an unmarked extension would prevent the next history load.
 */
export function trip(ctx, agent, verdict) {
  const sessionId = agent.session.id
  if (tripped.has(sessionId)) return tripped.get(sessionId)
  const record = {
    at: Date.now(),
    sessionId,
    numerator: verdict.numerator,
    denominator: verdict.denominator,
    ratio: verdict.ratio,
    reason: verdict.reason,
    basis: verdict.basis ?? 'projection',
    model: agent.options?.model,
    provider: agent.options?.provider,
    // 停放后必须先观察到一次空闲，才会对「下一次」活动再取消；
    // 同一次活动内绝不重复取消。
    idleSeen: agent.status === 'idle',
    cancels: 1,
  }
  tripped.set(sessionId, record)
  try {
    ctx.logger?.warn?.(`[${name}] 上下文越界，已停止并停放会话 ${sessionId}：${describeNumbers(verdict)}`)
  } catch { /* Logging cannot weaken the stop. */ }
  try {
    agent.cancel({ kind: 'hook', reason: `上下文守卫：${describeNumbers(verdict)}；已强制结束回合并停放会话，等待用户处理。` })
  } catch {
    // Nothing active to cancel; later patrols will cancel any parked activity.
  }
  return record
}

/** Release one parked session; returns whether a record existed. */
export function release(sessionId) {
  return tripped.delete(sessionId)
}

/**
 * Re-check one parked session against the CURRENT measurement.
 * Fail-open: a parking record never outlives the condition that created it.
 * Returns true when the session is still genuinely over the line.
 */
function stillOver(ctx, agent, verdict) {
  if (verdict.over) return true
  const sessionId = agent.session.id
  if (!tripped.delete(sessionId)) return false
  try {
    const why = verdict.reason === 'stale-route'
      ? '已切换到新的模型路由，上下文窗口将在下一次请求后更新'
      : verdict.ratio === undefined
      ? '当前没有可用的上下文测量'
      : describeNumbers(verdict)
    ctx.logger?.info?.(`[${name}] 会话 ${sessionId} 已不再越界（${why}），自动解除停放。`)
  } catch { /* Logging cannot block recovery. */ }
  return false
}

/**
 * Snapshot every live agent with its pressure numbers and guard state.
 * The browser banner and tests both read this shape. `options.measureFor`
 * names the session the caller is looking at; it always gets DSH's own
 * measurement, others only when an alarm needs confirming.
 */
export function snapshot(ctx, options = {}) {
  const out = []
  for (const agent of ctx.agents.list()) {
    const sessionId = agent.session.id
    const { pressure, route, verdict } = assess(ctx, agent, options.measureFor === sessionId)
    if (tripped.has(sessionId)) stillOver(ctx, agent, verdict)
    out.push({
      sessionId,
      status: agent.status,
      origin: agent.session?.header?.origin,
      title: agent.session?.header?.title,
      model: agent.options?.model,
      provider: agent.options?.provider,
      pressure,
      usage: usageOf(ctx, agent),
      ratio: verdict.ratio,
      over: verdict.over,
      staleRoute: route.staleRoute,
      compacting: route.compacting,
      compactJob: publicJob(sessionId),
      tripped: tripped.get(sessionId) ?? null,
    })
  }
  return out
}

/**
 * One guard pass over all live agents: trip any session that is over the
 * line and not yet parked; re-cancel parked sessions only for new activity.
 */
export function patrol(ctx) {
  for (const agent of ctx.agents.list()) {
    const sessionId = agent.session.id
    const { verdict, route } = assess(ctx, agent)
    const parked = tripped.get(sessionId)
    if (parked !== undefined) {
      // 先看实时占用：手动压缩、切换到更大窗口、测量消失都会让停放自动失效。
      if (!stillOver(ctx, agent, verdict)) continue
      if (agent.status === 'idle') {
        parked.idleSeen = true
        continue
      }
      // Harness compaction in flight gets to finish; judge again on the next pass.
      // 只有「空闲之后的新活动」才会被再次取消，且原因使用当前数值。
      if (parked.idleSeen && !route.compacting) {
        parked.idleSeen = false
        parked.cancels += 1
        try {
          agent.cancel({ kind: 'hook', reason: `上下文守卫：${describeNumbers(verdict)}；仍然越界，已再次阻止新的请求。请先压缩上下文或切换更大窗口的模型。` })
        } catch { /* idle race — safe to ignore */ }
      }
      continue
    }
    if (verdict.over && !route.compacting) trip(ctx, agent, verdict)
  }
}

// ------------------------------------------------------ manual compaction

/** The job record without internals. */
function publicJob(sessionId) {
  const job = compactJobs.get(sessionId)
  return job === undefined ? null : { ...job }
}

/** What ManualCompactionError.code means to the person reading the dialog. */
const COMPACTION_FAILURES = {
  busy: '会话不空闲，或已有压缩在进行',
  summary: '压缩模型没能生成可用的摘要',
  changed: '压缩期间对话内容发生了变化，请重试',
  commit: '压缩结果没能正常写入',
  persistence: '压缩结果没能保存到磁盘',
  cancelled: '压缩已被取消',
}

/** Chinese headline plus the innermost cause (usually the provider's own error). */
export function describeCompactionError(error) {
  const head = COMPACTION_FAILURES[error?.code] ?? '压缩失败'
  let detail = ''
  for (let cursor = error, depth = 0; cursor && depth < 6; cursor = cursor.cause, depth++) {
    const text = typeof cursor?.message === 'string' ? cursor.message.trim() : ''
    if (text !== '') detail = text
  }
  if (detail.length > 300) detail = detail.slice(0, 300) + '…'
  return detail === '' ? head : `${head}：${detail}`
}

/**
 * Start compacting one session in the background through the compaction
 * service's manual entry point. Returns immediately; progress is read from
 * the session's `compactJob` in the status snapshot. Success re-checks the
 * live measurement and releases the parking when the session is back under
 * the line.
 */
export function startCompaction(ctx, agent) {
  const sessionId = agent.session.id
  if (compactJobs.get(sessionId)?.state === 'running') {
    throw new GuardError('compact/running', '这个会话正在压缩，请稍候。', 409)
  }
  const engine = service(ctx, 'compaction')
  if (typeof engine?.compactNow !== 'function') {
    throw new GuardError('compact/unsupported', '当前的压缩服务不支持手动压缩。', 501)
  }
  if (agent.status !== 'idle') {
    throw new GuardError('compact/busy', '会话正在运行。请先停止当前回合，再压缩上下文。', 409)
  }
  const job = { state: 'running', startedAt: Date.now() }
  compactJobs.set(sessionId, job)
  const controller = new AbortController()
  Promise.resolve()
    .then(() => engine.compactNow(agent, controller.signal))
    .then((result) => {
      job.state = 'done'
      job.endedAt = Date.now()
      job.empty = result === null || result === undefined
      try {
        const { verdict } = assess(ctx, agent, true)
        if (tripped.has(sessionId)) stillOver(ctx, agent, verdict)
      } catch { /* the next patrol re-checks anyway */ }
    })
    .catch((error) => {
      job.state = 'failed'
      job.endedAt = Date.now()
      job.message = describeCompactionError(error)
      try {
        ctx.logger?.warn?.(`[${name}] 会话 ${sessionId} 压缩失败：${job.message}`)
      } catch { /* Logging cannot change the outcome. */ }
    })
  return { started: true }
}

// ------------------------------------------------------ compaction routing

/** Close an unstarted chunk stream without consuming it. */
function closeQuietly(stream) {
  try {
    const closing = stream?.return?.()
    if (typeof closing?.catch === 'function') closing.catch(() => {})
  } catch { /* an unstarted generator has nothing to release */ }
}

/**
 * Whether the model that would summarize this session can still hold the
 * prefix it must replay. Unknown numbers never trigger an override.
 */
async function summarizerOutgrown(ctx, options) {
  const agent = findAgent(ctx, options.sessionId)
  if (agent === undefined) return { use: false }
  const measured = measuredTokens(ctx, agent)
  const llm = service(ctx, 'llm')
  if (measured === undefined || typeof llm?.resolveModelInfo !== 'function') return { use: false }
  const info = await llm.resolveModelInfo(options.provider, options.model, options.signal)
  const windowSize = info?.context?.contextWindow
  if (typeof windowSize !== 'number' || !(windowSize > 0)) return { use: false }
  const reserve = Number.isFinite(options.maxTokens) ? options.maxTokens : 0
  const need = measured + reserve + COMPACTION_PROMPT_SLACK
  return { use: need > windowSize, measured, windowSize, need }
}

/** Stream a compaction call on the user's model, or fall through untouched. */
async function* routedCompactionStream(ctx, options, original, cfg) {
  let decision = { use: false }
  try {
    decision = cfg.mode === 'always' ? { use: true } : await summarizerOutgrown(ctx, options)
  } catch { /* an unanswerable question keeps Harness behaviour */ }
  const llm = service(ctx, 'llm')
  if (!decision.use || typeof llm?.stream !== 'function') {
    yield* original
    return
  }
  closeQuietly(original)
  lastCompaction = {
    at: Date.now(),
    sessionId: options.sessionId,
    from: options.provider + '/' + options.model,
    to: cfg.provider + '/' + cfg.model,
    mode: cfg.mode,
    ...(decision.measured === undefined ? {} : { measured: decision.measured, window: decision.windowSize }),
  }
  try {
    ctx.logger?.info?.(`[${name}] 上下文压缩改用 ${cfg.provider}/${cfg.model}（原模型 ${lastCompaction.from}）`)
  } catch { /* Logging cannot block compaction. */ }
  yield* llm.stream({ ...options, provider: cfg.provider, model: cfg.model })
}

/**
 * Route compaction summarization to the user's model. The nested call carries
 * the user's provider/model, so this same listener lets it through untouched.
 */
export function installCompactionRoute(ctx) {
  ctx.on('llm/stream', (options, next) => {
    const cfg = config.compaction
    if (cfg.mode === 'off' || cfg.provider === '' || cfg.model === '') return next()
    if (options?.purpose !== 'compaction') return next()
    if (options.provider === cfg.provider && options.model === cfg.model) return next()
    return routedCompactionStream(ctx, options, next(), { ...cfg })
  })
}

// ----------------------------------------------------------------- routes

/** Read and validate one JSON request carrying a sessionId. */
async function readSessionRequest(request) {
  const media = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
  if (media !== 'application/json') {
    throw new GuardError('request/unsupported-media-type', 'content-type must be application/json', 415)
  }
  const text = await request.text().catch(() => undefined)
  if (text === undefined) throw new GuardError('request/unreadable', 'request body could not be read', 400)
  if (text.length > 16 * 1024) throw new GuardError('request/too-large', 'request body is too large', 413)
  let value
  try { value = JSON.parse(text) } catch { throw new GuardError('request/invalid-json', 'request body must be JSON', 400) }
  const sessionId = asRecord(value)?.sessionId
  if (!isId(sessionId)) throw new GuardError('request/invalid-session', 'sessionId must be a non-empty string', 400)
  return { sessionId }
}

/** Read one query parameter from a Fetch request. */
function queryParam(request, key) {
  try {
    return new URL(request.url, 'http://localhost').searchParams.get(key) ?? undefined
  } catch {
    return undefined
  }
}

/** The configuration shape shared by every response. */
function publicConfig() {
  return { ...config, compaction: { ...config.compaction } }
}

/**
 * Register the watcher timer, the compaction route, and the HTTP routes.
 * @param {object} ctx host plugin context.
 */
export function apply(ctx) {
  loadSettings()
  const timer = setInterval(() => {
    try { patrol(ctx) } catch { /* one bad agent must not stop the watch */ }
  }, config.pollMs)
  if (typeof timer.unref === 'function') timer.unref()
  ctx.on('dispose', () => clearInterval(timer))

  installCompactionRoute(ctx)

  ctx.connection.fetch.register({
    path: STATUS_ROUTE,
    methods: ['GET'],
    fetch: async (request) => {
      try {
        const sessionId = queryParam(request, 'sessionId')
        return ok({ config: publicConfig(), lastCompaction, sessions: snapshot(ctx, { measureFor: sessionId }) })
      } catch (error) {
        return fail(500, 'status/failed', error instanceof Error ? error.message : String(error))
      }
    },
  })

  ctx.connection.fetch.register({
    path: COMPACT_ROUTE,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      try {
        const { sessionId } = await readSessionRequest(request)
        const agent = findAgent(ctx, sessionId)
        if (agent === undefined) throw new GuardError('session/not-found', '找不到这个会话，它可能已经关闭。', 404)
        return ok({ sessionId, ...startCompaction(ctx, agent) })
      } catch (error) {
        return error instanceof GuardError
          ? fail(error.status, error.code, error.message, error.details)
          : fail(500, 'compact/failed', error instanceof Error ? error.message : String(error))
      }
    },
  })

  ctx.connection.fetch.register({
    path: ROUTES_ROUTE,
    methods: ['GET'],
    fetch: async (request) => {
      const agent = findAgent(ctx, queryParam(request, 'sessionId'))
      return ok({ routes: agent === undefined ? [] : recentRoutes(agent) })
    },
  })

  ctx.connection.fetch.register({
    path: RELEASE_ROUTE,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      let ids
      try {
        ids = await readSessionRequest(request)
      } catch (error) {
        return error instanceof GuardError
          ? fail(error.status, error.code, error.message, error.details)
          : fail(400, 'request/invalid', error instanceof Error ? error.message : String(error))
      }
      const released = release(ids.sessionId)
      return ok({ sessionId: ids.sessionId, released })
    },
  })

  ctx.connection.fetch.register({
    path: CONFIG_ROUTE,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      let value
      try {
        value = asRecord(JSON.parse(await request.text()))
      } catch {
        return fail(400, 'request/invalid', '请求体必须是 JSON')
      }
      if (value === undefined) return fail(400, 'request/invalid', '请求体必须是 JSON 对象')
      const parsed = parseConfigPatch(value, config)
      if (!parsed.ok) return fail(parsed.status, parsed.code, parsed.message)
      const previous = publicConfig()
      Object.assign(config, parsed.next)
      try {
        saveSettings()
      } catch (error) {
        // Keep memory and disk in agreement: a setting that cannot be saved is not applied.
        Object.assign(config, previous)
        return fail(500, 'config/save-failed', '设置无法保存：' + (error instanceof Error ? error.message : String(error)))
      }
      return ok({ config: publicConfig() })
    },
  })
}

/** Test-only reset of all module state. */
export function __resetForTests() {
  tripped.clear()
  measureCache = new WeakMap()
  compactJobs.clear()
  lastCompaction = null
  Object.assign(config, DEFAULTS, { compaction: { ...COMPACTION_DEFAULTS } })
}
