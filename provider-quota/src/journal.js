/**
 * 坚果云个人库追加日志。每台设备一份 JSONL，只追加，不改写整文件。
 * 本地 sqlite 仍是最近一条的快速索引；这里是可同步的持久副本。
 * 不写凭据、令牌、账号标识。
 * PROVIDER_QUOTA_HISTORY=0 时额度与预算都不追加（冒烟测试）。
 * PROVIDER_QUOTA_JOURNAL 为额度文件完整路径，或 0 只关额度日志。
 * USAGE_BUDGET_JOURNAL 为预算文件完整路径，或 0 只关预算日志。
 */
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const TAIL_BYTES = 256 * 1024
const SECRET_TEXT = /bearer|eyJ[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9]|refresh|access_token|api[_-]?key|authorization|accountid/i

export function deviceName() {
  const raw = process.env.COMPUTERNAME || os.hostname() || 'unknown'
  const cleaned = String(raw).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64)
  return cleaned.length > 0 ? cleaned : 'unknown'
}

/** 个人库根目录的解析结果：ok/root/reason/candidates，供调用方区分“没配置”与“读了但为空”。 */
export function personalDataStatus() {
  const candidates = []
  const skillhub = process.env.SKILLHUB_ROOT
  if (typeof skillhub === 'string' && skillhub.length > 0) {
    candidates.push(path.join(skillhub, '个人数据'))
  }
  candidates.push(path.join('C:\\nutstore', 'Skill+Tool', 'skillhub', '个人数据'))
  candidates.push(path.join('C:\\syncJIANGUO', 'Skill+Tool', 'skillhub', '个人数据'))
  candidates.push(path.join('D:\\nutstore', 'Skill+Tool', 'skillhub', '个人数据'))
  for (const root of candidates) {
    if (existsSync(root)) return { ok: true, root, reason: null, candidates }
  }
  return { ok: false, root: null, reason: 'root-not-found', candidates }
}

export function personalDataRoot() {
  return personalDataStatus().root
}

let rootWarningWritten = false

function warnRootMissing(label) {
  if (rootWarningWritten === true) return
  rootWarningWritten = true
  const status = personalDataStatus()
  process.stderr.write(
    `${label} journal skipped: shared library root not found (set SKILLHUB_ROOT); tried: ${status.candidates.join(' | ')}\n`,
  )
}

function historyOn() {
  return process.env.PROVIDER_QUOTA_HISTORY !== '0'
}

export function quotaJournalEnabled() {
  return historyOn() && process.env.PROVIDER_QUOTA_JOURNAL !== '0'
}

export function budgetJournalEnabled() {
  return historyOn() && process.env.USAGE_BUDGET_JOURNAL !== '0'
}

export function quotaJournalPath() {
  const override = process.env.PROVIDER_QUOTA_JOURNAL
  if (typeof override === 'string' && override.length > 0 && override !== '0') return override
  const root = personalDataRoot()
  if (root === null) return null
  return path.join(root, 'provider-quota', deviceName(), 'events.jsonl')
}

export function budgetJournalPath() {
  const override = process.env.USAGE_BUDGET_JOURNAL
  if (typeof override === 'string' && override.length > 0 && override !== '0') return override
  const root = personalDataRoot()
  if (root === null) return null
  return path.join(root, 'usage-budget', deviceName(), 'events.jsonl')
}

export function gatewayJournalEnabled() {
  return historyOn() && process.env.GATEWAY_JOURNAL !== '0'
}

export function gatewayJournalPath() {
  const override = process.env.GATEWAY_JOURNAL
  if (typeof override === 'string' && override.length > 0 && override !== '0') return override
  const root = personalDataRoot()
  if (root === null) return null
  return path.join(root, 'aigateway', deviceName(), 'events.jsonl')
}

export function serviceJournalEnabled() {
  return historyOn() && process.env.SERVICE_JOURNAL !== '0'
}

export function serviceJournalPath() {
  const override = process.env.SERVICE_JOURNAL
  if (typeof override === 'string' && override.length > 0 && override !== '0') return override
  const root = personalDataRoot()
  if (root === null) return null
  return path.join(root, 'service-usage', deviceName(), 'events.jsonl')
}

