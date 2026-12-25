/** 契约打磨回归：pi 的 persist/stored 形状、publish 调用、typecheck 脚本。 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'wbp-contract-'))
const agentDir = join(home, '.pi', 'agent')
mkdirSync(join(agentDir, 'workbuddy', 'multi'), { recursive: true })
process.env['HOME'] = home
process.env['PI_CODING_AGENT_DIR'] = agentDir
for (const key of ['WORKBUDDY_AT_REST_KEY', 'WORKBUDDY_APP_EXECUTABLE', 'LOCALAPPDATA', 'APPDATA',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'WORKBUDDY_PLUGIN_DATA_DIR', 'USERPROFILE']) delete process.env[key]
process.env['WORKBUDDY_AUTH_FILE'] = join(home, '.pi', 'agent', 'missing-desktop.info')
writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({
  workbuddy: { type: 'oauth', access: 'FAKE_TOKEN_FOR_TEST', refresh: 'r', expires: Date.now() + 86_400_000, domain: 'www.codebuddy.cn', uid: 'u1' },
}))

const { snapshotFromStored } = await import('../src/provider/catalog.ts')
const { createWorkbuddyProvider } = await import('../src/provider/provider.ts')

const piModels = [
  { id: 'm1', name: 'M1 · x0.79', provider: 'workbuddy', api: 'openai-completions',
    baseUrl: 'https://copilot.tencent.com/v2', contextWindow: 200000, maxTokens: 32000 },
  { id: 'm2', name: 'M2', provider: 'workbuddy', api: 'openai-completions',
    baseUrl: 'https://copilot.tencent.com/v2', contextWindow: 100000, maxTokens: 8000 },
]

test('snapshotFromStored 按 pi 的 {models, checkedAt} 形状恢复，不是按 /v3/config 文档', () => {
  const snap = snapshotFromStored({ models: piModels, checkedAt: 123456 }, 'cn')
  assert.equal(snap.source, 'cache')
  assert.equal(snap.fetchedAt, 123456)
  assert.equal(snap.models.length, 2)
  assert.equal(snap.details.get('m1')?.multiplier, 0.79)
  assert.equal(snap.details.get('m1')?.contextWindow, 200000)
  assert.equal(snap.details.get('m2')?.multiplier, undefined)
  assert.equal(snapshotFromStored({ models: [] }, 'cn').models.length, 0)
})

test('refreshModels 用 publish 安装目录并持久化正确形状', async () => {
  const original = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({
    code: 0, data: { models: [{ id: 'm1', name: 'M1', maxInputTokens: 200000, maxOutputTokens: 32000, credits: 'x0.79 credits' }] },
  }), { status: 200 })
  try {
    const calls = []
    const bundle = createWorkbuddyProvider('cn', { stream: () => ({}), streamSimple: () => ({}) })
    await bundle.provider.refreshModels({
      credential: { type: 'oauth', access: 'FAKE_TOKEN_FOR_TEST', refresh: 'r', expires: Date.now() + 86_400_000, domain: 'www.codebuddy.cn', uid: 'u1' },
      allowNetwork: true,
      publish: async (value) => { calls.push(value); value.update?.(); return true },
    })
    assert.equal(calls.length, 1)
    assert.ok(Array.isArray(calls[0].persist?.models), '必须 publish({persist})')
    assert.equal(typeof calls[0].persist.checkedAt, 'number')
    assert.equal(calls[0].persist.models[0].id, 'm1')
    assert.equal(bundle.catalog().models.length, 1)
    assert.equal(bundle.detail('m1')?.multiplier, 0.79)
  } finally {
    globalThis.fetch = original
  }
})

test('离线时从 stored 恢复缓存目录（不再把 stored 交给 projectConfig）', async () => {
  const bundle = createWorkbuddyProvider('cn', { stream: () => ({}), streamSimple: () => ({}) })
  let installed = false
  await bundle.provider.refreshModels({
    allowNetwork: false, stored: { models: piModels, checkedAt: 999 },
    publish: async (value) => { value.update?.(); installed = true; return true },
  })
  assert.equal(installed, true)
  assert.equal(bundle.catalog().source, 'cache')
  assert.equal(bundle.catalog().models.length, 2, '旧实现按 config 文档解析会得到 0 个模型')
  assert.equal(bundle.detail('m1')?.multiplier, 0.79)
})

test('typecheck 脚本与 tsconfig 就位', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.match(pkg.scripts.typecheck, /tsc -p tsconfig.check.json/)
  const tsconfig = JSON.parse(readFileSync(new URL('../tsconfig.check.json', import.meta.url), 'utf8'))
  assert.equal(tsconfig.compilerOptions.noEmit, true)
  assert.ok(tsconfig.include.some(p => p.includes('types')))
})
