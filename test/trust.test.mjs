/** 测试可信度：沙箱守卫、取消竞争、真跨进程并发写。 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'wbp-trust-'))
const agentDir = join(home, '.pi', 'agent')
mkdirSync(join(agentDir, 'workbuddy', 'multi'), { recursive: true })
process.env['HOME'] = home
process.env['PI_CODING_AGENT_DIR'] = agentDir
for (const key of ['WORKBUDDY_AT_REST_KEY', 'WORKBUDDY_APP_EXECUTABLE', 'WB_OPEN_BROWSER',
  'LOCALAPPDATA', 'APPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'WORKBUDDY_PLUGIN_DATA_DIR',
  'USERPROFILE', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432']) delete process.env[key]
process.env['WORKBUDDY_AUTH_FILE'] = join(home, '.pi', 'agent', 'missing-desktop.info')

const UID = '00000000-0000-4000-8000-000000000009'
writeFileSync(join(agentDir, 'workbuddy', 'multi', 'a.json'), JSON.stringify({
  format: 1, accountId: UID,
  auth: { accessToken: 'FAKE_TOKEN_FOR_TEST', refreshToken: 'r', expiresAt: Date.now() + 86_400_000, domain: 'www.codebuddy.cn' },
  account: { uid: UID, nickname: 'tester' },
}))

const { desktopAuthCandidates } = await import('../src/protocol/desktop.ts')
const { listAccounts, saveRecord, readRecords, workbuddyDataDir } = await import('../src/protocol/accounts.ts')
const { dispatch, cancelLogin } = await import('../src/info/commands.ts')

test('沙箱守卫：桌面端候选全部落在临时 HOME，绝不读真实登录态', () => {
  const candidates = desktopAuthCandidates()
  assert.equal(candidates.length, 1)
  assert.ok(candidates[0].startsWith(home), `候选越界：${candidates[0]}`)
  assert.equal(existsSync(candidates[0]), false)
  assert.equal(listAccounts().length, 1)
})

test('取消竞争：poll 在途时 cancel，返回成功也不入库', async () => {
  const original = globalThis.fetch
  let pollStarted
  const started = new Promise(resolve => { pollStarted = resolve })
  globalThis.fetch = async (url) => {
    const path = String(url)
    if (path.includes('/auth/state')) {
      return new Response(JSON.stringify({
        code: 0, data: { state: 'race-state', authUrl: 'https://www.codebuddy.cn/login?state=race' },
      }), { status: 200 })
    }
    if (path.includes('/auth/token')) {
      pollStarted()
      await new Promise(resolve => setTimeout(resolve, 250))
      return new Response(JSON.stringify({ code: 0, data: { accessToken: 'race-token', refreshToken: 'race-refresh', expiresIn: 3600, domain: 'www.codebuddy.cn' } }), { status: 200 })
    }
    if (path.includes('/login/account')) {
      return new Response(JSON.stringify({ code: 0, data: { uid: 'race-uid', nickname: 'race-user' } }), { status: 200 })
    }
    return new Response(JSON.stringify({ code: 11217 }), { status: 200 })
  }
  const out = []
  const deps = {
    config: { checkinAuto: false, checkinQuiet: true, checkinScope: 'all', checkinDailyRecheck: false,
      gzip: true, sessionTrim: false, status: true, openBrowser: false, debug: false },
    notify: (m) => out.push(m), setStatus: () => {},
  }
  const ctx = { notify: (m) => out.push(m), select: async () => undefined, confirm: async () => false, input: async () => undefined }
  const before = readdirSync(join(agentDir, 'workbuddy', 'multi')).length
  try {
    await dispatch(ctx, 'login cn', deps)
    await Promise.race([started, new Promise((_, reject) => setTimeout(() => reject(new Error('poll 未发起')), 6000))])
    assert.equal(cancelLogin(), true)
    await new Promise(resolve => setTimeout(resolve, 450))
    assert.ok(out.some(m => m.includes('登录已取消')), '应有取消通知')
    assert.ok(!out.some(m => m.includes('登录成功')), '取消后不能提示成功')
    assert.equal(readdirSync(join(agentDir, 'workbuddy', 'multi')).length, before, '账号簿不能新增文件')
  } finally {
    globalThis.fetch = original
  }
})

test('真并发：8 个进程同时写同一账号记录，JSON 完整且无 tmp 孤儿', async () => {
  const account = listAccounts()[0]
  const script = `
    import { saveRecord } from ${JSON.stringify(new URL('../src/protocol/accounts.ts', import.meta.url).href)};
    saveRecord('cn', '${account.id}', { day: '2026-12-25', at: Date.now(), outcome: 'done', message: 'worker' });
  `
  const children = Array.from({ length: 8 }, () => new Promise((resolve) => {
    const child = spawn(process.execPath, ['--experimental-transform-types', '--input-type=module', '-e', script], {
      env: { ...process.env, HOME: home, PI_CODING_AGENT_DIR: agentDir },
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    let stderr = ''
    child.stderr.on('data', chunk => { stderr += chunk.toString() })
    child.on('close', code => resolve({ code, stderr }))
  }))
  const results = await Promise.all(children)
  assert.ok(results.every(r => r.code === 0), `子进程失败：${JSON.stringify(results.filter(r => r.code !== 0))}`)
  const dir = join(workbuddyDataDir(), 'checkin-records')
  const files = readdirSync(dir)
  assert.equal(files.filter(n => n.endsWith('.json')).length, 1)
  assert.ok(files.every(n => !n.includes('.tmp')), '不得残留 tmp 文件')
  const record = JSON.parse(readFileSync(join(dir, files.find(n => n.endsWith('.json'))), 'utf8'))
  assert.equal(record.outcome, 'done')
  assert.equal(readRecords()[`cn|${account.id}`].outcome, 'done')
})
