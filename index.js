/**
 * dsh-plugin-provider-badge — node 半（宿主侧）。
 *
 * 两个职责：
 *  1. 作为 bundle roster 行被扫描挂载（徽标与级联菜单全部在 client.js）。
 *  2. 提供只读额度端点 `GET /provider-badge/quota`，供浏览器半在打开
 *     provider 级联菜单时取各官方 provider 的窗口用量（5 小时 / 7 天等）。
 *
 * 额度取数：目标端点与鉴权方式全部由 `QUOTA_SOURCES` 表声明（本插件唯一的
 * 出站请求，URL 硬编码，不接受外部输入）：
 *  - `openai-codex`：`https://chatgpt.com/backend-api/wham/usage`。它与 Codex
 *    CLI 的 `account/rateLimits/read` 同源；同一 token 打
 *    `/backend-api/codex/usage` 实测回 403（HTML 错误页），`/wham/usage` 回
 *    200 JSON。凭据只读 `%USERPROFILE%\.codex-auth\auth.json` 的 ChatGPT
 *    登录状态（`codex-auth`，access token 与 account id）。不读 pi-ai 记录，
 *    不写回，不刷新令牌。
 *  - `kimi-coding`：`https://api.kimi.com/coding/v1/usages`。凭据取自该路由
 *    在 settings(`llm-pi-ai`) 里**当前生效的 `apiKeyEnv` 引用**（实测 DSH 的
 *    `LLMKEY_KIMI` 即可回 200），回退到 `KIMI_API_KEY`。
 *    Kimi CLI 自己的 `~/.kimi-code/credentials/kimi-code.json` 不参与：那份
 *    OAuth 令牌实测 401，且刷新它就会与 Kimi CLI 抢同一份 refresh token。
 *  - `opencode-go`：`https://opencode.ai/zen/go/v1/usage`（OpenCode Go /
 *    Go Plus 订阅；当前 OpenCode CLI 同样从模型 API URL 推导该路径）。凭据取该
 *    路由生效的 `apiKeyEnv` 引用（本机 `OPENCODE_API_KEY`），并回退同名引用。
 *    解析同时兼容旧 `{usage:{rolling,weekly,monthly}}` 与当前
 *    `{plan,windows:[{name,usagePercent,resetInSec}]}`；两者都只返回订阅级窗口，
 *    不按模型拆。窗口时长仍按 5 小时 / 每周 / 每月（30 天）映射。
 *    该端点在官方 Console API 文档里**未列出**（文档只让去 console 网页看用量），
 *    属于「实测存在但未公开」，故同样纳入静默降级。
 *
 * 对凭据一律**只读**：不刷新、不写回、不落盘、不写日志。令牌过期时直接放弃
 * 本次查询并回 `token-expired` / `not-configured`。Codex 的登录刷新由
 * `codex-auth` 完成；Kimi 与 OpenCode 的密钥仍来自 DSH 凭据引用。
 *
 * 安全边界：
 *  - 端点只应答本机回环请求，任何响应都不包含令牌、邮箱、账号 id。
 *  - 上游非 200 时只回状态码，不回响应体（错误页/错误体可能带账号信息）。
 *  - 刷新请求会丢掉进程内缓存再打上游，并把结果插入本机快照表。
 *
 * 失败一律降级为 `{ok:false, reason}`：额度失败不影响模型选择流程，浏览器半
 * 只把归一化 reason 显示为固定脱敏短状态，不透传上游错误体。
 * 快照表：`GET /provider-badge/quota?view=latest` 只读最近一行的时间与用量；
 * 默认 GET 与 `?refresh=1` 在 15 分钟内、且至少一条路由成功时，直接回个人库里最新一行；否则向上游取数并插入。
 * 小工具走同一张表。任一设备写入的记录，其他设备都能读到。
 */

