/** 集成回归：启动自动签到的幂等/非阻塞、切号、故障归因边界。全部在临时 HOME 沙箱里跑。 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'wbp-'))
const agentDir = join(home, '.pi', 'agent')
mkdirSync(join(agentDir, 'workbuddy'), { recursive: true })
process.env['HOME'] = home
process.env['PI_CODING_AGENT_DIR'] = agentDir
for (const key of ['WORKBUDDY_AT_REST_KEY', 'WORKBUDDY_APP_EXECUTABLE', 'WB_CHECKIN_AUTO', 'WB_OPEN_BROWSER',
  'LOCALAPPDATA', 'APPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'WORKBUDDY_PLUGIN_DATA_DIR',
  'USERPROFILE', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432']) delete process.env[key]
// 短路桌面端候选，保证测试绝不读真实登录态
process.env['WORKBUDDY_AUTH_FILE'] = join(home, '.pi', 'agent', 'missing-desktop.info')

const credentialDocument = (uid) => ({
  format: 1, accountId: uid,
  auth: { accessToken: `token-${uid}`, refreshToken: `refresh-${uid}`, expiresAt: Date.now() + 86_400_000, domain: 'www.codebuddy.cn' },
  account: { uid, nickname: `user-${uid}` },
})
mkdirSync(join(agentDir, 'workbuddy', 'multi'), { recursive: true })
writeFileSync(join(agentDir, 'workbuddy', 'multi', 'a.json'), JSON.stringify(credentialDocument('u1')))
writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({}))

const { listAccounts } = await import('../src/protocol/accounts.ts')
const { activateAccount, activeUidFor, PROVIDER_IDS } = await import('../src/protocol/identity.ts')
const { AutoSignScheduler } = await import('../src/checkin/auto.ts')
const { createFaultHandler } = await import('../src/failover/actions.ts')
const { Diagnostics } = await import('../src/info/status.ts')

/** 只读接口：活动未开启 + 余额查询；签到逻辑不该发领奖请求。 */
let claimRequests = 0
const originalFetch = globalThis.fetch
globalThis.fetch = async (_url, init) => {
  const path = String(_url)
  if (path.includes('daily-checkin')) { claimRequests++; return new Response('{}', { status: 200 }) }
  if (path.includes('checkin-activity-status')) {
    return new Response(JSON.stringify({ code: 0, data: { active: false, today_checked_in: false } }), { status: 200 })
  }
  if (path.includes('get-user-resource')) {
    return new Response(JSON.stringify({ code: 0, data: { Response: { Data: { Accounts: [] } } } }), { status: 200 })
  }
  void init
  return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
}

test('启动自动签到：session_start 即触发、活动未开启不领奖、结果落盘、非阻塞', async () => {
  const notices = []
  const scheduler = new AutoSignScheduler(
    { checkinAuto: true, checkinQuiet: false, checkinScope: 'all', checkinDailyRecheck: false, gzip: true, sessionTrim: false, status: true, debug: false },
    { notify: (message, type) => notices.push([message, type]) },
  )
  const before = Date.now()
  scheduler.start()
  assert.ok(Date.now() - before < 50, 'start() 不得阻塞会话启动')
  await scheduler.whenIdle()
  assert.equal(claimRequests, 0, '活动未开启时不该发领奖请求')
  assert.equal(scheduler.state.pending, 0)
  assert.match(notices.map(n => n[0]).join('\n'), /自动签到/)
  const { readRecords } = await import('../src/protocol/accounts.ts')
  const records = readRecords()
  assert.equal(Object.keys(records).length, 1)
  assert.equal(Object.values(records)[0].outcome, 'inactive')
  scheduler.stop()
})

test('同日重复启动零领奖请求（三层幂等的本地记录层）', async () => {
  const scheduler = new AutoSignScheduler(
    { checkinAuto: true, checkinQuiet: true, checkinScope: 'all', checkinDailyRecheck: false, gzip: true, sessionTrim: false, status: true, debug: false },
    { notify: () => {} },
  )
  scheduler.start()
  await scheduler.whenIdle()
  assert.equal(claimRequests, 0)
  assert.equal(scheduler.state.pending, 0)
  scheduler.stop()
})

test('切号只写 auth.json 槽位并留备份，不改桌面端文件', async () => {
  const account = listAccounts()[0]
  const result = await activateAccount(account)
  assert.equal(result.ok, true)
  assert.equal(activeUidFor(PROVIDER_IDS.cn), account.uid)
  const auth = JSON.parse(readFileSync(join(agentDir, 'auth.json'), 'utf8'))
  assert.equal(auth.workbuddy.uid, account.uid)
  assert.ok(auth.workbuddy.access.startsWith('token-'))
  assert.ok(readdirSync(agentDir).some(name => name.startsWith('auth.json.bak-')), '写 auth.json 前应留备份')
})

test('扩展本地错误不记账、不换号、不弹网络错误提示', async () => {
  const notes = []
  const handler = createFaultHandler({
    autoFailover: { value: true },
    notify: (message) => notes.push(message),
    diagnostics: { note: () => {} },
  })
  await handler.onFault(PROVIDER_IDS.cn, { message: 'Connection error.: 拒绝把 WorkBuddy 凭据发到非信任端点' })
  assert.equal(notes.length, 0)
})

test('Diagnostics 落盘且不含凭据', () => {
  const diag = new Diagnostics()
  diag.clear()
  diag.note({ at: Date.now(), kind: 'request', text: 'payload 3 条消息' })
  const file = readFileSync(join(agentDir, 'workbuddy', 'proxy-diagnostics.json'), 'utf8')
  assert.match(file, /payload 3 条消息/)
  assert.ok(!file.includes('token-u1'))
  assert.equal(diag.recent(1)[0].kind, 'request')
})

test.after(() => { globalThis.fetch = originalFetch })