function finiteNum(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function safeLabel(value, max) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (text.length === 0 || text.length > max) return null
  if (SECRET_TEXT.test(text)) return null
  return text
}

function sanitizeWindow(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const windowSeconds = finiteNum(raw.windowSeconds)
  const usedPercent = finiteNum(raw.usedPercent)
  if (windowSeconds === null || windowSeconds <= 0 || usedPercent === null) return null
  return {
    windowSeconds,
    usedPercent,
    resetsAt: finiteNum(raw.resetsAt),
    resetAfterSeconds: finiteNum(raw.resetAfterSeconds),
  }
}

function sanitizeExtraUsage(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const extra = {
    totalCents: finiteNum(raw.totalCents),
    balanceCents: finiteNum(raw.balanceCents),
    monthlyUsedCents: finiteNum(raw.monthlyUsedCents),
    monthlyChargeLimitCents: finiteNum(raw.monthlyChargeLimitCents),
    monthlyChargeLimitEnabled: raw.monthlyChargeLimitEnabled === true,
    currency: safeLabel(raw.currency, 8),
    status: safeLabel(raw.status, 40),
  }
  const hasMoney = extra.totalCents !== null || extra.balanceCents !== null
    || extra.monthlyUsedCents !== null || extra.monthlyChargeLimitCents !== null
  if (hasMoney !== true && extra.status === null) return null
  return extra
}

function sanitizeCredits(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  return {
    hasCredits: raw.hasCredits === true,
    unlimited: raw.unlimited === true,
    balance: safeLabel(raw.balance, 32),
  }
}

export function sanitizeRoutes(routes) {
  if (routes === null || typeof routes !== 'object' || Array.isArray(routes)) return {}
  const out = {}
  for (const [key, raw] of Object.entries(routes)) {
    const id = safeLabel(key, 40)
    if (id === null || raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const entry = { ok: raw.ok === true }
    const plan = safeLabel(raw.plan, 40)
    if (plan !== null) entry.plan = plan
    const reason = safeLabel(raw.reason, 40)
    if (reason !== null && /^[a-z0-9-]{1,40}$/.test(reason)) entry.reason = reason
    if (raw.limitReached === true || raw.limitReached === false) entry.limitReached = raw.limitReached
    if (Array.isArray(raw.windows)) {
      const windows = []
      for (const window of raw.windows) {
        const clean = sanitizeWindow(window)
        if (clean !== null && windows.length < 8) windows.push(clean)
      }
      if (windows.length > 0) entry.windows = windows
    }
    const extra = sanitizeExtraUsage(raw.extraUsage)
    if (extra !== null) entry.extraUsage = extra
    const credits = sanitizeCredits(raw.credits)
    if (credits !== null && (credits.hasCredits === true || credits.unlimited === true || credits.balance !== null)) {
      entry.credits = credits
    }
    const fetchedAt = finiteNum(raw.fetchedAt)
    if (fetchedAt !== null) entry.fetchedAt = fetchedAt
    out[id] = entry
  }
  return out
}

function appendLine(file, record, failLabel) {
  try {
    mkdirSync(path.dirname(file), { recursive: true })
    appendFileSync(file, JSON.stringify(record) + '\n', 'utf8')
    return true
  } catch (error) {
    process.stderr.write(failLabel + '\n')
    return false
  }
}

/** 追加一条额度快照。写失败不抛出。 */
export function appendQuotaSnapshot({ fetchedAt, routes }) {
  if (quotaJournalEnabled() !== true) return false
  const file = quotaJournalPath()
  if (file === null) {
    warnRootMissing('quota')
    return false
  }
  const at = finiteNum(fetchedAt)
  if (at === null) return false
  return appendLine(file, {
    schema: 1,
    kind: 'provider-quota',
    device: deviceName(),
    fetchedAt: at,
    routes: sanitizeRoutes(routes),
  }, 'quota journal was not appended')
}

function journalFiles() {
  const override = process.env.PROVIDER_QUOTA_JOURNAL
  if (typeof override === 'string' && override.length > 0 && override !== '0') {
    return existsSync(override) ? [override] : []
  }
  const root = personalDataRoot()
  if (root === null) return []
  const dir = path.join(root, 'provider-quota')
  if (existsSync(dir) !== true) return []
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    return []
  }
  const files = []
  for (const entry of entries) {
    if (entry.isDirectory() !== true) continue
    const file = path.join(dir, entry.name, 'events.jsonl')
    if (existsSync(file)) files.push(file)
  }
  return files
}

