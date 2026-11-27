/**
 * 校验 dsh-context-guardian 的历史记录修复没有改动任何内容，只给 guard 事件补了 ignorable:true。
 *
 * 用法：node tools/check-history-integrity.mjs <session 目录> [原始文件] [修复后文件]
 *   原始文件默认 <session 目录>/session.v4.jsonl.zstd.before-guardian-ignorable-repair
 *   修复后文件默认 <session 目录>/session.v4.jsonl.zstd
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import assert from 'node:assert/strict'

const sessionDir = process.argv[2] || process.env.DSH_SESSION_DIR
if (!sessionDir) {
  console.error('用法：node tools/check-history-integrity.mjs <session 目录> [原始文件] [修复后文件]')
  process.exit(1)
}
const dir = path.resolve(sessionDir)
const originalFile = path.resolve(process.argv[3] || path.join(dir, 'session.v4.jsonl.zstd.before-guardian-ignorable-repair'))
const repairedFile = path.resolve(process.argv[4] || path.join(dir, 'session.v4.jsonl.zstd'))

function inspect(file) {
  const buffer = fs.readFileSync(file)
  const hash = crypto.createHash('sha256')
  let offset = 0
  let count = 0
  const guards = []
  while (offset < buffer.length) {
    const start = offset
    assert.equal(buffer.readUInt32LE(offset), 0xfd2fb528)
    offset += 4
    const descriptor = buffer[offset++]
    const flag = descriptor >>> 6
    const single = !!(descriptor & 32)
    const dict = descriptor & 3
    offset += (single ? 0 : 1) + (dict === 3 ? 4 : dict) + (flag === 0 ? (single ? 1 : 0) : 1 << flag)
    for (;;) {
      const h = buffer.readUIntLE(offset, 3)
      offset += 3
      offset += ((h >>> 1) & 3) === 1 ? 1 : h >>> 3
      if (h & 1) break
    }
    if (descriptor & 4) offset += 4
    const plain = zlib.zstdDecompressSync(buffer.subarray(start, offset)).toString('utf8')
    for (const line of plain.split('\n')) {
      if (!line) continue
      const entry = JSON.parse(line)
      if (entry.type === 'context-guardian/tripped') guards.push({ seq: entry.seq, ignorable: entry.ignorable })
      delete entry.ignorable
      hash.update(JSON.stringify(entry) + '\n')
      count++
    }
  }
  return { count, semanticHash: hash.digest('hex'), guards }
}

const original = inspect(originalFile)
const repaired = inspect(repairedFile)
if (repaired.count !== original.count) {
  // 备份之后会话继续演进（新增、压缩重写）时，两个文件不再可比。
  console.error(JSON.stringify({
    ok: false,
    reason: '备份之后会话已经继续演进，记录数已变化，不能据此判定完整性',
    originalRecords: original.count,
    repairedRecords: repaired.count,
  }))
  process.exit(2)
}
assert.equal(repaired.count, original.count, '记录数不一致')
assert.equal(repaired.semanticHash, original.semanticHash, '去掉 ignorable 后内容哈希应完全一致')
assert.equal(repaired.guards.length, original.guards.length, 'guard 事件数不一致')
for (const g of repaired.guards) assert.equal(g.ignorable, true, 'seq ' + g.seq + ' 缺少 ignorable:true')
for (const g of original.guards) assert.equal(g.ignorable, undefined, 'seq ' + g.seq + ' 原本就该没有 ignorable')

console.log(JSON.stringify({
  ok: true,
  records: repaired.count,
  guards: repaired.guards.map((g) => g.seq),
  onlyChange: 'guard 事件补 ignorable=true',
  semanticHash: repaired.semanticHash,
}))