import {
  PI_AI_NAMESPACE,
  QUOTA_SOURCES,
  QUOTA_PATH,
  CONFIG_PATH,
  providersSectionOf,
  routeIdsFor,
  matchedRouteIds,
  sourceOfRoute,
  USAGE_HOST_ALLOWLIST,
  originOfUrl,
  isAllowedUsageUrl,
  strOrNull,
  messageOf,
  intOf,
  looseNum,
  clampPercent,
  fixedPointToCents,
  moneyOf,
  extraUsageFromBoosterWallet,
  epochSecondsOf,
  windowSecondsFromKey,
  windowFromRaw,
  entryFromPayload,
  kimiWindowsFromUsages,
  kimiWindowsFromCounts,
  kimiWindowsFromWeeklyUsage,
  kimiEntryFromPayload,
  OPENCODE_WINDOW_SECONDS,
  opencodeEntryFromPayload,
  createQuotaService,
  CACHE_TTL_MS,
  EXPIRY_SKEW_MS,
} from './provider-quota/src/core.js'
import { insertSnapshot, readFreshSnapshot, readLatestSnapshot } from './provider-quota/src/store.js'
import { readCodexAuthRecord } from './provider-quota/src/credentials.js'

export const name = 'provider-badge'

/* ── 可见配置 ───────────────────────────────────────────────────────────
 * 分层（2026-10-23 拍板）：
 *   - **代码常量是默认值唯一真相**：未装 dsh-config-pack、pack 未更新、整块
 *     config 被替换时不改变行为；
 *   - pack 的 patch `- id: provider-badge` + `config:` 只写**覆盖**；
 *   - `GET /provider-badge/config` 回显生效结果，改了什么不用再读 JS。
 * 三条硬约束：
 *   1) 输出里只有引用名（`apiKeyEnv` / `recordKey` / `fallbackRefs`），没有值；
 *   2) usage 端点只允许「同源路径」或「白名单主机的 https 绝对 URL」——额度请求
 *      带真凭据，URL 自由覆盖等于可被配置注入外发；
 *   3) 任何非法覆盖都降级成默认值 + 一条 warning，绝不让插件崩在启动阶段。
 */

/** patch 结构版本：回显里带上，浏览器半可据此判断是否需要重取。 */
const CONFIG_VERSION = 1

/** 常用模型槽位数：固定 6。改这里要同步 client.js 的 QUICK_MAX_SLOTS。 */
const QUICK_SLOT_COUNT = 6

/**
 * 常用模型按钮的出厂绑定（与 client.js 的 DEFAULT_QUICK_MODELS 保持一致）。
 * 这是可在插件配置里覆盖的默认值：patch 里写 quickModels: [{provider, model}, ...]
 * 即整表替换；不写则用本表。
 */
const CONFIG_DEFAULT_QUICK_MODELS = Object.freeze([
  Object.freeze({ provider: 'ais-2dsglm', model: 'deepseek-flash' }),
  Object.freeze({ provider: 'ais-2dsglm', model: 'glm-5.3-flash' }),
  Object.freeze({ provider: 'codex-relay', model: 'gpt-6.1-sol' }),
  Object.freeze({ provider: 'opencodego', model: 'deepseek-v4.1-flash' }),
  Object.freeze({ provider: 'openai-codex', model: 'gpt-6.1-sol' }),
  Object.freeze({ provider: 'kimi-coding', model: 'k3-256k' }),
])

/** 默认值（代码侧真相）。 */
const CONFIG_DEFAULTS = Object.freeze({
  enabled: true,
  cacheTtlMs: 60000,
  timeoutMs: 8000,
  quickModels: CONFIG_DEFAULT_QUICK_MODELS,
})

/** 数值项的合法区间：越界收敛，不报错。 */
const CONFIG_LIMITS = Object.freeze({
  cacheTtlMs: Object.freeze([5000, 600000]),
  timeoutMs: Object.freeze([1000, 30000]),
})


