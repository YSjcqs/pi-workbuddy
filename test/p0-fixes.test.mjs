/** P0 四连 + 两处接线的回归断言（独立沙箱进程，不碰真实 ~/.pi）。 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'wbp-p0-'))
const agentDir = join(home, '.pi', 'agent')
mkdirSync(join(agentDir, 'workbuddy', 'multi'), { recursive: true })
process.env['HOME'] = home
process.env['PI_CODING_AGENT_DIR'] = agentDir
for (const key of ['WORKBUDDY_AT_REST_KEY', 'WORKBUDDY_APP_EXECUTABLE', 'WB_CHECKIN_AUTO', 'WB_OPEN_BROWSER',
  'LOCALAPPDATA', 'APPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'WORKBUDDY_PLUGIN_DATA_DIR',
  'USERPROFILE', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432']) delete process.env[key]
// 短路桌面端候选，保证测试绝不读真实登录态
process.env['WORKBUDDY_AUTH_FILE'] = join(home, '.pi', 'agent', 'missing-desktop.info')

const doc = (uid) => ({
  format: 1, accountId: uid,
  auth: { accessToken: `token-${uid}`, refreshToken: `r-${uid}`, expiresAt: Date.now() + 86_400_000, domain: 'www.codebuddy.cn' },
  account: { uid, nickname: `user-${uid}` },
})
writeFileSync(join(agentDir, 'workbuddy', 'multi', 'a.json'), JSON.stringify(doc('u1')))
writeFileSync(join(agentDir, 'workbuddy', 'multi', 'b.json'), JSON.stringify(doc('u2')))
writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({
  workbuddy: { type: 'oauth', access: 'token-u1', refresh: 'r-u1', expires: Date.now() + 86_400_000, domain: 'www.codebuddy.cn', uid: 'u1' },
}))

const { listAccounts } = await import('../src/protocol/accounts.ts')
const { activeUidFor, activateAccount, PROVIDER_IDS, setRegistryRefresher } = await import('../src/protocol/identity.ts')
const { setActiveUidLookup, pickNextAccount } = await import('../src/protocol/failover.ts')
const { normalizeSse, createChatFetch } = await import('../src/provider/transport.ts')
const { createWorkbuddyProvider } = await import('../src/provider/provider.ts')
const { setSessionId } = await import('../src/session.ts')

const enc = new TextEncoder()
const readAll = async (stream) => {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let out = ''
  for (;;) { const { done, value } = await reader.read(); if (done) break; out += decoder.decode(value, { stream: true }) }
  return out
}

test('P0-1：注入 activeUidFor 后 pickNextAccount 不会切回当前号', () => {
  const accounts = listAccounts()
  assert.equal(accounts.length, 2)
  setActiveUidLookup(activeUidFor)
  const current = accounts.find(a => a.uid === 'u1')
  const next = pickNextAccount(accounts, { from: current, sameProvider: true })
  assert.ok(next !== undefined)
  assert.notEqual(next.uid, 'u1', '不能把当前号当备用号')
  assert.equal(next.uid, 'u2')
})

test('接线 A：setRegistryRefresher 注入后切号会刷新快照', async () => {
  const calls = []
  setRegistryRefresher(id => calls.push(id))
  const account = listAccounts().find(a => a.uid === 'u2')
  const result = await activateAccount(account)
  assert.equal(result.ok, true)
  assert.deepEqual(calls, [PROVIDER_IDS.cn])
  setRegistryRefresher(undefined)
})

test('P0-3：正常收尾与坏帧路径都会触发 onFinished，不留活跃 idle timer', async () => {
  let finished = 0
  const ok = normalizeSse(new ReadableStream({
    start(c) { c.enqueue(enc.encode('data: [DONE]\n\n')); c.close() },
  }), undefined, () => { finished++ })
  await readAll(ok)
  assert.equal(finished, 1)

  await assert.rejects(() => readAll(normalizeSse(new ReadableStream({
    start(c) { c.enqueue(enc.encode('data: {bad json}\n\n')); c.close() },
  }), undefined, () => { finished++ })), /坏 SSE JSON/)
  assert.equal(finished, 2, '坏帧路径也必须清理')
})

test('P0-3：正常完成的聊天响应不会留下活跃 Timeout 句柄', async () => {
  const original = globalThis.fetch
  globalThis.fetch = async () => new Response(new ReadableStream({
    start(c) { c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n')); c.close() },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  try {
    const before = process.getActiveResourcesInfo().filter(t => t === 'Timeout').length
    const fetchImpl = createChatFetch({
      credential: { accessToken: 'x', refreshToken: '', expiresAtMs: 0, domain: '', uid: '' },
      region: 'cn', gzip: false, idleTimeoutMs: 200,
    })
    const response = await fetchImpl('https://copilot.tencent.com/v2/chat/completions', { method: 'POST', body: '{}' })
    await readAll(response.body)
    await new Promise(resolve => setTimeout(resolve, 30))
    const after = process.getActiveResourcesInfo().filter(t => t === 'Timeout').length
    assert.equal(after, before, `完成流不应残留 idle timer（before=${before}, after=${after}）`)
  } finally {
    globalThis.fetch = original
  }
})

test('接线 B：会话 id 优先取 options.sessionId，其次 session_start 记下的 id', () => {
  const seen = []
  const api = {
    stream: (_m, _c, o) => { seen.push(o?.sessionId); return {} },
    streamSimple: (_m, _c, o) => { seen.push(o?.sessionId); return {} },
  }
  const bundle = createWorkbuddyProvider('cn', api)
  bundle.provider.streamSimple({}, {}, { apiKey: 'fake', sessionId: 'session-from-options' })
  setSessionId('session-from-start')
  bundle.provider.streamSimple({}, {}, { apiKey: 'fake' })
  assert.deepEqual(seen, ['session-from-options', 'session-from-start'])
  setSessionId(undefined)
})

test('P0-2：完整 Provider 的 /login 用 AuthEvent notify 显示链接，signal 可取消', async () => {
  process.env['WB_OPEN_BROWSER'] = '1' // 走 AuthEvent，notify 是桩，不会真开浏览器
  const original = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes('/auth/state')) {
      return new Response(JSON.stringify({
        code: 0, data: { state: 'fixture-state', authUrl: 'https://www.codebuddy.cn/login?state=fixture' },
      }), { status: 200 })
    }
    return new Response(JSON.stringify({ code: 11217, msg: 'login ing...' }), { status: 200 })
  }
  try {
    const events = []
    const bundle = createWorkbuddyProvider('cn', { stream: () => ({}), streamSimple: () => ({}) })
    await assert.rejects(
      () => bundle.provider.auth.oauth.login({
        signal: AbortSignal.timeout(60),
        notify: (event) => events.push(event),
        prompt: async () => '',
      }),
      /登录已取消/,
    )
    assert.ok(events.some(e => e.type === 'auth_url' && String(e.url).includes('codebuddy.cn')), '必须发出 auth_url')
    assert.ok(events.some(e => e.type === 'progress'), '必须发进度')
  } finally {
    globalThis.fetch = original
    delete process.env['WB_OPEN_BROWSER']
  }
})