function readJournalFile(file) {
  let fh
  try {
    const size = statSync(file).size
    if (size <= 0) return null
    const length = Math.min(size, TAIL_BYTES)
    fh = openSync(file, 'r')
    const buf = Buffer.alloc(length)
    readSync(fh, buf, 0, length, size - length)
    const lines = buf.toString('utf8').split('\n')
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i].trim()
      if (line.length === 0 || line.startsWith('{') !== true) continue
      let parsed
      try {
        parsed = JSON.parse(line)
      } catch (error) {
        continue
      }
      if (parsed === null || typeof parsed !== 'object' || parsed.kind !== 'provider-quota') continue
      const fetchedAt = finiteNum(parsed.fetchedAt)
      if (fetchedAt === null) continue
      return {
        ok: true,
        updatedAt: fetchedAt,
        device: safeLabel(parsed.device, 64),
        routes: sanitizeRoutes(parsed.routes),
      }
    }
    return null
  } catch (error) {
    return null
  } finally {
    if (fh !== undefined) closeSync(fh)
  }
}

/** 读出文件尾部窗口内的全部额度记录，按写入顺序（旧→新）。 */
function readJournalRecords(file) {
  let fh
  const records = []
  try {
    const size = statSync(file).size
    if (size <= 0) return records
    const length = Math.min(size, TAIL_BYTES)
    fh = openSync(file, 'r')
    const buf = Buffer.alloc(length)
    readSync(fh, buf, 0, length, size - length)
    const lines = buf.toString('utf8').split('\n')
    for (const rawLine of lines) {
      const line = rawLine.trim()
      if (line.length === 0 || line.startsWith('{') !== true) continue
      let parsed
      try {
        parsed = JSON.parse(line)
      } catch (error) {
        continue
      }
      if (parsed === null || typeof parsed !== 'object' || parsed.kind !== 'provider-quota') continue
      const fetchedAt = finiteNum(parsed.fetchedAt)
      if (fetchedAt === null) continue
      records.push({
        fetchedAt,
        device: safeLabel(parsed.device, 64),
        routes: sanitizeRoutes(parsed.routes),
      })
    }
    return records
  } catch (error) {
    return records
  } finally {
    if (fh !== undefined) closeSync(fh)
  }
}

const GATEWAY_NUMBERS = [
  'dayPercent', 'weekPercent', 'monthPercent',
  'dayRemaining', 'weekRemaining', 'monthRemaining',
  'todayTokens', 'todayJudged', 'todayCost', 'todayRequests',
  'dayResetAt', 'weekResetAt', 'monthResetAt',
]

function sanitizeGatewayUsage(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const usage = {}
  for (const key of GATEWAY_NUMBERS) {
    const n = finiteNum(raw[key])
    if (n !== null) usage[key] = n
  }
  if (raw.exceeded === true || raw.exceeded === false) usage.exceeded = raw.exceeded
  const hasPeriod = usage.dayPercent !== undefined || usage.weekPercent !== undefined || usage.monthPercent !== undefined
  if (hasPeriod !== true) return null
  return usage
}

function gatewayFiles() {
  const override = process.env.GATEWAY_JOURNAL
  if (typeof override === 'string' && override.length > 0 && override !== '0') {
    return existsSync(override) ? [override] : []
  }
  const root = personalDataRoot()
  if (root === null) return []
  const dir = path.join(root, 'aigateway')
  if (existsSync(dir) !== true) return []
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    return []
  }
  const files = []
  for (const entry of entries) {
    if (entry.isDirectory() !== true) continue
    const file = path.join(dir, entry.name, 'events.jsonl')
    if (existsSync(file)) files.push(file)
  }
  return files
}

