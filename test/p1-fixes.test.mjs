/** P1/P2 修复的回归矩阵：错误分级、SSE 边界、白名单、签到业务码、失败重跑、明细投影。 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'wbp-p1-'))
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
  auth: { accessToken: 'token-u1', refreshToken: 'r', expiresAt: Date.now() + 86_400_000, domain: 'www.codebuddy.cn' },
  account: { uid: 'u1', nickname: 'tester' },
}))
writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({}))

const { classifyError } = await import('../src/protocol/failover.ts')
const { normalizeSse, createChatFetch } = await import('../src/provider/transport.ts')
const { isAllowedLoginUrl } = await import('../src/browser.ts')
const { checkinAccount } = await import('../src/protocol/checkin.ts')
const { runMany } = await import('../src/protocol/runner.ts')
const { listAccounts } = await import('../src/protocol/accounts.ts')

const enc = new TextEncoder()
const streamOf = (text) => new ReadableStream({ start(c) { c.enqueue(enc.encode(text)); c.close() } })
const readAll = async (stream) => {
  const reader = stream.getReader(), decoder = new TextDecoder()
  let out = ''
  for (;;) { const { done, value } = await reader.read(); if (done) break; out += decoder.decode(value, { stream: true }) }
  return out
}
const frame = (chunk) => `data: ${JSON.stringify(chunk)}\n\n`
const originalFetch = globalThis.fetch

test('classifyError 五档分级逐条正确', () => {
  assert.equal(classifyError({ status: 429 })?.kind, 'rate-limited')
  assert.equal(classifyError({ code: 37 })?.kind, 'rate-limited')
  assert.equal(classifyError({ code: 14018 })?.kind, 'quota')
  assert.equal(classifyError({ code: 12153 })?.kind, 'revoked')
  assert.equal(classifyError({ message: '登录态失效' })?.kind, 'revoked')
  assert.equal(classifyError({ code: 14003 })?.kind, 'upstream-busy')
  assert.equal(classifyError({ status: 500 })?.kind, 'transient')
  assert.equal(classifyError({ message: 'ECONNRESET' })?.kind, 'transient')
  assert.equal(classifyError({ message: 'something else' }), undefined)
  assert.equal(classifyError({ status: 500 })?.switchAccount, false, '5xx 不换号')
})

test('SSE：并行 tool_calls 各拿不同 index；交错 arguments 分片轮转归属', async () => {
  const a = frame({ choices: [{ delta: { tool_calls: [
    { id: 'c1', type: 'function', function: { name: 'edit', arguments: '{"a":' } },
    { id: 'c2', type: 'function', function: { name: 'read', arguments: '{"b":' } },
  ] } }] })
  const b = frame({ choices: [{ delta: { tool_calls: [
    { function: { arguments: '1}' } },
    { function: { arguments: '2}' } },
  ] } }] })
  const out = await readAll(normalizeSse(streamOf(`${a}${b}data: [DONE]\n\n`)))
  const frames = out.split('\n\n').filter(f => f.startsWith('data: {'))
  const first = JSON.parse(frames[0].slice(5)).choices[0].delta.tool_calls
  assert.equal(first[0].index, 0)
  assert.equal(first[1].index, 1)
  const second = JSON.parse(frames[1].slice(5)).choices[0].delta.tool_calls
  assert.deepEqual(second.map(c => c.index), [0, 1], '交错分片应按顺序轮转归属两个调用')
  assert.deepEqual(JSON.parse(first[0].function.arguments + second[0].function.arguments), { a: 1 })
  assert.deepEqual(JSON.parse(first[1].function.arguments + second[1].function.arguments), { b: 2 })
})

test('SSE：空流明确报错，不静默结束', async () => {
  await assert.rejects(() => readAll(normalizeSse(streamOf(''))), /未返回任何帧/)
})

test('国际区聊天端点不被白名单误拒；userinfo URL 被浏览器白名单拒绝', async () => {
  const fetchImpl = createChatFetch({
    credential: { accessToken: 'x', refreshToken: '', expiresAtMs: 0, domain: '', uid: '' },
    region: 'global', gzip: false,
  })
  globalThis.fetch = async () => new Response(new ReadableStream({
    start(c) { c.enqueue(enc.encode('data: [DONE]\n\n')); c.close() },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  try {
    const response = await fetchImpl('https://www.workbuddy.ai/v2/chat/completions', { method: 'POST', body: '{}' })
    await readAll(response.body)
  } finally {
    globalThis.fetch = originalFetch
  }
  assert.equal(isAllowedLoginUrl('https://evil.example@www.codebuddy.cn/login'), false)
})

test('签到业务码：1001 已签 / 1002 不可参与 / 1003 活动结束 / 0 领到', async () => {
  const credential = { accessToken: 'x', refreshToken: '', expiresAtMs: 0, domain: 'www.codebuddy.cn', uid: 'u1' }
  const cases = [
    [1001, 'done'], [1002, 'ineligible'], [1003, 'inactive'], [0, 'claimed'],
  ]
  for (const [code, outcome] of cases) {
    globalThis.fetch = async (url) => {
      if (String(url).includes('checkin-activity-status')) {
        return new Response(JSON.stringify({ code: 0, data: { active: true, today_checked_in: false, daily_credit: 100 } }), { status: 200 })
      }
      return new Response(JSON.stringify({ code, msg: 'fixture', data: code === 0 ? { credit: 100 } : {} }), { status: 200 })
    }
    const result = await checkinAccount(credential)
    assert.equal(result.outcome, outcome, `code ${code}`)
  }
  globalThis.fetch = originalFetch
})

test('可重试失败（批次取消）不落当天结论，下次仍会重跑', async () => {
  globalThis.fetch = async () => { throw new Error('network down') }
  try {
    const results = await runMany(listAccounts(), { concurrency: 1, retries: 0, signal: AbortSignal.timeout(20) })
    assert.ok(results.length === 1)
    const { readRecords } = await import('../src/protocol/accounts.ts')
    const records = readRecords()
    assert.equal(Object.keys(records).length, 0, '重试型失败不能锁死当天')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('状态信封兼容 Response.Data 两层结构', async () => {
  const { fetchStatus } = await import('../src/protocol/checkin.ts')
  globalThis.fetch = async () => new Response(JSON.stringify({
    code: 0, data: { Response: { Data: { active: true, today_checked_in: true, streak_days: 7, total_credits: 700 } } },
  }), { status: 200 })
  try {
    const status = await fetchStatus({ accessToken: 'x', refreshToken: '', expiresAtMs: 0, domain: 'www.codebuddy.cn', uid: 'u1' })
    assert.equal(status.active, true)
    assert.equal(status.streakDays, 7)
    assert.equal(status.totalCredits, 700)
  } finally {
    globalThis.fetch = originalFetch
  }
})
