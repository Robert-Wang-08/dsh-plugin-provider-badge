#!/usr/bin/env node
/**
 * provider-quota latest | refresh
 * stdout 只打印额度 JSON。凭据值不出现在 stdout / stderr。
 */
import { createQuotaService } from './core.js'
import { createFileCredentials, createFileSettings } from './credentials.js'
import { appendGatewaySnapshot, appendServiceRecord, readLatestGateway, readLatestServices } from './journal.js'
import { insertSnapshot, readFreshSnapshot, readLatestSnapshot } from './store.js'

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
    const fresh = readFreshSnapshot()
    if (fresh !== null) {
      writeJson(fresh)
      return
    }
    const service = createQuotaService({
      credentialsOf: () => createFileCredentials(),
      settingsOf: () => createFileSettings(),
    })
    const routes = await service.readAll()
    writeJson(insertSnapshot(routes))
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
