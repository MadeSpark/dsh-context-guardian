import os from 'node:os'
import path from 'node:path'
const runtime = process.env.DSH_RUNTIME || 'D:/Ides/DSH/resources/app.asar/dsh/node_modules'
const moduleUrl = (name) => new URL('file:///' + path.join(runtime, '@deepseek-ai', name, 'lib', 'index.js').replace(/\\/g, '/')).href
const { Context } = await import(moduleUrl('cordis'))
const { SESSION_FORMAT_VERSION, adoptSessionEvent } = await import(moduleUrl('dsh-session'))
const persistencePlugin = await import(moduleUrl('dsh-session-persistence-jsonl'))
const ctx = new Context()
await ctx.plugin(persistencePlugin, { root: path.join(os.homedir(), '.dsh', 'sessions') })
const persistence = ctx.sessionPersistence
const id = 'session-5014c4a1-d8cc-45a2-8a9e-94e28fc849fd'
try {
  const handle = await persistence.open(id, 'read')
  const slice = await handle.read()
  const events = Array.isArray(slice) ? slice : slice.events
  const guards = events.filter((event) => event.type === 'context-guardian/tripped')
  for (const event of guards) adoptSessionEvent(event)
  console.log(JSON.stringify({ ok: true, harnessSessionVersion: SESSION_FORMAT_VERSION, events: events.length, guards: guards.map((e) => ({seq:e.seq,ignorable:e.ignorable,data:e.data})) }))
} catch (error) {
  console.error(JSON.stringify({ok:false,error:String(error)}))
  process.exitCode = 2
} finally {
  await ctx.fiber.dispose()
}
