/**
 * dsh-context-guardian — browser half.
 *
 * Three deliberately separate warnings:
 *  - a fixed, centered Chinese alert opens as soon as the active session trips;
 *  - a persistent card is rebuilt from the turn/end events in Chat history;
 *  - a small header gauge explains the current pressure while all is well.
 *
 * No custom Session event is needed for the durable card: the guard's hook
 * cancellation is already a core turn/end event understood by every Harness.
 * Legacy English cancellation reasons are recognized too; v1.1 never writes
 * a plugin-defined Session event.
 *
 * @module @local/dsh-context-guardian/client
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-context-guardian',
  factory(require) {
    const React = require('react')
    const { createPortal } = require('react-dom')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const PLUGIN = '@local/dsh-context-guardian'
    const NS = 'contextGuardian'
    const STATUS_ROUTE = '/api/dsh-context-guardian.status'
    const RELEASE_ROUTE = '/api/dsh-context-guardian.release'
    const CONFIG_ROUTE = '/api/dsh-context-guardian.config'
    const ROUTES_ROUTE = '/api/dsh-context-guardian.routes'
    const COMPACT_ROUTE = '/api/dsh-context-guardian.compact'
    const STYLE_TAG_ID = PLUGIN + '/styles.v3.css'
    const ALERT_HOST_ID = PLUGIN + '/alerts.v1'
    const POLL_MS = 2000

    const zh = {
      'meta.title': '上下文守卫',
      'meta.description': '监控上下文占用，越界时强制结束回合并明确告警。',
      'gauge.label': '上下文 {ratio}',
      'gauge.hint': '当前上下文 {measured}（DSH 实时测量）/ 窗口 {window} tokens',
      'gauge.hint.projection': '估算 {projected} / 窗口 {window} tokens（取自最近一次用量采样，压缩后可能偏高）',
      'gauge.hint.pressure': '上次请求 {pressure} / 窗口 {window} tokens',
      'gauge.stale': '已切换模型：窗口 {window} 属于上一次请求所用的模型，发出下一次请求后更新',
      'basis.measured': 'DSH 实时测量',
      'basis.projection': '按服务商用量采样估算',
      'banner.title': '上下文越界，已强制停止对话',
      'banner.live': '刚才的对话因上下文接近或超过模型窗口被守卫停止。当前上下文约 {projected} tokens（{basis}），模型窗口 {window}，占 {ratio}。为防止继续消耗 token，当前回合已被强制结束，会话已停放。',
      'banner.compact': '压缩上下文',
      'banner.compacting': '正在压缩…',
      'banner.settings': '设置压缩模型',
      'banner.plan.off': '尚未指定压缩模型，将使用 DSH 默认。上下文已经放不进当前模型时，默认压缩可能失败，建议先点「设置压缩模型」。',
      'banner.plan.overflow': '将使用 DSH 默认压缩；上下文放不进当前模型窗口时，自动改用 {route}。',
      'banner.plan.always': '将使用 {route} 压缩。',
      'banner.compact.running': '压缩进行中，可能需要几十秒到几分钟。完成后若上下文已回到窗口内，守卫会自动解除停放。',
      'banner.compact.done': '压缩已完成，但上下文仍然超出窗口。可以再压缩一次，或切换到更大窗口的模型。',
      'banner.compact.empty': '没有可以压缩的内容。请切换到更大窗口的模型，或新建会话。',
      'banner.compact.failed': '压缩失败：{message}',
      'banner.compact.error': '无法开始压缩：{message}',
      'banner.compact.ok': '压缩完成，上下文已回到窗口内。',
      'cfg.button': '压缩模型',
      'cfg.button.on': '压缩模型 · 已指定',
      'cfg.title': '指定上下文压缩模型',
      'cfg.intro': '压缩上下文时，要把整段对话交给一个模型来总结。当前模型的窗口放不下时，可以改用你指定的大窗口模型来压缩。不指定则保持 DSH 默认行为。',
      'cfg.mode': '何时使用指定的模型',
      'cfg.mode.off': '不指定，使用 DSH 默认',
      'cfg.mode.overflow': '仅当上下文超出当前模型窗口时改用指定模型（推荐）',
      'cfg.mode.always': '压缩时总是使用指定模型',
      'cfg.provider': '服务商（provider）',
      'cfg.model': '模型（model）',
      'cfg.recent': '本会话用过的模型，点击填入：',
      'cfg.recent.empty': '本会话还没有可选的模型记录，请手动填写。',
      'cfg.save': '保存',
      'cfg.saving': '保存中…',
      'cfg.close': '关闭',
      'cfg.saved': '已保存，下一次压缩起生效。设置会写入本机，重启 DSH 后仍然有效。',
      'cfg.error': '保存失败：{message}',
      'cfg.last': '最近一次改用：{from} → {to}（{time}）',
      'cfg.warn': '如果填写的服务商或模型不存在，压缩会失败，并显示该模型返回的错误；把模式改回「不指定」即可恢复。',
      'cfg.legacy': '守卫当时读到的上下文估算为 {n} tokens，模型窗口 {w} tokens，占 {p}%。旧版本用最近一次服务商用量采样做估算，压缩之后这个数字可能偏高，并不等于真实占用。',
      'banner.history': '这一回合因上下文越界被守卫强制停止。停止原因如下：',
      'banner.next': '请先压缩上下文、切换到更大窗口的模型，或新建会话。处理后守卫会自动解除停放，无需手动操作。',
      'banner.history.note': '这是一条历史记录，只说明当时被停止，不代表当前上下文仍然越界；当前占用请看输入框旁的用量。',
      'banner.release': '我已处理，解除停放',
      'banner.close': '知道了，关闭提示',
      'banner.releasing': '正在解除…',
      'banner.released': '已解除停放。若上下文仍然越界，下次发送时会再次停止。',
      'banner.error': '解除失败：{message}',
      'banner.reason.hard-ceiling': '已达到或超过上下文窗口',
      'banner.reason.trip-ratio': '已达到上下文警戒阈值',
      'banner.model': '触发时路由：{provider} / {model}',
      'aria.gauge': '上下文占用',
      'aria.banner': '上下文越界，对话已被强制停止',
    }

    const en = {
      'meta.title': 'Context guardian',
      'meta.description': 'Watch context occupancy, stop overflowing turns, and explain the interruption.',
      'gauge.label': 'Context {ratio}',
      'gauge.hint': 'Current context {measured} (measured by DSH) / window {window} tokens',
      'gauge.hint.projection': 'Estimate {projected} / window {window} tokens (from the last usage sample)',
      'gauge.hint.pressure': 'Last request {pressure} / window {window} tokens',
      'gauge.stale': 'Model switched: the {window} window belongs to the previous request and updates after the next one',
      'basis.measured': 'measured by DSH',
      'basis.projection': 'estimated from provider usage',
      'banner.compact': 'Compact context',
      'banner.compacting': 'Compacting…',
      'banner.settings': 'Compaction model',
      'banner.plan.off': 'No compaction model is set; DSH defaults apply. If the context no longer fits the current model, default compaction may fail.',
      'banner.plan.overflow': 'DSH defaults apply; when the context outgrows the current model, {route} is used instead.',
      'banner.plan.always': '{route} will be used.',
      'banner.compact.running': 'Compacting, this can take up to a few minutes. The guard releases the parking once the context fits again.',
      'banner.compact.done': 'Compaction finished but the context is still over the window. Compact again or switch to a larger-window model.',
      'banner.compact.empty': 'Nothing can be compacted. Switch to a larger-window model or start a new session.',
      'banner.compact.failed': 'Compaction failed: {message}',
      'banner.compact.error': 'Could not start compaction: {message}',
      'banner.compact.ok': 'Compaction finished; the context fits the window again.',
      'cfg.button': 'Compaction model',
      'cfg.button.on': 'Compaction model · set',
      'cfg.title': 'Compaction model',
      'cfg.intro': 'Compaction hands the whole conversation to a model to summarize. Choose a larger-window model for when the current one cannot hold it.',
      'cfg.mode': 'When to use it',
      'cfg.mode.off': 'Not set (DSH default)',
      'cfg.mode.overflow': 'Only when the context outgrows the current model (recommended)',
      'cfg.mode.always': 'Always use it for compaction',
      'cfg.provider': 'Provider',
      'cfg.model': 'Model',
      'cfg.recent': 'Models used in this session:',
      'cfg.recent.empty': 'No models recorded in this session yet.',
      'cfg.save': 'Save',
      'cfg.saving': 'Saving…',
      'cfg.close': 'Close',
      'cfg.saved': 'Saved. Applies from the next compaction and survives restarts.',
      'cfg.error': 'Save failed: {message}',
      'cfg.last': 'Last rerouted: {from} → {to} ({time})',
      'cfg.warn': 'An unknown provider or model makes compaction fail with that model’s error. Switch back to "Not set" to recover.',
      'cfg.legacy': 'The guard read an estimate of {n} tokens against a {w} window ({p}%). Older versions estimated from the last provider usage sample, which can stay high after compaction.',
      'banner.title': 'Context overflow — conversation stopped',
      'banner.live': 'The context guardian interrupted this conversation. The projected next request is {projected} tokens against a {window} window ({ratio}). The turn was ended and the session parked to prevent further token consumption.',
      'banner.history': 'The context guardian force-stopped this turn for context overflow. Its cancellation reason is preserved in the session history.',
      'banner.next': 'Compact the context, switch to a larger-window model, or start a new session. The guard releases the parking automatically once safe.',
      'banner.history.note': 'This is a historical record of an earlier stop. It does not mean the context is over the limit now.',
      'banner.release': 'Handled — release parking',
      'banner.close': 'Dismiss',
      'banner.releasing': 'Releasing…',
      'banner.released': 'Parking released. An overflowing context will trip the guard again on the next request.',
      'banner.error': 'Release failed: {message}',
      'banner.reason.hard-ceiling': 'At or beyond the context window',
      'banner.reason.trip-ratio': 'At the context warning threshold',
      'banner.model': 'Route at trip: {provider} / {model}',
      'aria.gauge': 'Context occupancy',
      'aria.banner': 'Context overflow — conversation stopped',
    }

    function installStyles() {
      if (document.getElementById(STYLE_TAG_ID) !== null) return () => undefined
      const style = document.createElement('style')
      style.id = STYLE_TAG_ID
      style.textContent = [
        '.ctxguard-root{display:inline-flex;align-items:center;gap:6px;font-size:12px;line-height:1;}',
        '.ctxguard-gauge{position:relative;width:72px;height:8px;border-radius:4px;background:rgba(127,127,127,.25);overflow:hidden;}',
        '.ctxguard-fill{position:absolute;inset:0 auto 0 0;border-radius:4px;background:var(--dsw-alias-state-success-primary,#3fb950);transition:width .3s ease,background .3s ease;}',
        '.ctxguard-fill.warn{background:var(--dsw-alias-state-warn-primary,#d29922);}',
        '.ctxguard-fill.danger{background:var(--dsw-alias-state-error-primary,#f85149);}',
        '.ctxguard-label{opacity:.75;white-space:nowrap;}',
        '.ctxguard-alert-host{position:fixed;inset:0;z-index:10000;pointer-events:none;display:grid;place-items:center;padding:24px;background:rgba(0,0,0,.12);}',
        '.ctxguard-alert-host:empty{display:none;}',
        '.ctxguard-alert{pointer-events:auto;box-sizing:border-box;width:min(620px,calc(100vw - 32px));padding:22px;border:2px solid var(--dsw-alias-state-error-primary,#f85149);border-radius:14px;background:var(--dsw-specific-menu,var(--dsw-alias-bg-elevated,#202124));box-shadow:0 18px 70px rgba(0,0,0,.35);color:var(--dsw-alias-label-primary,inherit);}',
        '.ctxguard-alert-title{font-size:19px;font-weight:700;line-height:28px;color:var(--dsw-alias-state-error-primary,#f85149);}',
        '.ctxguard-alert-reason{margin-top:4px;font-size:13px;opacity:.72;}',
        '.ctxguard-alert-body{margin-top:14px;font-size:14px;line-height:23px;overflow-wrap:anywhere;}',
        '.ctxguard-alert-next{margin-top:10px;font-size:13px;line-height:21px;opacity:.82;}',
        '.ctxguard-alert-model{margin-top:10px;font:12px/18px monospace;opacity:.7;overflow-wrap:anywhere;}',
        '.ctxguard-alert-actions{display:flex;flex-wrap:wrap;gap:10px;margin-top:20px;}',
        '.ctxguard-btn{padding:7px 13px;border-radius:7px;border:1px solid var(--dsw-alias-border-l1,#777);background:transparent;color:inherit;cursor:pointer;font-size:13px;}',
        '.ctxguard-btn.primary{border-color:var(--dsw-alias-state-error-primary,#f85149);background:var(--dsw-alias-state-error-primary,#f85149);color:#fff;}',
        '.ctxguard-btn:disabled{opacity:.55;cursor:default;}',
        '.ctxguard-note{margin-top:10px;font-size:12px;line-height:18px;opacity:.78;}',
        '.ctxguard-history{margin:8px 0;padding:13px 15px;border:1px solid var(--dsw-alias-state-error-primary,#f85149);border-radius:9px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#f85149) 8%,transparent);}',
        '.ctxguard-history-title{font-weight:650;color:var(--dsw-alias-state-error-primary,#f85149);font-size:14px;line-height:21px;}',
        '.ctxguard-history-body{margin-top:5px;font-size:13px;line-height:20px;overflow-wrap:anywhere;}',
        '.ctxguard-panel{pointer-events:auto;box-sizing:border-box;width:min(560px,calc(100vw - 32px));max-height:calc(100vh - 48px);overflow:auto;padding:20px;border:1px solid var(--dsw-alias-border-l1,#777);border-radius:14px;background:var(--dsw-specific-menu,var(--dsw-alias-bg-elevated,#202124));box-shadow:0 18px 70px rgba(0,0,0,.35);color:var(--dsw-alias-label-primary,inherit);}',
        '.ctxguard-panel-title{font-size:17px;font-weight:700;line-height:26px;}',
        '.ctxguard-panel-intro{margin-top:6px;font-size:13px;line-height:20px;opacity:.8;}',
        '.ctxguard-field{display:flex;flex-direction:column;gap:5px;margin-top:12px;font-size:13px;}',
        '.ctxguard-field input[type=text]{padding:7px 9px;border-radius:7px;border:1px solid var(--dsw-alias-border-l1,#777);background:transparent;color:inherit;font-size:13px;}',
        '.ctxguard-fieldset{margin:12px 0 0;padding:0;border:0;font-size:13px;}',
        '.ctxguard-fieldset legend{padding:0;margin-bottom:6px;font-weight:600;}',
        '.ctxguard-radio{display:flex;align-items:flex-start;gap:8px;margin-top:6px;line-height:20px;cursor:pointer;}',
        '.ctxguard-chips{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px;}',
        '.ctxguard-chip{padding:4px 9px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1,#777);background:transparent;color:inherit;cursor:pointer;font:12px/18px monospace;}',
        '.ctxguard-btn.save{border-color:var(--dsw-alias-accent-primary,#4c8dff);background:var(--dsw-alias-accent-primary,#4c8dff);color:#fff;}',
        '.ctxguard-ok{color:var(--dsw-alias-state-success-primary,#3fb950);}',
        '.ctxguard-bad{color:var(--dsw-alias-state-error-primary,#f85149);}',
      ].join('\n')
      document.head.appendChild(style)
      return () => style.remove()
    }

    function alertHost() {
      let host = document.getElementById(ALERT_HOST_ID)
      if (host === null) {
        host = document.createElement('div')
        host.id = ALERT_HOST_ID
        host.className = 'ctxguard-alert-host'
        document.body.appendChild(host)
      }
      return host
    }

    function messageOf(error) {
      return error instanceof Error && error.message !== '' ? error.message : String(error)
    }
    function fmtTokens(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '未知'
      if (value >= 1_000_000) return (value / 1_000_000).toFixed(2) + 'M'
      if (value >= 10_000) return (value / 1_000).toFixed(1) + 'k'
      if (value >= 1_000) return (value / 1_000).toFixed(2) + 'k'
      return String(value)
    }
    function fmtRatio(value) {
      return typeof value === 'number' && Number.isFinite(value) ? (value * 100).toFixed(1) + '%' : '未知'
    }
    function guardCancel(event) {
      if (event?.type !== 'turn/end') return false
      const reason = event.data?.reason
      if (reason?.kind !== 'aborted' || reason.reason?.kind !== 'hook') return false
      const text = reason.reason.reason
      return typeof text === 'string' && (text.includes('context-guardian:') || text.includes('上下文守卫：'))
    }

    async function fetchStatus(sessionId) {
      const url = sessionId ? STATUS_ROUTE + '?sessionId=' + encodeURIComponent(sessionId) : STATUS_ROUTE
      const response = await fetch(url, { credentials: 'same-origin' })
      const payload = await response.json().catch(() => null)
      if (payload?.ok !== true) throw new Error(payload?.error?.message || 'HTTP ' + response.status)
      return payload.value
    }
    async function fetchRoutes(sessionId) {
      const response = await fetch(ROUTES_ROUTE + '?sessionId=' + encodeURIComponent(sessionId), { credentials: 'same-origin' })
      const payload = await response.json().catch(() => null)
      if (payload?.ok !== true) throw new Error(payload?.error?.message || 'HTTP ' + response.status)
      return Array.isArray(payload.value?.routes) ? payload.value.routes : []
    }
    async function callCompact(sessionId) {
      const response = await fetch(COMPACT_ROUTE, {
        method: 'POST', credentials: 'same-origin',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId }),
      })
      const payload = await response.json().catch(() => null)
      if (payload?.ok !== true) throw new Error(payload?.error?.message || 'HTTP ' + response.status)
      return payload.value
    }
    /** Which model a compaction started now will use, in the user's words. */
    function compactionPlan(config, t) {
      const c = config?.compaction
      if (!c || c.mode === 'off' || !c.provider || !c.model) return t('banner.plan.off')
      return t(c.mode === 'always' ? 'banner.plan.always' : 'banner.plan.overflow', { route: c.provider + ' / ' + c.model })
    }
    async function callConfig(patch) {
      const response = await fetch(CONFIG_ROUTE, {
        method: 'POST', credentials: 'same-origin',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch),
      })
      const payload = await response.json().catch(() => null)
      if (payload?.ok !== true) throw new Error(payload?.error?.message || 'HTTP ' + response.status)
      return payload.value
    }
    /** Older guard versions wrote "预测上下文"; explain that figure instead of repeating it. */
    function explainMessage(message, t) {
      const legacy = /预测上下文 (\d+) tokens，模型窗口 (\d+) tokens，占 ([\d.]+)%/.exec(message)
      return legacy === null ? message : t('cfg.legacy', { n: legacy[1], w: legacy[2], p: legacy[3] })
    }
    async function callRelease(sessionId) {
      const response = await fetch(RELEASE_ROUTE, {
        method: 'POST', credentials: 'same-origin',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId }),
      })
      const payload = await response.json().catch(() => null)
      if (payload?.ok !== true) throw new Error(payload?.error?.message || 'HTTP ' + response.status)
      return payload.value
    }

    function WarningContent({ trip, t, onRelease, onClose, busy, error, compact, historical = false }) {
      const reasonKey = trip?.reason === 'hard-ceiling' ? 'banner.reason.hard-ceiling' : 'banner.reason.trip-ratio'
      const isMeasured = !historical && trip?.historical !== true
      return h(React.Fragment, null,
        h('div', { className: historical ? 'ctxguard-history-title' : 'ctxguard-alert-title' }, t('banner.title')),
        h('div', { className: historical ? 'ctxguard-history-body' : 'ctxguard-alert-reason' },
          historical ? '上下文守卫 / context-guardian' : t(reasonKey)),
        h('div', { className: historical ? 'ctxguard-history-body' : 'ctxguard-alert-body' },
          isMeasured
            ? t('banner.live', { projected: fmtTokens(trip?.numerator), window: fmtTokens(trip?.denominator), ratio: fmtRatio(trip?.ratio), basis: t(trip?.basis === 'measured' ? 'basis.measured' : 'basis.projection') })
            : t('banner.history')),
        historical && trip?.message && h('div', { className: 'ctxguard-history-body' },
          trip.message.includes('context-guardian:') ? '守卫取消了当前回合。' : explainMessage(trip.message, t)),
        historical && h('div', { className: 'ctxguard-history-body', style: { opacity: .72 } }, t('banner.history.note')),
        !historical && h('div', { className: 'ctxguard-alert-next' }, t('banner.next')),
        !historical && compact && h('div', { className: 'ctxguard-alert-next', style: { fontWeight: 600 } }, compact.plan),
        !historical && compact?.job?.state === 'running' && h('div', { className: 'ctxguard-note', role: 'status' }, t('banner.compact.running')),
        !historical && compact?.job?.state === 'done' && h('div', { className: 'ctxguard-note', role: 'status' },
          t(compact.job.empty ? 'banner.compact.empty' : 'banner.compact.done')),
        !historical && compact?.job?.state === 'failed' && h('div', { className: 'ctxguard-note ctxguard-bad', role: 'alert' },
          t('banner.compact.failed', { message: compact.job.message || '' })),
        !historical && compact?.error !== undefined && h('div', { className: 'ctxguard-note ctxguard-bad', role: 'alert' },
          t('banner.compact.error', { message: compact.error })),
        !historical && (trip?.provider || trip?.model) && h('div', { className: 'ctxguard-alert-model' },
          t('banner.model', { provider: trip.provider || '?', model: trip.model || '?' })),
        !historical && h('div', { className: 'ctxguard-alert-actions' },
          compact && h('button', { type: 'button', className: 'ctxguard-btn save', disabled: compact.job?.state === 'running',
            onClick: compact.onCompact }, compact.job?.state === 'running' ? t('banner.compacting') : t('banner.compact')),
          compact && h('button', { type: 'button', className: 'ctxguard-btn', onClick: compact.onSettings }, t('banner.settings')),
          onRelease && h('button', { type: 'button', className: 'ctxguard-btn primary', disabled: busy, onClick: onRelease },
            busy ? t('banner.releasing') : t('banner.release')),
          onClose && h('button', { type: 'button', className: 'ctxguard-btn', disabled: busy, onClick: onClose }, t('banner.close'))),
        error !== undefined && h('div', { className: 'ctxguard-note', role: 'alert' }, t('banner.error', { message: error })),
      )
    }

    /** Choose which model summarizes the conversation when the current one cannot. */
    function CompactionSettings({ sessionId, config, lastCompaction, t, onClose, onSaved }) {
      const current = config?.compaction ?? { mode: 'off', provider: '', model: '' }
      const [mode, setMode] = useState(current.mode)
      const [provider, setProvider] = useState(current.provider)
      const [model, setModel] = useState(current.model)
      const [routes, setRoutes] = useState(null)
      const [busy, setBusy] = useState(false)
      const [note, setNote] = useState(undefined)
      useEffect(() => {
        let alive = true
        fetchRoutes(sessionId).then((value) => { if (alive) setRoutes(value) }).catch(() => { if (alive) setRoutes([]) })
        return () => { alive = false }
      }, [sessionId])
      useEffect(() => {
        const onKey = (event) => { if (event.key === 'Escape') onClose() }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [onClose])
      const save = async () => {
        setBusy(true); setNote(undefined)
        try {
          const value = await callConfig({ compaction: { mode, provider, model } })
          onSaved(value.config)
          setNote({ ok: true, text: t('cfg.saved') })
        } catch (err) {
          setNote({ ok: false, text: t('cfg.error', { message: messageOf(err) }) })
        } finally {
          setBusy(false)
        }
      }
      const modes = ['off', 'overflow', 'always']
      return h('div', { className: 'ctxguard-panel', role: 'dialog', 'aria-modal': 'false', 'aria-label': t('cfg.title') },
        h('div', { className: 'ctxguard-panel-title' }, t('cfg.title')),
        h('div', { className: 'ctxguard-panel-intro' }, t('cfg.intro')),
        h('fieldset', { className: 'ctxguard-fieldset' },
          h('legend', null, t('cfg.mode')),
          modes.map((value) => h('label', { key: value, className: 'ctxguard-radio' },
            h('input', { type: 'radio', name: 'ctxguard-mode', value, checked: mode === value, onChange: () => setMode(value) }),
            h('span', null, t('cfg.mode.' + value))))),
        h('label', { className: 'ctxguard-field' }, t('cfg.provider'),
          h('input', { type: 'text', value: provider, spellCheck: false, autoComplete: 'off', onChange: (e) => setProvider(e.target.value) })),
        h('label', { className: 'ctxguard-field' }, t('cfg.model'),
          h('input', { type: 'text', value: model, spellCheck: false, autoComplete: 'off', onChange: (e) => setModel(e.target.value) })),
        h('div', { className: 'ctxguard-note' }, routes !== null && routes.length === 0 ? t('cfg.recent.empty') : t('cfg.recent')),
        routes !== null && routes.length > 0 && h('div', { className: 'ctxguard-chips' },
          routes.map((route) => h('button', {
            key: route.provider + '/' + route.model, type: 'button', className: 'ctxguard-chip',
            onClick: () => { setProvider(route.provider); setModel(route.model) },
          }, route.provider + ' / ' + route.model + (route.contextWindow ? ' · ' + fmtTokens(route.contextWindow) : '')))),
        h('div', { className: 'ctxguard-note' }, t('cfg.warn')),
        lastCompaction && h('div', { className: 'ctxguard-note' }, t('cfg.last', {
          from: lastCompaction.from, to: lastCompaction.to, time: new Date(lastCompaction.at).toLocaleString('zh-CN', { hour12: false }),
        })),
        note && h('div', { className: 'ctxguard-note ' + (note.ok ? 'ctxguard-ok' : 'ctxguard-bad'), role: note.ok ? 'status' : 'alert' }, note.text),
        h('div', { className: 'ctxguard-alert-actions' },
          h('button', { type: 'button', className: 'ctxguard-btn save', disabled: busy, onClick: save }, busy ? t('cfg.saving') : t('cfg.save')),
          h('button', { type: 'button', className: 'ctxguard-btn', onClick: onClose }, t('cfg.close'))))
    }

    /** Header gauge and the unavoidable fixed alert for a live trip. */
    function Guardian({ sessionId, t }) {
      const [row, setRow] = useState(null)
      const [guardConfig, setGuardConfig] = useState(null)
      const [lastCompaction, setLastCompaction] = useState(null)
      const [settingsOpen, setSettingsOpen] = useState(false)
      const [compactError, setCompactError] = useState(undefined)
      const clickedAt = useRef(0)
      const [releasedNote, setReleasedNote] = useState(false)
      const [modalOpen, setModalOpen] = useState(false)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(undefined)
      const mounted = useRef(true)
      useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
      useEffect(() => { setReleasedNote(false); setRow(null); setModalOpen(false); setSettingsOpen(false) }, [sessionId])
      useEffect(() => {
        if (!sessionId) return undefined
        let timer
        let active = true
        async function tick() {
          try {
            const value = await fetchStatus(sessionId)
            if (!active || !mounted.current) return
            setRow(value.sessions?.find((entry) => entry?.sessionId === sessionId) ?? null)
            setGuardConfig(value.config ?? null)
            setLastCompaction(value.lastCompaction ?? null)
          } catch {
            // A transient network failure must not erase an already visible warning.
          } finally {
            if (active) timer = setTimeout(tick, POLL_MS)
          }
        }
        tick()
        return () => { active = false; clearTimeout(timer) }
      }, [sessionId])

      const trip = row?.tripped
      useEffect(() => {
        if (trip) { setReleasedNote(false); setModalOpen(true) }
        else setModalOpen(false)
      }, [sessionId, trip?.at])

      const onCompact = useCallback(async () => {
        if (!sessionId) return
        setCompactError(undefined)
        clickedAt.current = Date.now()
        try {
          await callCompact(sessionId)
          // Show progress at once; the next status read replaces this with the host's record.
          if (mounted.current) setRow((prev) => (prev ? { ...prev, compactJob: { state: 'running', startedAt: Date.now() } } : prev))
        } catch (err) {
          if (mounted.current) setCompactError(messageOf(err))
        }
      }, [sessionId])
      // A job counts only if it is running or was started from this page.
      const job = row?.compactJob && (row.compactJob.state === 'running' || row.compactJob.startedAt >= clickedAt.current - 5000)
        ? row.compactJob : null

      const onRelease = useCallback(async () => {
        if (!sessionId || busy) return
        setBusy(true); setError(undefined)
        try {
          await callRelease(sessionId)
          if (mounted.current) { setReleasedNote(true); setModalOpen(false) }
        } catch (err) {
          if (mounted.current) setError(messageOf(err))
        } finally {
          if (mounted.current) setBusy(false)
        }
      }, [sessionId, busy])

      const gauge = useMemo(() => {
        const pressure = row?.pressure
        const denominator = pressure?.contextWindow
        // DSH's own measurement first: the projection can stay at its pre-compaction value.
        const source = pressure?.measuredTokens !== undefined ? 'measured'
          : pressure?.projectedTokens !== undefined ? 'projection' : 'pressure'
        const numerator = pressure?.measuredTokens ?? pressure?.projectedTokens ?? pressure?.pressureTokens
        if (typeof denominator !== 'number' || denominator <= 0 || typeof numerator !== 'number') return null
        return { ratio: numerator / denominator, numerator, denominator, source, stale: row?.staleRoute === true }
      }, [row])
      if (!sessionId) return null

      const children = []
      if (gauge && !trip) {
        const pct = Math.min(100, Math.max(0, gauge.ratio * 100))
        const tone = gauge.ratio >= .9 ? 'danger' : gauge.ratio >= .75 ? 'warn' : ''
        children.push(h('span', { key: 'gauge', className: 'ctxguard-root', role: 'meter', 'aria-label': t('aria.gauge'),
          'aria-valuenow': Math.round(pct),
          title: gauge.stale
            ? t('gauge.stale', { window: fmtTokens(gauge.denominator) })
            : gauge.source === 'measured'
              ? t('gauge.hint', { measured: fmtTokens(gauge.numerator), window: fmtTokens(gauge.denominator) })
              : gauge.source === 'projection'
                ? t('gauge.hint.projection', { projected: fmtTokens(gauge.numerator), window: fmtTokens(gauge.denominator) })
                : t('gauge.hint.pressure', { pressure: fmtTokens(gauge.numerator), window: fmtTokens(gauge.denominator) }) },
          h('span', { className: 'ctxguard-gauge' }, h('span', { className: 'ctxguard-fill' + (tone ? ' ' + tone : ''), style: { width: pct + '%' } })),
          h('span', { className: 'ctxguard-label' }, t('gauge.label', { ratio: fmtRatio(gauge.ratio) }))))
      }
      const compactionOn = guardConfig?.compaction?.mode !== undefined && guardConfig.compaction.mode !== 'off'
      children.push(h('button', {
        key: 'compaction', type: 'button', className: 'ctxguard-btn', style: { padding: '3px 8px', fontSize: 12 },
        'aria-haspopup': 'dialog', onClick: () => setSettingsOpen(true),
      }, t(compactionOn ? 'cfg.button.on' : 'cfg.button')))
      if (settingsOpen) {
        children.push(createPortal(h(CompactionSettings, {
          key: 'settings', sessionId, config: guardConfig, lastCompaction, t,
          onClose: () => setSettingsOpen(false),
          onSaved: (next) => setGuardConfig(next),
        }), alertHost()))
      }
      if (trip && !releasedNote) children.push(h('button', { key: 'paused', type: 'button', className: 'ctxguard-btn', style: { color: '#f85149' }, onClick: () => setModalOpen(true) }, '上下文越界 · 已停止'))
      if (trip && modalOpen && !releasedNote && !settingsOpen) {
        children.push(createPortal(h('div', { key: 'alert', className: 'ctxguard-alert', role: 'alertdialog', 'aria-label': t('aria.banner') },
          h(WarningContent, {
            trip, t, onRelease, onClose: () => setModalOpen(false), busy, error,
            compact: { plan: compactionPlan(guardConfig, t), job, error: compactError, onCompact, onSettings: () => setSettingsOpen(true) },
          })), alertHost()))
      }
      if (!trip && job?.state === 'done' && !job.empty && clickedAt.current > 0 && Date.now() - job.endedAt < 60000) {
        children.push(h('span', { key: 'compact-ok', className: 'ctxguard-note ctxguard-ok', role: 'status' }, t('banner.compact.ok')))
      }
      if (releasedNote) children.push(h('span', { key: 'released', className: 'ctxguard-note', title: t('banner.released') }, '上下文守卫'))
      return children.length ? h(React.Fragment, null, ...children) : null
    }

    /** A persistent, history-positioned card, independent of in-memory parking. */
    function GuardianChatNode({ node, t }) {
      const trip = node.data?.trip
      if (!trip) return null
      return h('div', { className: 'ctxguard-history', role: 'alert' },
        h(WarningContent, { trip, t, historical: true }))
    }

    function chatNode(context, data) {
      return {
        key: context.key, kind: 'context-guardian-warning', id: context.id, target: 'chat',
        anchorSeq: data.seq + .05,
        location: context.start?.location ?? context.matches[0]?.location ?? { kind: 'unresolved' },
        visibility: 'visible', groupTree: 'turn', data,
      }
    }

    /** Core turn/end is enough, including when history is loaded in pages. */
    const warningDefinition = {
      kind: 'context-guardian-warning', target: 'chat',
      match(event) {
        return guardCancel(event) ? { id: String(event.data.turn), role: 'start' } : null
      },
      start(_context, match) {
        if (!guardCancel(match.event)) throw new Error('guardian warning requires guard turn/end')
        const event = match.event
        return {
          seq: event.seq, time: event.time, turn: event.data.turn,
          trip: { reason: 'guard-cancel', message: event.data.reason.reason.reason, historical: true },
        }
      },
      update(context) { return context.state },
      buildViewNode(context) {
        return context.state ? chatNode(context, context.state) : null
      },
    }

    const inject = ['slots', 'locale', 'uiConversation']
    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), PLUGIN + ': dictionaries')
      ctx.effect(() => installStyles(), PLUGIN + ': styles')
      ctx.uiConversation.events.register(warningDefinition)
      ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
        name: 'conversation.chat.node', key: 'context-guardian-warning', locale: NS,
      }, GuardianChatNode))
      ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
        name: 'conversation.session.header.actions', id: 'context-guardian', order: -6, locale: NS,
      }, Guardian))
    }

    return { name: PLUGIN, inject, apply, __test: { fmtTokens, fmtRatio, guardCancel, warningDefinition, explainMessage } }
  },
})