/**
 * patch 下发的 config → 生效配置 + 警告清单。
 * @param rawConfig - `apply(ctx, rawConfig)` 的第二参数（可空）。
 * @returns `{configVersion, enabled, cacheTtlMs, timeoutMs, sources, ui, warnings}`。
 */
function resolveConfig(rawConfig) {
  const raw = rawConfig !== null && typeof rawConfig === 'object' ? rawConfig : {}
  const warnings = []
  const warn = (path, message) => { warnings.push({ path, message }) }
  const resolved = {
    configVersion: CONFIG_VERSION,
    enabled: CONFIG_DEFAULTS.enabled,
    cacheTtlMs: CONFIG_DEFAULTS.cacheTtlMs,
    timeoutMs: CONFIG_DEFAULTS.timeoutMs,
    quickModels: CONFIG_DEFAULTS.quickModels,
    sources: {},
    ui: { labels: {}, colors: {}, aliases: {} },
    warnings,
  }
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled === 'boolean') resolved.enabled = raw.enabled
    else warn('enabled', '必须是布尔值，已忽略')
  }
  for (const key of ['cacheTtlMs', 'timeoutMs']) {
    if (raw[key] === undefined) continue
    const value = intOf(raw[key])
    if (value === null) {
      warn(key, '必须是整数毫秒，已忽略')
      continue
    }
    const range = CONFIG_LIMITS[key]
    resolved[key] = Math.min(range[1], Math.max(range[0], value))
  }

  // 常用模型槽位：整表替换（不是逐项合并），最多 QUICK_SLOT_COUNT 项。
  if (raw.quickModels !== undefined) {
    if (Array.isArray(raw.quickModels) !== true) {
      warn('quickModels', '必须是 {provider, model} 数组，已忽略')
    } else {
      const list = []
      for (const item of raw.quickModels) {
        const provider = item !== null && typeof item === 'object' ? strOrNull(item.provider) : null
        const model = item !== null && typeof item === 'object' ? strOrNull(item.model) : null
        if (provider === null || model === null) {
          warn('quickModels', '每一项都需要非空的 provider 与 model，已跳过该项')
          continue
        }
        if (list.length >= QUICK_SLOT_COUNT) {
          warn('quickModels', '超过 ' + QUICK_SLOT_COUNT + ' 项的部分已忽略')
          break
        }
        list.push({ provider: provider, model: model })
      }
      if (list.length > 0) resolved.quickModels = list
      else warn('quickModels', '没有有效项，沿用默认 ' + QUICK_SLOT_COUNT + ' 项')
    }
  }

  const rawSources = raw.sources !== null && typeof raw.sources === 'object' && Array.isArray(raw.sources) !== true
    ? raw.sources : {}
  for (const sourceId of Object.keys(rawSources)) {
    const override = rawSources[sourceId]
    const path = 'sources.' + sourceId
    if (Object.prototype.hasOwnProperty.call(QUOTA_SOURCES, sourceId) !== true) {
      warn(path, '未知数据源，已忽略')
      continue
    }
    if (override === null || typeof override !== 'object' || Array.isArray(override) === true) {
      warn(path, '必须是对象，已忽略')
      continue
    }
    const next = {}
    if (override.enabled !== undefined) {
      if (typeof override.enabled === 'boolean') next.enabled = override.enabled
      else warn(path + '.enabled', '必须是布尔值，已忽略')
    }
    for (const key of ['baseHosts', 'aliases']) {
      if (override[key] === undefined) continue
      if (Array.isArray(override[key]) !== true) {
        warn(path + '.' + key, '必须是字符串数组，已忽略')
        continue
      }
      const list = override[key]
        .filter((item) => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim())
      if (list.length === 0) {
        warn(path + '.' + key, '空数组等于不覆盖，已忽略')
        continue
      }
      next[key] = list
    }
    if (override.usagePath !== undefined) {
      const value = strOrNull(override.usagePath)
      if (value === null) warn(path + '.usagePath', '必须是非空字符串，已忽略')
      else if (value.startsWith('/')) next.usagePath = value
      else if (isAllowedUsageUrl(value) === true) next.usagePath = value
      else warn(path + '.usagePath', '绝对 URL 必须是 https 且主机属于 ' + USAGE_HOST_ALLOWLIST.join(' / ') + '，已忽略')
    }
    resolved.sources[sourceId] = next
  }

  const rawUi = raw.ui !== null && typeof raw.ui === 'object' && Array.isArray(raw.ui) !== true ? raw.ui : {}
  for (const key of ['labels', 'colors', 'aliases']) {
    const table = rawUi[key]
    if (table === undefined) continue
    if (table === null || typeof table !== 'object' || Array.isArray(table) === true) {
      warn('ui.' + key, '必须是对象，已忽略')
      continue
    }
    for (const routeId of Object.keys(table)) {
      const value = table[routeId]
      const path = 'ui.' + key + '.' + routeId
      const id = strOrNull(routeId)
      const text = strOrNull(value)
      if (id === null || text === null) {
        warn(path, '键与值都必须是非空字符串，已忽略')
        continue
      }
      if (key === 'colors' && /^#[0-9A-Fa-f]{6}$/.test(text) !== true) {
        warn(path, '颜色必须是 #RRGGBB，已忽略')
        continue
      }
      if (key === 'labels' && text.length > 8) {
        warn(path, '缩写不得超过 8 个字符，已忽略')
        continue
      }
      if (key === 'aliases' && text.length > 64) {
        warn(path, '别名目标过长，已忽略')
        continue
      }
      resolved.ui[key][id] = text
    }
  }
  return resolved
}