function readLastGateway(file) {
  let fh
  try {
    const size = statSync(file).size
    if (size <= 0) return null
    const length = Math.min(size, TAIL_BYTES)
    fh = openSync(file, 'r')
    const buf = Buffer.alloc(length)
    readSync(fh, buf, 0, length, size - length)
    const lines = buf.toString('utf8').split('\n')
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i].trim()
      if (line.length === 0 || line.startsWith('{') !== true) continue
      let parsed
      try {
        parsed = JSON.parse(line)
      } catch (error) {
        continue
      }
      if (parsed === null || typeof parsed !== 'object' || parsed.kind !== 'aigateway') continue
      const fetchedAt = finiteNum(parsed.fetchedAt)
      const usage = sanitizeGatewayUsage(parsed.usage)
      if (fetchedAt === null || usage === null) continue
      const device = safeLabel(parsed.device, 64) || deviceName()
      return { fetchedAt, device, usage }
    }
    return null
  } catch (error) {
    return null
  } finally {
    if (fh !== undefined) closeSync(fh)
  }
}

/** 追加一条智序网关用量。只保留百分比、余量和费用，不写密钥。写失败不抛出。 */
export function appendGatewaySnapshot(input) {
  if (gatewayJournalEnabled() !== true) return false
  const file = gatewayJournalPath()
  if (file === null) {
    warnRootMissing('gateway')
    return false
  }
  const src = input !== null && typeof input === 'object' && Array.isArray(input) !== true ? input : {}
  const usage = sanitizeGatewayUsage(src.usage !== undefined ? src.usage : src)
  if (usage === null) return false
  const fetchedAt = finiteNum(src.fetchedAt) ?? Date.now()
  return appendLine(file, {
    schema: 1,
    kind: 'aigateway',
    device: deviceName(),
    fetchedAt,
    usage,
  }, 'gateway journal was not appended')
}

/**
 * 个人库全部设备里最新的一条智序用量。没有记录时 updatedAt 为 null。
 */
export function readLatestGateway() {
  if (gatewayJournalEnabled() !== true) return { ok: true, updatedAt: null, device: null, usage: null }
  let best = null
  for (const file of gatewayFiles()) {
    const row = readLastGateway(file)
    if (row === null) continue
    if (best === null || row.fetchedAt > best.fetchedAt) best = row
  }
  if (best === null) return { ok: true, updatedAt: null, device: null, usage: null }
  return { ok: true, updatedAt: best.fetchedAt, device: best.device, usage: best.usage }
}

const SERVICE_SOURCES = new Set(['kimi-web', 'tokeness', 'subrouter', 'grokbuild', 'kimi-coding'])
const SERVICE_NUMBERS = {
  'kimi-web': ['percent', 'resetAt', 'monthTotal', 'monthUsed', 'remaining'],
  tokeness: ['requests'],
  subrouter: ['requests'],
  grokbuild: ['percent', 'autoPercent', 'apiPercent', 'onDemandPercent', 'resetAt'],
  'kimi-coding': [],
}
const SERVICE_LABELS = {
  'kimi-web': ['plan', 'walletStatus', 'source', 'status'],
  tokeness: ['wallet', 'month', 'today', 'totalUsed', 'status', 'source'],
  subrouter: ['balance', 'wallet', 'month', 'today', 'totalUsed', 'status', 'source'],
  grokbuild: ['plan', 'source', 'reason', 'status'],
  'kimi-coding': ['source'],
}

