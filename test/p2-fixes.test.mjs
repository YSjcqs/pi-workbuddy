/** 本轮 4 件 P2 的回归断言：记录并发、诊断脱敏、取消入口、国际区 baseUrl。 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'wbp-p2-'))
const agentDir = join(home, '.pi', 'agent')
mkdirSync(join(agentDir, 'workbuddy', 'multi'), { recursive: true })
process.env['HOME'] = home
process.env['PI_CODING_AGENT_DIR'] = agentDir
for (const key of ['WORKBUDDY_AT_REST_KEY', 'WORKBUDDY_APP_EXECUTABLE', 'WB_CHECKIN_AUTO', 'WB_OPEN_BROWSER',
  'LOCALAPPDATA', 'APPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'WORKBUDDY_PLUGIN_DATA_DIR',
  'USERPROFILE', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432']) delete process.env[key]
// 短路桌面端候选，保证测试绝不读真实登录态
process.env['WORKBUDDY_AUTH_FILE'] = join(home, '.pi', 'agent', 'missing-desktop.info')

const UID1 = '00000000-0000-4000-8000-000000000001'
const UID2 = '00000000-0000-4000-8000-000000000002'
const doc = (uid) => ({
  format: 1, accountId: uid,
  auth: { accessToken: `token-${uid}`, refreshToken: 'r', expiresAt: Date.now() + 86_400_000, domain: 'www.codebuddy.cn' },
  account: { uid, nickname: `nickname-${uid}` },
})
writeFileSync(join(agentDir, 'workbuddy', 'multi', 'a.json'), JSON.stringify(doc(UID1)))
writeFileSync(join(agentDir, 'workbuddy', 'multi', 'b.json'), JSON.stringify(doc(UID2)))

const { listAccounts, readRecords, saveRecord, recordKey, workbuddyDataDir } = await import('../src/protocol/accounts.ts')
const { Diagnostics } = await import('../src/info/status.ts')
const { projectConfig } = await import('../src/provider/catalog.ts')
const { cancelLogin, loginStatus } = await import('../src/info/commands.ts')

const record = (day, outcome) => ({ day, at: Date.now(), outcome, message: 'fixture' })

test('按账号分文件：并发写不同账号不丢记录，同账号并发也不破坏其它账号', async () => {
  const accounts = listAccounts()
  assert.equal(accounts.length, 2)
  await Promise.all(accounts.map((a, i) => Promise.resolve(saveRecord(a.region, a.id, record('2026-12-25', i === 0 ? 'claimed' : 'done')))))
  // 模拟另一个窗口只对第一个账号重复写
  await Promise.all([
    Promise.resolve(saveRecord(accounts[0].region, accounts[0].id, record('2026-12-25', 'done'))),
    Promise.resolve(saveRecord(accounts[1].region, accounts[1].id, record('2026-12-25', 'claimed'))),
  ])
  const records = readRecords()
  assert.equal(Object.keys(records).length, 2)
  assert.ok(records[recordKey('cn', accounts[0].id)] !== undefined)
  assert.ok(records[recordKey('cn', accounts[1].id)] !== undefined)
  const dir = join(workbuddyDataDir(), 'checkin-records')
  assert.equal(readdirSync(dir).filter(n => n.endsWith('.json')).length, 2)
  assert.ok(!readdirSync(dir).some(n => n.includes('.tmp')), '不得留下固定 tmp 文件')
})

test('旧单一记录文件仍可读，新文件优先', () => {
  const legacy = join(workbuddyDataDir(), 'workbuddy-checkin.json')
  const accounts = listAccounts()
  writeFileSync(legacy, JSON.stringify({
    [recordKey('cn', accounts[1].id)]: record('2020-01-01', 'failed'),
    'cn|legacy': record('2020-01-01', 'done'),
  }))
  const records = readRecords()
  assert.equal(records[recordKey('cn', accounts[1].id)].day, '2026-12-25', '新文件覆盖旧文件')
  assert.equal(records['cn|legacy'].outcome, 'done', '旧文件里的其它账号仍可见')
})

test('诊断落盘前脱敏：uid/昵称不进文件，也不出现在 recent()', () => {
  const diag = new Diagnostics()
  diag.clear()
  diag.note({ at: Date.now(), kind: 'error', text: `上游错误 nickname-${UID1} / ${listAccounts()[0].uid} / token-SECRET` })
  const file = join(workbuddyDataDir(), 'proxy-diagnostics.json')
  const raw = readFileSync(file, 'utf8')
  assert.ok(!raw.includes(`nickname-${UID1}`))
  assert.ok(!raw.includes(listAccounts()[0].uid))
  assert.ok(!diag.recent(1)[0].text.includes(`nickname-${UID1}`))
  assert.ok(diag.recent(1)[0].text.includes('上游错误'))
})

test('登录取消入口：没有等待时 cancel 返回 false，状态为空', () => {
  assert.equal(cancelLogin(), false)
  assert.equal(loginStatus(), undefined)
})

test('国际区 baseUrl 跟随凭据签发域；国内固定网关', () => {
  const config = { models: [{ id: 'm1', name: 'M1', maxInputTokens: 1000, maxOutputTokens: 100 }] }
  const ai = projectConfig(config, 'global', 'remote', 'codebuddy.ai')
  const wb = projectConfig(config, 'global', 'remote', 'www.workbuddy.ai')
  const fallback = projectConfig(config, 'global', 'fallback')
  const cn = projectConfig(config, 'cn', 'remote', 'www.codebuddy.cn')
  assert.equal(ai.models[0]['baseUrl'], 'https://www.codebuddy.ai/v2')
  assert.equal(wb.models[0]['baseUrl'], 'https://www.workbuddy.ai/v2')
  assert.equal(fallback.models[0]['baseUrl'], 'https://www.workbuddy.ai/v2')
  assert.equal(cn.models[0]['baseUrl'], 'https://copilot.tencent.com/v2')
})

test('历史诊断文件在加载与展示时都会被净化，且不会被重写回原文', async () => {
  const { Diagnostics } = await import('../src/info/status.ts')
  const file = join(workbuddyDataDir(), 'proxy-diagnostics.json')
  const secret = `nickname-${UID1} / ${UID1} / alice.zhang@example.com / token-ABCDEFGH1234`
  writeFileSync(file, JSON.stringify({ notes: [{ at: Date.now(), kind: 'error', text: secret }] }))
  const diag = new Diagnostics()
  const shown = diag.recent(1)[0].text
  assert.ok(!shown.includes(`nickname-${UID1}`))
  assert.ok(!shown.includes(UID1))
  assert.ok(!shown.includes('alice.zhang@example.com'))
  diag.note({ at: Date.now(), kind: 'request', text: 'payload 2 条消息' })
  const raw = readFileSync(file, 'utf8')
  assert.ok(!raw.includes(`nickname-${UID1}`))
  assert.ok(!raw.includes('alice.zhang@example.com'))
})

test('后台登录真取消：状态立刻复位、footer 清除、取消后不入库', async () => {
  const original = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes('/auth/state')) {
      return new Response(JSON.stringify({
        code: 0, data: { state: 'fixture-state', authUrl: 'https://www.codebuddy.cn/login?state=fixture' },
      }), { status: 200 })
    }
    return new Response(JSON.stringify({ code: 11217, msg: 'login ing...' }), { status: 200 })
  }
  const { dispatch, cancelLogin: cancel, loginStatus: status } = await import('../src/info/commands.ts')
  const out = []
  const statuses = []
  const deps = {
    config: { checkinAuto: false, checkinQuiet: true, checkinScope: 'all', checkinDailyRecheck: false,
      gzip: true, sessionTrim: false, status: true, openBrowser: false, debug: false },
    notify: (m) => out.push(m),
    setStatus: (_k, text) => statuses.push(text),
  }
  const ctx = {
    notify: (m) => out.push(m), select: async () => undefined,
    confirm: async () => false, input: async () => undefined,
  }
  try {
    await dispatch(ctx, 'login cn', deps)
    assert.equal(status(), '登录等待中（cn）')
    assert.equal(cancel(), true)
    assert.equal(status(), undefined)
    await new Promise(resolve => setTimeout(resolve, 80))
    assert.ok(statuses.includes(undefined), 'footer 应被清除')
    assert.ok(out.some(m => m.includes('登录已取消')), '应收到取消通知')
    assert.ok(!out.some(m => m.includes('登录成功')), '取消后不能入库')
  } finally {
    globalThis.fetch = original
  }
})