/**
 * 生效配置 → 每个数据源的最终形态（与 QUOTA_SOURCES 项同结构，供服务与回显共用）。
 * `usagePath` 是路径时拼到默认端点的 origin 上；绝对 URL 已在 resolveConfig 里过白名单。
 * @param resolved - resolveConfig 的返回值。
 * @returns `{ [sourceId]: source }`。
 */
function effectiveSourcesOf(resolved) {
  const sources = {}
  for (const sourceId of Object.keys(QUOTA_SOURCES)) {
    const base = QUOTA_SOURCES[sourceId]
    const override = resolved.sources[sourceId] !== undefined ? resolved.sources[sourceId] : {}
    let url = base.url
    if (override.usagePath !== undefined) {
      if (override.usagePath.startsWith('/')) {
        const origin = originOfUrl(base.url)
        if (origin !== null) url = origin + override.usagePath
      } else {
        url = override.usagePath
      }
    }
    sources[sourceId] = {
      ...base,
      url,
      // 总开关关闭时所有数据源一起停：不读上游、不回条目。
      enabled: resolved.enabled !== false && override.enabled !== false,
      routeMatch: {
        ...base.routeMatch,
        baseHosts: override.baseHosts !== undefined ? override.baseHosts : base.routeMatch.baseHosts,
        aliases: override.aliases !== undefined ? override.aliases : base.routeMatch.aliases,
      },
    }
  }
  return sources
}

/**
 * 回显用的只读视图：生效配置 + 本机命中的真实路由 id + 凭据**引用名**。
 * @param resolved - resolveConfig 的返回值。
 * @param sources - effectiveSourcesOf 的返回值。
 * @param providers - settings 的 providers 段（可空）。
 * @returns 可直接 JSON 化的对象（无凭据值）。
 */
