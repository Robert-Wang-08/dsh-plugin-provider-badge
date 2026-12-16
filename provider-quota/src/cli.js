#!/usr/bin/env node
/**
 * provider-quota latest | refresh
 * stdout 只打印额度 JSON。凭据值不出现在 stdout / stderr。
 *
 * Node 的 fetch 只在进程启动时认 NODE_USE_ENV_PROXY。已有 HTTP(S)_PROXY
 * 但没开这个开关时，重新拉起一次，让 chatgpt.com 走本机代理。
 */
import { spawnSync } from 'node:child_process'

function proxyConfigured() {
  const names = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']
  return names.some((name) => typeof process.env[name] === 'string' && process.env[name].length > 0)
}

if (process.env.NODE_USE_ENV_PROXY !== '1' && proxyConfigured()) {
  const child = spawnSync(process.execPath, process.argv.slice(1), {
    env: { ...process.env, NODE_USE_ENV_PROXY: '1' },
    stdio: 'inherit',
    windowsHide: true,
  })
  process.exit(child.status === null ? 1 : child.status)
}

import { createQuotaService } from './core.js'
import { createFileCredentials, createFileSettings } from './credentials.js'
import { appendGatewaySnapshot, appendServiceRecord, readLatestGateway, readLatestServices } from './journal.js'
import { insertSnapshot, planRefresh, readLatestSnapshot, recordRefreshResults } from './store.js'

const command = process.argv[2]

function writeJson(payload) {
  process.stdout.write(JSON.stringify(payload))
}

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = []
    process.stdin.on('data', (chunk) => chunks.push(chunk))
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    process.stdin.on('error', reject)
  })
}

async function main() {
  if (command === 'latest') {
    writeJson(readLatestSnapshot())
    return
  }
  if (command === 'gateway-latest') {
    writeJson(readLatestGateway())
    return
  }
  if (command === 'gateway-append') {
    let parsed = null
    try {
      parsed = JSON.parse(await readStdin())
    } catch (error) {
      parsed = null
    }
    writeJson({ ok: appendGatewaySnapshot(parsed) === true })
    return
  }
  if (command === 'service-latest') {
    writeJson(readLatestServices())
    return
  }
  if (command === 'service-append') {
    let parsed = null
    try {
      parsed = JSON.parse(await readStdin())
    } catch (error) {
      parsed = null
    }
    writeJson({ ok: appendServiceRecord(parsed) === true })
    return
  }
  if (command === 'refresh') {
    const force = process.argv.includes('--force')
    const plan = planRefresh(Date.now(), { force })
    if (plan.fetch.length === 0) {
      writeJson(plan.snapshot)
      return
    }
    const service = createQuotaService({
      credentialsOf: () => createFileCredentials(),
      settingsOf: () => createFileSettings(),
    })
    const routes = await service.readAll({ only: plan.fetch })
    recordRefreshResults(plan.fetch, routes)
    insertSnapshot(routes)
    // 刚写入的是本次取到的那几条路由；回合并后的视图，别台的成功值仍然可见。
    writeJson(readLatestSnapshot())
    return
  }
  process.stderr.write('usage: provider-quota latest|refresh|gateway-latest|gateway-append|service-latest|service-append\n')
  process.exitCode = 2
}

main().catch((error) => {
  const message = error !== null && typeof error === 'object' && typeof error.message === 'string'
    ? error.message
    : 'quota command failed'
  writeJson({ ok: false, error: message })
  process.exitCode = 1
})
