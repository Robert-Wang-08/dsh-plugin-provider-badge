/**
 * 跨设备按路由合并的回归测试。
 * 场景：A 设备甲路成功、乙路失败；B 设备相反；以及失败比成功更新的情况。
 * 运行：node --test provider-quota/test/route-merge.test.mjs
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

const root = mkdtempSync(path.join(os.tmpdir(), 'quota-merge-'))
const dataRoot = path.join(root, '个人数据')
const journalDir = path.join(dataRoot, 'provider-quota')
const dbPath = path.join(root, 'quota.sqlite')

function writeDevice(device, records) {
  const dir = path.join(journalDir, device)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'events.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
}

function route(ok, fetchedAt, extra = {}) {
  return { ok, fetchedAt, windows: [{ windowSeconds: 18000, usedPercent: 10, resetsAt: 1900000000 }], ...extra }
}

function record(device, fetchedAt, routes) {
  return { schema: 1, kind: 'provider-quota', device, fetchedAt, routes }
}

process.env.SKILLHUB_ROOT = root
process.env.PROVIDER_QUOTA_HISTORY = '1'
process.env.PROVIDER_QUOTA_DB = dbPath
delete process.env.PROVIDER_QUOTA_JOURNAL

writeDevice('DEV-A', [
  record('DEV-A', 1000, {
    'openai-codex': route(true, 1000),
    'kimi-coding': route(true, 1000),
    'opencode-go': route(false, 1500, { reason: 'network' }),
  }),
])
writeDevice('DEV-B', [
  record('DEV-B', 2000, {
    'openai-codex': route(false, 2000, { reason: 'not-configured' }),
    'kimi-coding': route(true, 2000),
    'opencode-go': route(true, 2000),
  }),
])

const { readLatestRouteStates } = await import('../src/journal.js')
const { planRefresh, readLatestSnapshot, recordRefreshResults, retryBackoffMs, insertSnapshot } = await import('../src/store.js')

test('按路由取最近成功，失败不覆盖别的设备', () => {
  const merged = readLatestRouteStates()
  assert.equal(merged.routes['openai-codex'].ok, true)
  assert.equal(merged.routes['openai-codex'].fetchedAt, 1000)
  assert.equal(merged.routeSources['openai-codex'].device, 'DEV-A')
  assert.equal(merged.lastAttempts['openai-codex'].reason, 'not-configured')
  assert.equal(merged.lastAttempts['openai-codex'].device, 'DEV-B')
  assert.equal(merged.routes['kimi-coding'].fetchedAt, 2000)
  assert.equal(merged.routeSources['kimi-coding'].device, 'DEV-B')
  assert.equal(merged.routes['opencode-go'].ok, true)
  // 乙路的失败比成功旧，不再作为 lastAttempt 暴露。
  assert.equal(merged.lastAttempts['opencode-go'], undefined)
  assert.equal(merged.updatedAt, 2000)
})

test('本机快照行与共享库按路由合并，失败只进 lastAttempts', () => {
  const db = new DatabaseSync(dbPath)
  db.exec(`CREATE TABLE IF NOT EXISTS quota_snapshot (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    fetched_at INTEGER NOT NULL,
    routes_json TEXT NOT NULL
  )`)
  db.prepare('INSERT INTO quota_snapshot (fetched_at, routes_json) VALUES (?, ?)').run(3000, JSON.stringify({
    'openai-codex': { ok: false, reason: 'not-configured' },
    'kimi-coding': route(true, 3000),
  }))
  db.close()

  const snapshot = readLatestSnapshot()
  assert.equal(snapshot.routes['openai-codex'].ok, true)
  assert.equal(snapshot.routes['openai-codex'].fetchedAt, 1000)
  assert.equal(snapshot.lastAttempts['openai-codex'].fetchedAt, 3000)
  assert.equal(snapshot.routes['kimi-coding'].fetchedAt, 3000)
  assert.equal(snapshot.updatedAt, 3000)
})

test('insertSnapshot 仍写本机行并追加本设备日志', () => {
  const before = readLatestRouteStates().routes['opencode-go'].fetchedAt
  const inserted = insertSnapshot({ 'opencode-go': route(true, Date.now()) })
  assert.equal(inserted.ok, true)
  const after = readLatestRouteStates()
  assert.equal(after.routes['opencode-go'].ok, true)
  assert.ok(after.routes['opencode-go'].fetchedAt > before)
})

test('失败路由按 5/15/30 分钟退避，force 绕开退避', () => {
  assert.equal(retryBackoffMs(1), 5 * 60 * 1000)
  assert.equal(retryBackoffMs(2), 15 * 60 * 1000)
  assert.equal(retryBackoffMs(3), 30 * 60 * 1000)
  assert.equal(retryBackoffMs(9), 30 * 60 * 1000)

  const base = Date.now() + 60 * 60 * 1000
  recordRefreshResults(['openai-codex'], { 'openai-codex': { ok: false, reason: 'not-configured' } }, base)
  const blocked = planRefresh(base + 60 * 1000)
  assert.equal(blocked.skip['openai-codex'], 'backoff')
  assert.equal(blocked.fetch.includes('openai-codex'), false)
  const forced = planRefresh(base + 60 * 1000, { force: true })
  assert.equal(forced.fetch.includes('openai-codex'), true)
  const later = planRefresh(base + 6 * 60 * 1000)
  assert.equal(later.fetch.includes('openai-codex'), true)

  insertSnapshot({ 'openai-codex': { ok: true, fetchedAt: base + 6 * 60 * 1000 } })
  recordRefreshResults(['openai-codex'], { 'openai-codex': { ok: true } }, base + 6 * 60 * 1000)
  const recovered = planRefresh(base + 6 * 60 * 1000)
  assert.equal(recovered.skip['openai-codex'], 'fresh')
})

test.after(() => {
  rmSync(root, { recursive: true, force: true })
})