function configViewOf(resolved, sources, providers) {
  const view = {}
  for (const sourceId of Object.keys(sources)) {
    const source = sources[sourceId]
    const routeIds = routeIdsFor(providers, source)
    const refNames = []
    for (let index = routeIds.length - 1; index >= 0; index -= 1) {
      const profile = providers !== null && Object.prototype.hasOwnProperty.call(providers, routeIds[index])
        ? providers[routeIds[index]] : null
      const ref = profile !== null && typeof profile === 'object' ? strOrNull(profile.apiKeyEnv) : null
      if (ref !== null) {
        refNames.push(ref)
        break
      }
    }
    if (source.auth.kind === 'grant') refNames.push(source.auth.recordKey)
    else for (const ref of source.auth.fallbackRefs) refNames.push(ref)
    const uniqueRefs = []
    for (const ref of refNames) if (uniqueRefs.includes(ref) !== true) uniqueRefs.push(ref)
    view[sourceId] = {
      enabled: source.enabled !== false,
      usageUrl: source.url,
      baseHosts: source.routeMatch.baseHosts,
      aliases: source.routeMatch.aliases,
      auth: source.auth.kind,
      refNames: uniqueRefs,
      parser: typeof source.parse === 'function' ? source.parse.name : null,
      routeIds,
    }
  }
  return {
    ok: true,
    configVersion: resolved.configVersion,
    enabled: resolved.enabled,
    cacheTtlMs: resolved.cacheTtlMs,
    timeoutMs: resolved.timeoutMs,
    warnings: resolved.warnings,
    quickModels: resolved.quickModels,
    sources: view,
    ui: resolved.ui,
  }
}

/** 额度端点查询串。冒烟请求没有 url，按刷新处理。 */
function quotaQueryOf(req) {
  const raw = req !== null && typeof req === 'object' && typeof req.url === 'string' ? req.url : ''
  const mark = raw.indexOf('?')
  return new URLSearchParams(mark >= 0 ? raw.slice(mark + 1) : '')
}

/** 只读 JSON 端点助手（与宿主 webServer 的 register 形状对齐）。 */
function sendJson(res, status, payload) {
  let body
  try {
    body = JSON.stringify(payload)
  } catch (error) {
    body = '{"ok":false,"error":"response is not serializable"}'
    status = 500
  }
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}

/**
 * Codex 固定读 `.codex-auth\auth.json`。Kimi / OpenCode 仍走宿主凭据引用。
 * 宿主没有凭据服务时，Codex 仍可读文件。
 */
function credentialsForQuota(host) {
  return {
    resolve(ref) {
      if (host === null || host === undefined || typeof host.resolve !== 'function') return undefined
      return host.resolve(ref)
    },
    async readRecord(key) {
      if (key === 'codex-auth') return readCodexAuthRecord()
      if (host === null || host === undefined || typeof host.readRecord !== 'function') return undefined
      return host.readRecord(key)
    },
  }
}

/** 只应答本机回环：额度端点不对外网暴露。 */
function isLocalRequest(req) {
  const socket = req !== null && req !== undefined ? req.socket : undefined
  const addr = socket !== null && socket !== undefined ? socket.remoteAddress : undefined
  if (typeof addr !== 'string' || addr.length === 0) return true
  return addr === '::1' || addr === '::ffff:127.0.0.1' || addr.indexOf('127.') === 0
}

