/**
 * 额度快照表。插件与小工具读同一份最近记录；真正向上游取数之后才插入。
 * 插入时同步追加到坚果云个人库的设备 JSONL。
 *
 * 读取时按路由合并：本机最近若干行 + 个人库各设备历史里，每个路由取最近一次成功；
 * 失败只记进 lastAttempts，不覆盖别的设备的成功值。
 * PROVIDER_QUOTA_HISTORY=0 时不打开数据库、不追加日志（冒烟测试用）。
 * PROVIDER_QUOTA_DB 可改文件位置。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { QUOTA_SOURCES } from './core.js'
import { appendQuotaSnapshot, personalDataStatus, readLatestRouteStates } from './journal.js'

const RECENT_ROW_LIMIT = 64
/** 失败路由的退避序列：5 → 15 → 30 分钟，之后保持 30 分钟。 */
const RETRY_BACKOFF_MINUTES = [5, 15, 30]

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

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
  return { ok: true, updatedAt: null, routes: {}, routeSources: {}, lastAttempts: {}, journal: personalDataStatus() }
}

/** 本机快照表的最近若干行，旧→新。读失败时回空数组。 */
function readRecentRows(limit = RECENT_ROW_LIMIT) {
  let db
  try {
    db = openDb()
    const rows = db.prepare(
      'SELECT fetched_at, routes_json FROM quota_snapshot ORDER BY fetched_at DESC, id DESC LIMIT ?',
    ).all(limit)
    return rows.reverse()
  } catch (error) {
    return []
  } finally {
    if (db !== undefined) db.close()
  }
}

function routesOf(row) {
  try {
    const parsed = JSON.parse(String(row.routes_json))
    return parsed !== null && typeof parsed === 'object' && Array.isArray(parsed) !== true ? parsed : {}
  } catch (error) {
    return {}
  }
}

/**
 * 把本机历史行与共享库的按路由结果合并成一份快照。
 * 成功值按路由自己的 fetchedAt 取最新；失败只进 lastAttempts。
 */
function mergeRouteHistory(rows, shared) {
  const merged = emptySnapshot()

  function considerSuccess(id, entry, at, device) {
    const current = merged.routeSources[id]
    if (current !== undefined && at < current.fetchedAt) return
    merged.routes[id] = { ...entry, fetchedAt: at }
    merged.routeSources[id] = { device, fetchedAt: at }
    if (merged.updatedAt === null || at > merged.updatedAt) merged.updatedAt = at
  }

  function considerAttempt(id, entry, at, device) {
    const current = merged.lastAttempts[id]
    if (current !== undefined && at < current.fetchedAt) return
    merged.lastAttempts[id] = {
      ok: false,
      reason: typeof entry.reason === 'string' && entry.reason.length > 0 ? entry.reason : 'unknown',
      fetchedAt: at,
      device,
    }
  }

  for (const row of rows) {
    const rowAt = finite(Number(row.fetched_at))
    if (rowAt === null) continue
    for (const [id, entry] of Object.entries(routesOf(row))) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
      const at = finite(entry.fetchedAt) ?? rowAt
      if (entry.ok === true) considerSuccess(id, entry, at, null)
      else considerAttempt(id, entry, at, null)
    }
  }

  for (const [id, entry] of Object.entries(shared.routes)) {
    const at = finite(entry.fetchedAt)
    if (at === null) continue
    const source = shared.routeSources[id]
    considerSuccess(id, entry, at, source !== undefined ? source.device : null)
  }
  for (const [id, attempt] of Object.entries(shared.lastAttempts)) {
    considerAttempt(id, attempt, attempt.fetchedAt, attempt.device)
  }

  for (const id of Object.keys(merged.lastAttempts)) {
    const success = merged.routes[id]
    if (success !== undefined && (finite(success.fetchedAt) ?? 0) >= merged.lastAttempts[id].fetchedAt) {
      delete merged.lastAttempts[id]
    }
  }
  return merged
}

/** 最近一次成功快照（按路由合并）。没有记录或历史被关掉时回空快照。 */
export function readLatestSnapshot() {
  if (historyEnabled() !== true) return emptySnapshot()
  return mergeRouteHistory(readRecentRows(), readLatestRouteStates())
}

function backoffPath() {
  return path.join(path.dirname(quotaDbPath()), 'backoff.json')
}

function readBackoff() {
  try {
    const parsed = JSON.parse(readFileSync(backoffPath(), 'utf8'))
    return parsed !== null && typeof parsed === 'object' && Array.isArray(parsed) !== true ? parsed : {}
  } catch (error) {
    return {}
  }
}

function writeBackoff(state) {
  try {
    mkdirSync(path.dirname(backoffPath()), { recursive: true })
    const tmp = backoffPath() + '.tmp'
    writeFileSync(tmp, JSON.stringify(state), 'utf8')
    renameSync(tmp, backoffPath())
  } catch (error) {
    process.stderr.write('quota retry state was not stored\n')
  }
}

/** 连续失败 1/2/3+ 次后的下次重试间隔。 */
export function retryBackoffMs(fails) {
  const index = Math.min(Math.max(Number.isInteger(fails) ? fails : 1, 1), RETRY_BACKOFF_MINUTES.length) - 1
  return RETRY_BACKOFF_MINUTES[index] * 60 * 1000
}

/**
 * 按路由决定这次 refresh 该打哪些上游：
 * 该路由最近一次成功还在新鲜窗口内 → 跳过；失败路由在退避期内 → 跳过。
 * `force`（手动刷新）只绕过退避，不绕过成功路由的新鲜窗口。
 */
export function planRefresh(now = Date.now(), options = {}) {
  const latest = readLatestSnapshot()
  const backoff = readBackoff()
  const force = options !== null && typeof options === 'object' && options.force === true
  const fetch = []
  const skip = {}
  for (const id of Object.keys(QUOTA_SOURCES)) {
    const success = latest.routes[id]
    const successAt = success !== undefined ? finite(success.fetchedAt) : null
    if (successAt !== null) {
      const age = now - successAt
      if (age >= 0 && age <= freshWindowMs()) {
        skip[id] = 'fresh'
        continue
      }
    }
    const entry = backoff[id]
    const nextAt = entry !== undefined ? finite(entry.nextAt) : null
    if (force !== true && nextAt !== null && now < nextAt) {
      skip[id] = 'backoff'
      continue
    }
    fetch.push(id)
  }
  return { fetch, skip, snapshot: latest, forced: force }
}

/** 记录本次 refresh 各数据源的结果：成功清退避，失败累加并安排下次。 */
export function recordRefreshResults(sourceIds, routes, now = Date.now()) {
  const state = readBackoff()
  for (const id of sourceIds) {
    const entry = routes !== null && typeof routes === 'object' ? routes[id] : null
    if (entry !== null && typeof entry === 'object' && entry.ok === true) {
      delete state[id]
      continue
    }
    const prevFails = state[id] !== null && typeof state[id] === 'object' && Number.isInteger(state[id].fails)
      ? state[id].fails
      : 0
    const fails = prevFails + 1
    state[id] = {
      fails,
      lastAt: now,
      nextAt: now + retryBackoffMs(fails),
      reason: entry !== null && typeof entry === 'object' && typeof entry.reason === 'string' ? entry.reason : 'unknown',
    }
  }
  writeBackoff(state)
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
 * 15 分钟内已有成功用量时回那一份，调用方据此不再打上游。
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
