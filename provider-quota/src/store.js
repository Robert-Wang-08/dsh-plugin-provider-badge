/**
 * 额度快照表。插件与小工具读同一份最近记录；真正向上游取数之后才插入。
 * 插入时同步追加到坚果云个人库的设备 JSONL。读最近一条时，取 sqlite 与个人库中较新的时间。
 * PROVIDER_QUOTA_HISTORY=0 时不打开数据库、不追加日志（冒烟测试用）。
 * PROVIDER_QUOTA_DB 可改文件位置。
 */
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { appendQuotaSnapshot, readLatestJournal } from './journal.js'

export function quotaDbPath() {
  const override = process.env.PROVIDER_QUOTA_DB
  if (typeof override === 'string' && override.length > 0) return override
  const base = process.env.LOCALAPPDATA
    || path.join(process.env.USERPROFILE || '', 'AppData', 'Local')
  return path.join(base, 'provider-quota', 'quota.sqlite')
}

export function historyEnabled() {
  return process.env.PROVIDER_QUOTA_HISTORY !== '0'
}

function openDb() {
  const file = quotaDbPath()
  mkdirSync(path.dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec(`CREATE TABLE IF NOT EXISTS quota_snapshot (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    fetched_at INTEGER NOT NULL,
    routes_json TEXT NOT NULL
  )`)
  db.exec('CREATE INDEX IF NOT EXISTS idx_quota_snapshot_fetched ON quota_snapshot (fetched_at DESC, id DESC)')
  return db
}

export function emptySnapshot() {
  return { ok: true, updatedAt: null, routes: {} }
}

function snapshotFromRow(row) {
  if (row === undefined || row === null) return emptySnapshot()
  const routes = JSON.parse(String(row.routes_json))
  const fetchedAt = Number(row.fetched_at)
  return {
    ok: true,
    updatedAt: Number.isFinite(fetchedAt) ? fetchedAt : null,
    routes: routes !== null && typeof routes === 'object' && Array.isArray(routes) !== true ? routes : {},
  }
}

function readLatestFromDb() {
  let db
  try {
    db = openDb()
    const row = db.prepare(
      'SELECT fetched_at, routes_json FROM quota_snapshot ORDER BY fetched_at DESC, id DESC LIMIT 1',
    ).get()
    return snapshotFromRow(row)
  } catch (error) {
    return emptySnapshot()
  } finally {
    if (db !== undefined) db.close()
  }
}

function newerSnapshot(fromDb, fromJournal) {
  if (fromJournal === null || fromJournal === undefined) return fromDb
  const dbAt = fromDb.updatedAt
  const journalAt = fromJournal.updatedAt
  if (dbAt === null || (typeof journalAt === 'number' && (typeof dbAt !== 'number' || journalAt > dbAt))) {
    return fromJournal
  }
  return fromDb
}

/** 把其他设备同步过来的快照写入本机表，保留原来的时间，不再追加个人库。 */
function rememberSnapshot(snapshot) {
  const fetchedAt = snapshot.updatedAt
  if (typeof fetchedAt !== 'number' || Number.isFinite(fetchedAt) !== true) return
  const routes = snapshot.routes !== null && typeof snapshot.routes === 'object' && Array.isArray(snapshot.routes) !== true
    ? snapshot.routes
    : {}
  let db
  try {
    db = openDb()
    const existing = db.prepare('SELECT id FROM quota_snapshot WHERE fetched_at = ? LIMIT 1').get(fetchedAt)
    if (existing !== undefined && existing !== null) return
    db.prepare('INSERT INTO quota_snapshot (fetched_at, routes_json) VALUES (?, ?)').run(fetchedAt, JSON.stringify(routes))
  } catch (error) {
    process.stderr.write('quota snapshot was not stored\n')
  } finally {
    if (db !== undefined) db.close()
  }
}

/** 最近一行。没有记录或历史被关掉时回空快照。个人库较新时写入本机表后再返回。 */
export function readLatestSnapshot() {
  if (historyEnabled() !== true) return emptySnapshot()
  const fromDb = readLatestFromDb()
  const fromJournal = readLatestJournal()
  if (fromJournal !== null && (fromDb.updatedAt === null || fromJournal.updatedAt > fromDb.updatedAt)) {
    rememberSnapshot(fromJournal)
  }
  return newerSnapshot(fromDb, fromJournal)
}

export const FRESH_WINDOW_MS = 15 * 60 * 1000

export function freshWindowMs() {
  const raw = Number(process.env.PROVIDER_QUOTA_FRESH_MS)
  if (Number.isFinite(raw) && raw >= 0) return raw
  return FRESH_WINDOW_MS
}

/** 至少一条路由成功才算有可用用量。全失败的快照不占用 15 分钟窗口。 */
function hasSuccessfulRoute(routes) {
  if (routes === null || typeof routes !== 'object' || Array.isArray(routes)) return false
  for (const entry of Object.values(routes)) {
    if (entry !== null && typeof entry === 'object' && Array.isArray(entry) !== true && entry.ok === true) {
      return true
    }
  }
  return false
}

/**
 * 15 分钟内已有成功用量时回那一行，调用方据此不再打上游。
 * 没有记录、全部失败，或已经超过窗口时回 null。
 */
export function readFreshSnapshot(now = Date.now()) {
  if (historyEnabled() !== true) return null
  const latest = readLatestSnapshot()
  const at = latest.updatedAt
  if (typeof at !== 'number' || Number.isFinite(at) !== true) return null
  if (hasSuccessfulRoute(latest.routes) !== true) return null
  const age = now - at
  const windowMs = freshWindowMs()
  if (age >= 0 && age <= windowMs) return latest
  if (age < 0 && -age <= windowMs) return latest
  return null
}

/**
 * 把刚取到的 routes 插成新行，并回与额度端点相同的 `{ok, updatedAt, routes}`。
 * 写库失败仍回这份新数据，调用方不会因此丢掉刚取到的用量。
 */
export function insertSnapshot(routes) {
  const safe = routes !== null && typeof routes === 'object' && Array.isArray(routes) !== true ? routes : {}
  const fetchedAt = Date.now()
  const body = { ok: true, updatedAt: fetchedAt, routes: safe }
  if (historyEnabled() !== true) return body
  let db
  try {
    db = openDb()
    db.prepare('INSERT INTO quota_snapshot (fetched_at, routes_json) VALUES (?, ?)').run(fetchedAt, JSON.stringify(safe))
  } catch (error) {
    process.stderr.write('quota snapshot was not stored\n')
  } finally {
    if (db !== undefined) db.close()
  }
  appendQuotaSnapshot({ fetchedAt, routes: safe })
  return body
}