export function apply(ctx, rawConfig) {
  const resolved = resolveConfig(rawConfig)
  const sources = effectiveSourcesOf(resolved)
  const service = createQuotaService({
    credentialsOf: () => credentialsForQuota(ctx.get('credentials')),
    settingsOf: () => ctx.get('settings'),
    sources,
    cacheTtlMs: resolved.cacheTtlMs,
    timeoutMs: resolved.timeoutMs,
  })
  for (const warning of resolved.warnings) {
    ctx.logger?.warn?.('[dsh-plugin-provider-badge] config ' + warning.path + ': ' + warning.message)
  }

  // Codex 不走这条事件：它每次取数重读 `.codex-auth\auth.json`。
  // 其余 grant 记录被替换后立刻丢弃缓存。引用型数据源在缓存窗口内自然过期。
  if (typeof ctx.on === 'function') {
    ctx.on('credentials/record-updated', (key) => {
      for (const [route, source] of Object.entries(sources)) {
        if (source.auth.kind === 'grant' && source.auth.recordKey === key) service.invalidate(route)
      }
    })
  }

  ctx.inject(['webServer'], (webCtx) => {
    ctx.effect(
      () => webCtx.webServer.register({
        kind: 'exact',
        path: QUOTA_PATH,
        handler: async (req, res) => {
          if (isLocalRequest(req) !== true) return sendJson(res, 403, { ok: false, error: 'local requests only' })
          if (req !== null && typeof req === 'object' && req.method !== 'GET') {
            return sendJson(res, 405, { ok: false, error: 'GET only' })
          }
          try {
            // 总开关关闭：不读上游、不回条目，浏览器半据此不渲染任何额度。
            if (resolved.enabled !== true) {
              return sendJson(res, 200, { ok: true, updatedAt: Date.now(), routes: {}, disabled: true })
            }
            if (quotaQueryOf(req).get('view') === 'latest') {
              return sendJson(res, 200, readLatestSnapshot())
            }
            const fresh = readFreshSnapshot()
            if (fresh !== null) return sendJson(res, 200, fresh)
            service.invalidate()
            return sendJson(res, 200, insertSnapshot(await service.readAll()))
          } catch (error) {
            return sendJson(res, 200, { ok: true, updatedAt: Date.now(), routes: {}, error: messageOf(error) })
          }
        },
      }),
      'provider-badge: ' + QUOTA_PATH,
    )

    // 可见配置：只读回显生效结果（无凭据值），改了配置不用再读 JS。
    ctx.effect(
      () => webCtx.webServer.register({
        kind: 'exact',
        path: CONFIG_PATH,
        handler: async (req, res) => {
          if (isLocalRequest(req) !== true) return sendJson(res, 403, { ok: false, error: 'local requests only' })
          if (req !== null && typeof req === 'object' && req.method !== 'GET') {
            return sendJson(res, 405, { ok: false, error: 'GET only' })
          }
          try {
            return sendJson(res, 200, configViewOf(resolved, sources, providersSectionOf(ctx.get('settings'))))
          } catch (error) {
            return sendJson(res, 200, { ok: false, error: messageOf(error) })
          }
        },
      }),
      'provider-badge: ' + CONFIG_PATH,
    )
  })

  if (resolved.enabled !== true) {
    ctx.logger?.warn?.('[dsh-plugin-provider-badge] config enabled=false: 额度端点仍挂载但一律返回 disabled')
  }
  ctx.logger?.info?.('[dsh-plugin-provider-badge] host half mounted (client badge + ' + QUOTA_PATH + ' + ' + CONFIG_PATH + ')')
}
/** probe 专用面：纯函数与额度服务工厂（不构成任何运行时承诺）。 */
export const __test = {
  PI_AI_NAMESPACE,
  QUOTA_SOURCES,
  QUOTA_PATH,
  providersSectionOf,
  CONFIG_PATH,
  CONFIG_VERSION,
  CONFIG_DEFAULTS,
  CONFIG_DEFAULT_QUICK_MODELS,
  QUICK_SLOT_COUNT,
  CONFIG_LIMITS,
  USAGE_HOST_ALLOWLIST,
  originOfUrl,
  isAllowedUsageUrl,
  resolveConfig,
  effectiveSourcesOf,
  configViewOf,
  routeIdsFor,
  matchedRouteIds,
  sourceOfRoute,
  CACHE_TTL_MS,
  EXPIRY_SKEW_MS,
  clampPercent,
  looseNum,
  intOf,
  fixedPointToCents,
  moneyOf,
  extraUsageFromBoosterWallet,
  epochSecondsOf,
  windowSecondsFromKey,
  windowFromRaw,
  entryFromPayload,
  kimiWindowsFromUsages,
  kimiWindowsFromCounts,
  kimiWindowsFromWeeklyUsage,
  kimiEntryFromPayload,
  OPENCODE_WINDOW_SECONDS,
  opencodeEntryFromPayload,
  createQuotaService,
  isLocalRequest,
}
