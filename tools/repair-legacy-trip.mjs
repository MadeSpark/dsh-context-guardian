/**
 * One-shot repair for dsh-context-guardian v1.0's non-ignorable custom event.
 * Preserves every record and seq; only adds {ignorable:true} to the guard event.
 * Uses the same named Windows session semaphore as the official persistence
 * backend, a stable-size/hash check, an exclusive backup, and atomic replace.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import zlib from 'node:zlib'
import { createRequire } from 'node:module'

// 用法：node tools/repair-legacy-trip.mjs <sessionId> <项目目录名>
//   项目目录名形如 --D-Projects-Demo--，就是 ~/.dsh/sessions/ 下那一层
//   也可用环境变量 DSH_SESSION_ID / DSH_PROJECT_DIR 传；DSH_GUARD_SEQ 可锁定要修的 seq。
const sessionId = process.argv[2] || process.env.DSH_SESSION_ID
const projectDirName = process.argv[3] || process.env.DSH_PROJECT_DIR
if (!sessionId || !projectDirName) {
  console.error('用法：node tools/repair-legacy-trip.mjs <sessionId> <项目目录名>')
  process.exit(1)
}
const expectedSeq = process.env.DSH_GUARD_SEQ ? Number(process.env.DSH_GUARD_SEQ) : undefined
const dir = path.join(os.homedir(), '.dsh', 'sessions', projectDirName, sessionId)
const file = path.join(dir, 'session.v4.jsonl.zstd')
const backup = path.join(dir, 'session.v4.jsonl.zstd.before-guardian-ignorable-repair-' + Date.now())
const stamp = Date.now()
const temporary = path.join(dir, '.guardian-repair-' + stamp + '.tmp')
if (path.resolve(dir) !== path.dirname(file) || path.dirname(backup) !== path.resolve(dir)) throw new Error('unsafe repair path')
if (process.platform !== 'win32') throw new Error('this repair is for the affected Windows profile')

const require = createRequire(path.join(os.homedir(), '.dsh', 'profiles', 'desktop', 'package.json'))
const koffi = require('koffi')
const kernel32 = koffi.load('kernel32.dll')
const api = {
  createSemaphoreW: kernel32.func('__stdcall', 'CreateSemaphoreW', 'intptr', ['void*', 'int', 'int', 'str16']),
  waitForSingleObject: kernel32.func('__stdcall', 'WaitForSingleObject', 'uint', ['intptr', 'uint']),
  releaseSemaphore: kernel32.func('__stdcall', 'ReleaseSemaphore', 'int', ['intptr', 'int', 'void*']),
  closeHandle: kernel32.func('__stdcall', 'CloseHandle', 'int', ['intptr']),
  getLastError: kernel32.func('__stdcall', 'GetLastError', 'uint', []),
}
const lockName = 'Local\\dsh-session-lock-' + crypto.createHash('sha256').update(path.resolve(path.join(dir, 'session.lock')).toLowerCase()).digest('hex')
const lock = api.createSemaphoreW(null, 1, 1, lockName)
if (lock === 0) throw new Error('CreateSemaphoreW failed: ' + api.getLastError())
const wait = api.waitForSingleObject(lock, 0)
if (wait !== 0) {
  api.closeHandle(lock)
  throw new Error('session is active or locked; close it before repair (WaitForSingleObject=' + wait + ')')
}
let acquired = true
function unlock() {
  if (!acquired) return
  acquired = false
  if (api.releaseSemaphore(lock, 1, null) === 0) throw new Error('ReleaseSemaphore failed')
  if (api.closeHandle(lock) === 0) throw new Error('CloseHandle failed')
}
const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex')

function frames(buffer) {
  const result = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4 || buffer.readUInt32LE(offset) !== 0xfd2fb528) throw new Error('invalid/torn Zstandard frame at ' + offset)
    offset += 4
    const descriptor = buffer.readUInt8(offset++)
    const flag = descriptor >>> 6
    const single = (descriptor & 32) !== 0
    const checksum = (descriptor & 4) !== 0
    const dictionary = descriptor & 3
    offset += (single ? 0 : 1) + (dictionary === 3 ? 4 : dictionary) + (flag === 0 ? (single ? 1 : 0) : 1 << flag)
    for (;;) {
      const header = buffer.readUIntLE(offset, 3)
      offset += 3
      const last = (header & 1) !== 0
      const type = (header >>> 1) & 3
      const size = header >>> 3
      offset += type === 1 ? 1 : size
      if (offset > buffer.length) throw new Error('torn Zstandard block')
      if (last) break
    }
    if (checksum) offset += 4
    if (offset > buffer.length) throw new Error('torn Zstandard checksum')
    result.push({ start, end: offset })
  }
  return result
}

function repair(source) {
  let count = 0
  const output = []
  const events = []
  for (const range of frames(source)) {
    let outputDirty = false
    const decoded = zlib.zstdDecompressSync(source.subarray(range.start, range.end))
    const text = decoded.toString('utf8')
    const lines = text.split('\n')
    const tail = lines.pop()
    if (tail !== '') throw new Error('unexpected partial JSONL record in complete frame')
    const changed = lines.map((line) => {
      if (line === '') return line
      const event = JSON.parse(line)
      events.push(event)
      if (event.type !== 'context-guardian/tripped') return line
      if (expectedSeq !== undefined && event.seq !== expectedSeq) throw new Error('unexpected guard event seq: ' + event.seq)
      if (event.ignorable === true) return line
      count++
      outputDirty = true
      return JSON.stringify({ ...event, ignorable: true })
    })
    output.push(!outputDirty ? source.subarray(range.start, range.end) : zlib.zstdCompressSync(Buffer.from(changed.join('\n') + '\n'), { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } }))
  }
  if (count !== 1) throw new Error('expected exactly one event requiring repair; found ' + count)
  const guard = events.find((event) => event.type === 'context-guardian/tripped')
  const ordinary = events.filter((event) => event.type !== 'session')
  for (let i = 0; i < ordinary.length; i++) {
    if (ordinary[i].seq !== i) throw new Error('non-contiguous history at seq ' + ordinary[i].seq)
  }
  return { output: Buffer.concat(output), guard }
}

try {
  const initial = await fsp.readFile(file)
  const repaired = repair(initial)
  const beforeStat = await fsp.stat(file)
  await fsp.copyFile(file, backup, fs.constants.COPYFILE_EXCL)
  const backupHash = sha256(await fsp.readFile(backup))
  if (backupHash !== sha256(initial)) throw new Error('backup hash differs; not touching source')
  // Rewrite only the single guard event; all other decoded event envelopes remain identical.
  const handle = await fsp.open(temporary, 'wx', 0o600)
  try {
    await handle.writeFile(repaired.output)
    await handle.sync()
  } finally {
    await handle.close()
  }
  const staged = await fsp.readFile(temporary)
  const afterStat = await fsp.stat(file)
  if (beforeStat.size !== afterStat.size || beforeStat.mtimeMs !== afterStat.mtimeMs || sha256(await fsp.readFile(file)) !== sha256(initial)) {
    throw new Error('source changed during repair; staged output was not published')
  }
  await fsp.rename(temporary, file)
  const final = await fsp.readFile(file)
  if (sha256(final) !== sha256(staged)) throw new Error('published file differs from validated staging output')
  console.log(JSON.stringify({ok:true, file, backup, beforeBytes:initial.length, afterBytes:final.length, guard:repaired.guard}, null, 2))
} finally {
  await fsp.rm(temporary, {force:true}).catch(() => undefined)
  unlock()
}
