/**
 * 只读适配 DSH 落在磁盘上的凭据和 provider 设置。
 * 不刷新、不写回、不把凭据值写进日志或返回值以外的地方。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

function dshHome() {
  const home = process.env.DSH_HOME
  if (typeof home === 'string' && home.length > 0) return home
  const profile = process.env.USERPROFILE || homedir()
  return path.join(profile, '.dsh')
}

function unquote(value) {
  const text = String(value).trim()
  if (text.length >= 2) {
    const quote = text[0]
    if ((quote === '"' || quote === "'") && text[text.length - 1] === quote) {
      return text.slice(1, -1)
    }
  }
  return text
}

function parseScalar(raw) {
  const text = raw.trim()
  if (text.length === 0 || text === '~' || text === 'null' || text === 'Null' || text === 'NULL') return null
  if (text === 'true' || text === 'True' || text === 'TRUE') return true
  if (text === 'false' || text === 'False' || text === 'FALSE') return false
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    return text.slice(1, -1)
  }
  if (/^-?\d+$/.test(text)) {
    const numeric = Number(text)
    if (Number.isSafeInteger(numeric)) return numeric
  }
  if (/^-?\d+\.\d+$/.test(text)) {
    const numeric = Number(text)
    if (Number.isFinite(numeric)) return numeric
  }
  const comment = text.indexOf(' #')
  return comment >= 0 ? text.slice(0, comment).trim() : text
}

/** 只覆盖凭据文件里出现的映射。序列、锚点、多行块不参与。 */
export function parseSimpleYaml(text) {
  const root = {}
  const stack = [{ indent: -1, value: root }]
  const lines = String(text).split(/\n/)
  for (const rawLine of lines) {
    const line = rawLine.replace(/\t/g, '  ').replace(/\r$/, '')
    if (/^\s*$/.test(line) || /^\s*#/.test(line)) continue
    const indent = line.match(/^ */)[0].length
    const body = line.slice(indent)
    if (body.startsWith('- ')) continue
    const colon = body.indexOf(':')
    if (colon <= 0) continue
    const key = unquote(body.slice(0, colon))
    const rest = body.slice(colon + 1).trim()
    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop()
    const parent = stack[stack.length - 1].value
    if (parent === null || typeof parent !== 'object' || Array.isArray(parent)) continue
    if (rest.length === 0 || rest === '|' || rest === '>') {
      const child = {}
      parent[key] = child
      stack.push({ indent, value: child })
    } else {
      parent[key] = parseScalar(rest)
    }
  }
  return root
}

function readText(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch (error) {
    return ''
  }
}

function loadDotEnv(file) {
  const values = {}
  for (const rawLine of readText(file).split(/\n/)) {
    const line = rawLine.trim()
    if (line.length === 0 || line.startsWith('#')) continue
    const mark = line.indexOf('=')
    if (mark <= 0) continue
    const key = line.slice(0, mark).trim()
    let value = line.slice(mark + 1).trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    if (key.length > 0 && value.length > 0) values[key] = value
  }
  return values
}

function refValue(raw) {
  if (typeof raw === 'string' && raw.length > 0) return raw
  if (raw !== null && typeof raw === 'object' && typeof raw.value === 'string' && raw.value.length > 0) return raw.value
  return null
}

/** Codex CLI 的 ChatGPT 登录目录。`codex-auth` 把 CODEX_HOME 指到这里。 */
export function codexAuthHome() {
  const override = process.env.CODEX_AUTH_HOME
  if (typeof override === 'string' && override.length > 0) return override
  return path.join(process.env.USERPROFILE || homedir(), '.codex-auth')
}

function jwtExpiryMs(token) {
  const parts = String(token).split('.')
  if (parts.length < 2) return null
  try {
    const padded = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const payload = JSON.parse(Buffer.from(padded, 'base64').toString('utf8'))
    const exp = payload.exp
    if (typeof exp !== 'number' || Number.isFinite(exp) !== true) return null
    return exp > 1e12 ? exp : exp * 1000
  } catch (error) {
    return null
  }
}

/**
 * 只读 `%USERPROFILE%\.codex-auth\auth.json` 的 ChatGPT 登录状态。
 * 只取出 access token、account id 和过期时间，不返回 refresh token。
 */
export function readCodexAuthRecord() {
  let parsed
  try {
    parsed = JSON.parse(readText(path.join(codexAuthHome(), 'auth.json')))
  } catch (error) {
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object' || parsed.auth_mode !== 'chatgpt') return undefined
  const tokens = parsed.tokens
  if (tokens === null || typeof tokens !== 'object') return undefined
  const access = typeof tokens.access_token === 'string' ? tokens.access_token : ''
  const accountId = typeof tokens.account_id === 'string' ? tokens.account_id : ''
  if (access.length === 0 || accountId.length === 0) return undefined
  const payload = { access, accountId }
  const expires = jwtExpiryMs(access)
  if (expires !== null) payload.expires = expires
  return { kind: 'grant', payload }
}

function loadCredentialsDocument() {
  const file = path.join(dshHome(), '.credentials.yaml')
  const text = readText(file)
  if (text.length === 0) return {}
  return parseSimpleYaml(text)
}

/**
 * settings 里只保留路由 id、apiKeyEnv、baseURL。
 * 多个 profile 合并；后读到的非空字段覆盖先读到的。
 */
export function loadProviderProfiles() {
  const providers = {}
  const root = path.join(dshHome(), 'profiles')
  let names = []
  try {
    names = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch (error) {
    return providers
  }
  for (const name of names) {
    const text = readText(path.join(root, name, 'cordis.patch.yml'))
    let current = null
    for (const rawLine of text.split(/\n/)) {
      const line = rawLine.replace(/\r$/, '')
      const id = /^ {6}([A-Za-z0-9_-]+):\s*$/.exec(line)
      if (id !== null) {
        current = id[1]
        if (Object.prototype.hasOwnProperty.call(providers, current) !== true) providers[current] = {}
        continue
      }
      if (current === null) continue
      if (/^ {0,6}\S/.test(line)) {
        current = null
        continue
      }
      const field = /^ {8}(apiKeyEnv|baseURL):\s*(.+?)\s*$/.exec(line)
      if (field === null) continue
      const value = unquote(field[2])
      if (value.length > 0) providers[current][field[1]] = value
    }
  }
  return providers
}

export function createFileSettings() {
  const providers = loadProviderProfiles()
  return {
    describe() {
      return [{ ns: 'llm-pi-ai', value: { providers } }]
    },
  }
}

export function createFileCredentials() {
  const document = loadCredentialsDocument()
  const dotenv = {
    ...loadDotEnv(path.join(dshHome(), '.env')),
    ...loadDotEnv(path.join(process.cwd(), '.env')),
  }
  return {
    async resolve(ref) {
      if (typeof ref !== 'string' || ref.length === 0) return undefined
      const refs = document.refs
      const stored = refs !== null && typeof refs === 'object' ? refValue(refs[ref]) : null
      if (stored !== null) return { value: stored, source: 'file' }
      const fromProcess = process.env[ref]
      if (typeof fromProcess === 'string' && fromProcess.length > 0) return { value: fromProcess, source: 'env' }
      const fromFile = dotenv[ref]
      if (typeof fromFile === 'string' && fromFile.length > 0) return { value: fromFile, source: 'dotenv' }
      return undefined
    },
    async readRecord(key) {
      if (key === 'codex-auth') return readCodexAuthRecord()
      const records = document.records
      if (records === null || typeof records !== 'object') return undefined
      const record = records[key]
      if (record === null || typeof record !== 'object' || record.kind !== 'grant') return undefined
      const payload = record.payload
      if (payload === null || typeof payload !== 'object') return undefined
      const copy = { ...payload }
      if (typeof copy.accountId !== 'string' && typeof copy.account_id === 'string') copy.accountId = copy.account_id
      return { kind: 'grant', payload: copy }
    },
  }
}
