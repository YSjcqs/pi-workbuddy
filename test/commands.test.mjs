/** 信息面回归：/workbuddy 命令输出完整、不泄漏凭据。 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'wbp-cmd-'))
const agentDir = join(home, '.pi', 'agent')
mkdirSync(join(agentDir, 'workbuddy', 'multi'), { recursive: true })
process.env['HOME'] = home
process.env['PI_CODING_AGENT_DIR'] = agentDir
for (const key of ['WORKBUDDY_AT_REST_KEY', 'WORKBUDDY_APP_EXECUTABLE', 'WB_CHECKIN_AUTO', 'WB_OPEN_BROWSER',
  'LOCALAPPDATA', 'APPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'WORKBUDDY_PLUGIN_DATA_DIR',
  'USERPROFILE', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432']) delete process.env[key]
// 短路桌面端候选，保证测试绝不读真实登录态
process.env['WORKBUDDY_AUTH_FILE'] = join(home, '.pi', 'agent', 'missing-desktop.info')
writeFileSync(join(agentDir, 'workbuddy', 'multi', 'a.json'), JSON.stringify({
  format: 1, accountId: 'u1',
  auth: { accessToken: 'FAKE_TOKEN_FOR_TEST', refreshToken: 'r', expiresAt: Date.now() + 86_400_000, domain: 'www.codebuddy.cn' },
  account: { uid: 'u1', nickname: 'tester' },
}))
writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({}))

globalThis.fetch = async (url) => {
  if (String(url).includes('checkin-activity-status')) {
    return new Response(JSON.stringify({ code: 0, data: {
      active: true, today_checked_in: true, streak_days: 3, total_credits: 300,
      activity_name: 'Daily', week_checkin_days: 2, daily_credit: 100,
    } }), { status: 200 })
  }
  return new Response(JSON.stringify({ code: 0, data: { Response: { Data: {
    Accounts: [{ CapacityRemainPrecise: '12.5', PackageEndTime: '2027-01-01' }],
  } } } }), { status: 200 })
}

const { dispatch, completions } = await import('../src/info/commands.ts')

const emptyCatalog = () => ({
  models: [], details: new Map(), source: 'fallback', fetchedAt: Date.now(), configKeys: ['models', 'modelPromotions'], promos: [],
})
const bundles = {
  cn: { catalog: emptyCatalog, detail: () => undefined, refresh: async () => 'ok', provider: {} },
  global: { catalog: emptyCatalog, detail: () => undefined, refresh: async () => 'ok', provider: {} },
}
const config = { checkinAuto: true, checkinQuiet: false, checkinScope: 'all', checkinDailyRecheck: true, gzip: true, sessionTrim: false, status: true, debug: false }
const deps = {
  config,
  diagnostics: { recent: () => [{ at: Date.now(), kind: 'request', text: 'payload 2 条消息' }], note: () => {}, clear: () => {} },
  scheduler: { summary: () => '签到 1/1', state: { lastSummary: '今日已签', pending: 0 }, stop() {}, start() {}, whenIdle: async () => {} },
  statusHub: { text: () => 'WB · 1号', refresh: async () => {}, balances: () => new Map(), coolingCount: () => 0 },
  bundles,
  autoFailover: { value: true },
  activeModel: () => ({ provider: 'workbuddy', id: 'glm-5.3' }),
}

async function run(args) {
  const out = []
  await dispatch({
    notify: (message, type) => out.push([message, type]),
    select: async () => undefined,
    confirm: async () => false,
    input: async () => undefined,
  }, args, deps)
  return out.map(([message]) => message).join('\n')
}

test('status：账号/积分/签到/目录字段/促销/自动签到/footer 全在，且不含 token', async () => {
  const text = await run('status')
  for (const key of ['积分合计', '今日', '模型目录', '/v3/config 顶层字段', '自动签到', 'footer']) {
    assert.ok(text.includes(key), `status 缺少 ${key}`)
  }
  assert.ok(!text.includes('FAKE_TOKEN_FOR_TEST'))
})

test('doctor / log / auto / failover 输出可读且不含凭据', async () => {
  for (const sub of ['doctor', 'log', 'auto', 'failover', 'key']) {
    const text = await run(sub)
    assert.ok(text.length > 10, `${sub} 输出过短`)
    assert.ok(!text.includes('FAKE_TOKEN_FOR_TEST'), `${sub} 泄漏了 token`)
  }
  assert.match(await run('auto'), /启动 pi 即触发/)
})

test('/workbuddy add 菜单里有扫码登录入口并真的进入 OAuth 流程', async () => {
  let options = []
  const out = []
  await dispatch({
    notify: (message) => out.push(message),
    select: async (_title, opts) => { options = opts; return opts[0] },
    confirm: async () => false,
    input: async () => undefined,
  }, 'add', deps)
  assert.ok(options.some(o => o.includes('扫码登录（国内版')), '国内扫码选项缺失')
  assert.ok(options.some(o => o.includes('扫码登录（国际版')), '国际扫码选项缺失')
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.match(out.join('\n'), /登录发起失败|后台开始|扫码登录/, '选中扫码后应进入后台 OAuth 流程')
})

test('status 会提示扫码登录入口', async () => {
  assert.match(await run('status'), /扫码登录：\/workbuddy login/)
})

test('明细补齐：credits/status 展示资源包与签到活动明细', async () => {
  const credits = await run('credits')
  assert.match(credits, /资源包明细/)
  assert.match(credits, /到期 2027-01-01/)
  assert.match(credits, /签到活动/)
  assert.match(credits, /连签 3 天/)
  assert.match(await run('status'), /签到活动/)
})

test('登录真取消：/workbuddy login cancel 有明确入口且命令不阻塞', async () => {
  const text = await run('login cancel')
  assert.match(text, /没有登录等待|已取消登录等待/)
})

test('P0-4：余额全部读不到时显示未知与原因，绝不报 0', async () => {
  const original = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ code: 429, msg: 'rate limited' }), { status: 429 })
  try {
    const text = await run('status')
    assert.match(text, /积分合计：未知/)
    assert.match(text, /余额没读到/)
    assert.ok(!text.includes('积分合计：0.00'), '不能把读不到报成 0 分')
  } finally {
    globalThis.fetch = original
  }
})

test('命令补全只给已知子命令', () => {
  assert.deepEqual(completions('mo').map(i => i.value), ['model'])
  assert.deepEqual(completions('log').map(i => i.value), ['log', 'logout', 'login'])
  assert.equal(completions('zzz'), null)
})