function sanitizeServiceEntry(source, raw) {
  if (SERVICE_SOURCES.has(source) !== true) return null
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const entry = {}
  if (raw.ok === true || raw.ok === false) entry.ok = raw.ok
  for (const key of SERVICE_NUMBERS[source]) {
    const n = finiteNum(raw[key])
    if (n !== null) entry[key] = n
  }
  for (const key of SERVICE_LABELS[source]) {
    const text = safeLabel(raw[key], 40)
    if (text !== null) entry[key] = text
  }
  if (source === 'kimi-coding' && Array.isArray(raw.windows)) {
    const windows = []
    for (const window of raw.windows) {
      if (window === null || typeof window !== 'object') continue
      const clean = sanitizeWindow(window)
      if (clean === null || windows.length >= 4) continue
      const label = safeLabel(window.label, 8)
      if (label !== null) clean.label = label
      windows.push(clean)
    }
    if (windows.length > 0) entry.windows = windows
  }
  const useful = entry.ok === true || entry.windows !== undefined || entry.percent !== undefined
    || entry.wallet !== undefined || entry.balance !== undefined || entry.month !== undefined || entry.today !== undefined
  if (useful !== true) return null
  return entry
}

function serviceFiles() {
  const override = process.env.SERVICE_JOURNAL
  if (typeof override === 'string' && override.length > 0 && override !== '0') {
    return existsSync(override) ? [override] : []
  }
  const root = personalDataRoot()
  if (root === null) return []
  const dir = path.join(root, 'service-usage')
  if (existsSync(dir) !== true) return []
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    return []
  }
  const files = []
  for (const entry of entries) {
    if (entry.isDirectory() !== true) continue
    const file = path.join(dir, entry.name, 'events.jsonl')
    if (existsSync(file)) files.push(file)
  }
  return files
}

function readServiceFile(file) {
  let fh
  const found = {}
  try {
    const size = statSync(file).size
    if (size <= 0) return found
    const length = Math.min(size, TAIL_BYTES)
    fh = openSync(file, 'r')
    const buf = Buffer.alloc(length)
    readSync(fh, buf, 0, length, size - length)
    const lines = buf.toString('utf8').split('\n')
    for (const rawLine of lines) {
      const line = rawLine.trim()
      if (line.length === 0 || line.startsWith('{') !== true) continue
      let parsed
      try {
        parsed = JSON.parse(line)
      } catch (error) {
        continue
      }
      if (parsed === null || typeof parsed !== 'object' || parsed.kind !== 'service-usage') continue
      const source = safeLabel(parsed.source, 40)
      const fetchedAt = finiteNum(parsed.fetchedAt)
      const entry = source === null ? null : sanitizeServiceEntry(source, parsed.entry)
      if (source === null || fetchedAt === null || entry === null) continue
      const device = safeLabel(parsed.device, 64) || deviceName()
      const prev = found[source]
      if (prev === undefined || fetchedAt >= prev.fetchedAt) found[source] = { fetchedAt, device, entry }
    }
    return found
  } catch (error) {
    return found
  } finally {
    if (fh !== undefined) closeSync(fh)
  }
}

/** 追加一条 API / 官网用量。同一设备、同一来源、同一时间不重复写。写失败不抛出。 */
export function appendServiceRecord(input) {
  if (serviceJournalEnabled() !== true) return false
  const file = serviceJournalPath()
  if (file === null) {
    warnRootMissing('service')
    return false
  }
  const src = input !== null && typeof input === 'object' && Array.isArray(input) !== true ? input : {}
  const source = safeLabel(src.source, 40)
  const entry = source === null ? null : sanitizeServiceEntry(source, src.entry !== undefined ? src.entry : src)
  if (source === null || entry === null) return false
  const fetchedAt = finiteNum(src.fetchedAt) ?? Date.now()
  const prev = readServiceFile(file)[source]
  if (prev !== undefined && (prev.fetchedAt === fetchedAt || JSON.stringify(prev.entry) === JSON.stringify(entry))) return true
  return appendLine(file, {
    schema: 1,
    kind: 'service-usage',
    device: deviceName(),
    source,
    fetchedAt,
    entry,
  }, 'service journal was not appended')
}

/** 个人库全部设备里，每个来源最新的一条。 */
export function readLatestServices() {
  const sources = {}
  if (serviceJournalEnabled() !== true) return { ok: true, sources }
  for (const file of serviceFiles()) {
    const rows = readServiceFile(file)
    for (const [source, row] of Object.entries(rows)) {
      const prev = sources[source]
      if (prev === undefined || row.fetchedAt > prev.fetchedAt) sources[source] = row
    }
  }
  return { ok: true, sources }
}

