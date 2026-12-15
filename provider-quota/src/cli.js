#!/usr/bin/env node
/**
 * provider-quota latest | refresh
 * stdout 只打印额度 JSON。凭据值不出现在 stdout / stderr。
 */
import { createQuotaService } from './core.js'
import { createFileCredentials, createFileSettings } from './credentials.js'
import { insertSnapshot, readFreshSnapshot, readLatestSnapshot } from './store.js'

const command = process.argv[2]

function writeJson(payload) {
  process.stdout.write(JSON.stringify(payload))
}

async function main() {
  if (command === 'latest') {
    writeJson(readLatestSnapshot())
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
  process.stderr.write('usage: provider-quota latest|refresh\n')
  process.exitCode = 2
}

main().catch((error) => {
  const message = error !== null && typeof error === 'object' && typeof error.message === 'string'
    ? error.message
    : 'quota command failed'
  writeJson({ ok: false, error: message })
  process.exitCode = 1
})