/**
 * 个人库全部设备里最新的一条额度。没有文件或没有合法行时回 null。
 * 形状与快照表一致：`{ok, updatedAt, routes}`。
 */
export function readLatestJournal() {
  if (quotaJournalEnabled() !== true) return null
  let best = null
  for (const file of journalFiles()) {
    const snap = readJournalFile(file)
    if (snap === null) continue
    if (best === null || snap.updatedAt > best.updatedAt) best = snap
  }
  return best
}

/**
 * 按路由合并各设备的历史：每个路由取最近一次成功，失败只记进 lastAttempts。
 * 这样 A 设备的甲路成功、乙路失败，与 B 设备相反时，两台都能看到两路各自的最近成功。
 * routes 里的条目带上该路由自己的 fetchedAt；routeSources 记录来源设备。
 */
export function readLatestRouteStates() {
  const merged = { routes: {}, routeSources: {}, lastAttempts: {}, updatedAt: null }
  if (quotaJournalEnabled() !== true) return merged
  for (const file of journalFiles()) {
    const dirDevice = safeLabel(path.basename(path.dirname(file)), 64)
    for (const record of readJournalRecords(file)) {
      const device = record.device !== null ? record.device : dirDevice
      for (const [id, entry] of Object.entries(record.routes)) {
        const at = finiteNum(entry.fetchedAt) ?? record.fetchedAt
        if (entry.ok === true) {
          const current = merged.routeSources[id]
          if (current === undefined || at >= current.fetchedAt) {
            entry.fetchedAt = at
            merged.routes[id] = entry
            merged.routeSources[id] = { device, fetchedAt: at }
            if (merged.updatedAt === null || at > merged.updatedAt) merged.updatedAt = at
          }
        } else {
          const attempt = merged.lastAttempts[id]
          if (attempt === undefined || at >= attempt.fetchedAt) {
            merged.lastAttempts[id] = {
              ok: false,
              reason: entry.reason !== undefined ? entry.reason : 'unknown',
              fetchedAt: at,
              device,
            }
          }
        }
      }
    }
  }
  // 失败尝试早于该路由最近一次成功时，不再对外暴露。
  for (const id of Object.keys(merged.lastAttempts)) {
    const success = merged.routes[id]
    if (success !== undefined && (finiteNum(success.fetchedAt) ?? 0) >= merged.lastAttempts[id].fetchedAt) {
      delete merged.lastAttempts[id]
    }
  }
  return merged
}

const BUDGET_NUMBERS = ['amount', 'spent', 'cost', 'cny', 'peak', 'offPeak', 'inputTokens', 'outputTokens', 'totalTokens', 'limit']
const BUDGET_STRINGS = ['period', 'provider', 'model', 'currency', 'source', 'route']

/**
 * DSH 预算插件在记下一笔花费后调用。只追加金额、周期、模型和来源名。
 * 没有可保留字段时不写。写失败不抛出。
 */
export function appendBudgetRecord(record) {
  if (budgetJournalEnabled() !== true) return false
  const file = budgetJournalPath()
  if (file === null) {
    warnRootMissing('budget')
    return false
  }
  const src = record !== null && typeof record === 'object' && Array.isArray(record) !== true ? record : {}
  const body = {}
  for (const key of BUDGET_NUMBERS) {
    const n = finiteNum(src[key])
    if (n !== null) body[key] = n
  }
  for (const key of BUDGET_STRINGS) {
    const text = safeLabel(src[key], 40)
    if (text !== null) body[key] = text
  }
  if (Object.keys(body).length === 0) return false
  const recordedAt = finiteNum(src.recordedAt) ?? Date.now()
  return appendLine(file, {
    schema: 1,
    kind: 'usage-budget',
    device: deviceName(),
    recordedAt,
    ...body,
  }, 'budget journal was not appended')
}
