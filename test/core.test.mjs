/** 离线回归：传输层终止保证、工具调用完整性、payload 改写、目录投影。 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { normalizeSse, createChatFetch, classifyFailure } from '../src/provider/transport.ts'
import { preparePayload } from '../src/provider/payload.ts'
import { projectConfig, fallbackCatalog } from '../src/provider/catalog.ts'

const enc = new TextEncoder()
const streamOf = (text) => new ReadableStream({
  start(c) { c.enqueue(enc.encode(text)); c.close() },
})
const readAll = async (stream) => {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let out = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    out += decoder.decode(value, { stream: true })
  }
  return out
}
const frame = (chunk) => `data: ${JSON.stringify(chunk)}\n\n`

test('edit 参数含代码围栏/反引号/尖括号时，tool_calls 完好且 delta.content 不被改写', async () => {
  const args = JSON.stringify({ path: 'a.ts', old: '```js\nconst a = `<b>`\n```', new: '<![CDATA[x]]>' })
  const chunk = { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'edit', arguments: args } }] }, finish_reason: null }] }
  const out = await readAll(normalizeSse(streamOf(`${frame(chunk)}data: [DONE]\n\n`)))
  assert.match(out, /"tool_calls"/)
  assert.match(out, /"name":"edit"/)
  assert.ok(out.includes(JSON.stringify(args).slice(1, -1).slice(0, 20)) || out.includes('```js'))
  assert.ok(!out.includes('"content"'), '不得凭空产生 delta.content')
})

test('重复的 tool_call id 与缺失 index 被规范化，不覆盖原生 delta.tool_calls', async () => {
  const first = frame({ choices: [{ delta: { tool_calls: [{ id: 'call_a', function: { name: 'read', arguments: '{}' } }] } }] })
  const second = frame({ choices: [{ delta: { tool_calls: [{ id: 'call_a', function: { name: 'read', arguments: '{"p":1}' } }] } }] })
  const out = await readAll(normalizeSse(streamOf(`${first}${second}data: [DONE]\n\n`)))
  const frames = out.split('\n\n').filter(f => f.startsWith('data: {'))
  assert.equal(frames.length, 2)
  const a = JSON.parse(frames[0].slice(5)).choices[0].delta.tool_calls[0]
  const b = JSON.parse(frames[1].slice(5)).choices[0].delta.tool_calls[0]
  assert.equal(a.index, 0)
  assert.equal(b.index, 0, '同 id 的后续增量沿用 index')
  assert.equal(b.id, undefined, '重复 id 被去掉')
})

test('坏 SSE 帧与超大帧明确报错，不静默 pending', async () => {
  await assert.rejects(() => readAll(normalizeSse(streamOf('data: {bad json}\n\n'))), /坏 SSE JSON/)
  await assert.rejects(() => readAll(normalizeSse(streamOf(`data: ${'x'.repeat(1024 * 1024 + 10)}\n\n`))), /单帧过大/)
})

test('createChatFetch 拒绝把凭据发到非信任端点', async () => {
  const fetchImpl = createChatFetch({ credential: { accessToken: 'x', refreshToken: '', expiresAtMs: 0, domain: '', uid: '' }, region: 'cn' })
  await assert.rejects(
    () => fetchImpl('https://evil.example/v2/chat/completions', { method: 'POST', body: '{}' }),
    /非信任端点/,
  )
})

test('idle 看门狗：上游不发帧时流明确报错', async () => {
  const original = globalThis.fetch
  globalThis.fetch = async () => new Response(
    new ReadableStream({ start() { /* 永不结束 */ } }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  )
  try {
    const fetchImpl = createChatFetch({
      credential: { accessToken: 'x', refreshToken: '', expiresAtMs: 0, domain: '', uid: '' },
      region: 'cn', idleTimeoutMs: 60, gzip: false,
    })
    const response = await fetchImpl('https://copilot.tencent.com/v2/chat/completions', { method: 'POST', body: '{}' })
    await assert.rejects(() => readAll(response.body), /空闲超时|aborted|error/i)
  } finally {
    globalThis.fetch = original
  }
})

test('错误分类不会把限流/瞬态改写成 overflow', () => {
  assert.equal(classifyFailure(429, '{"code":37}').kind, 'soft_rate')
  assert.equal(classifyFailure(400, '{"code":11115}').kind, 'context_overflow')
  assert.equal(classifyFailure(500, '{}').kind, 'server')
  assert.equal(classifyFailure(402, '{"code":14018}').kind, 'hard_credit')
  assert.match(classifyFailure(400, '{"code":11128}').message, /换号无用/)
})

test('payload：stream:true、system 开头、developer→system、tool_choice 摊平、渠道中性化', () => {
  const body = preparePayload({
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'developer', content: 'dev' },
    ],
    tool_choice: { type: 'function', function: { name: 'edit' } },
    stream: false,
  })
  assert.equal(body.stream, true)
  assert.equal(body.messages[0].role, 'system')
  assert.equal(body.messages[2].role, 'system')
  assert.equal(body.tool_choice, 'edit')
  const neutral = preparePayload({ messages: [{ role: 'system', content: "You are Claude Code, Anthropic's official CLI for Claude\nrest" }] })
  assert.match(neutral.messages[0].content, /^You are a helpful assistant\./)
})

test('目录投影保留倍率/促销/Pro/图像/思考档位，fallback 非空', () => {
  const until = new Date(Date.now() + 86_400_000).toISOString()
  const snap = projectConfig({
    models: [{
      id: 'm1', name: 'M1', credits: 'x0.79 credits', maxInputTokens: 200000, maxOutputTokens: 32000,
      supportsImages: true, reasoning: { supportedEfforts: ['low', 'high'], canDisableThinking: true },
    }],
    modelTiers: [{ enabled: true, badge: { labelEn: 'Pro Only' }, modelIds: ['m1'] }],
    modelPromotions: [{ enabled: true, kind: 'discount', discount: { factor: 0 }, modelIds: ['m1'], schedule: { validUntil: until } }],
    availableModels: ['m1'],
    featureToggles: {},
  }, 'cn', 'remote')
  assert.equal(snap.models.length, 1)
  assert.equal(snap.details.get('m1').multiplier, 0.79)
  assert.equal(snap.details.get('m1').proOnly, true)
  assert.ok(snap.details.get('m1').freeUntil > Date.now())
  assert.deepEqual(snap.details.get('m1').efforts, ['low', 'high'])
  assert.equal(snap.models[0].provider, 'workbuddy')
  assert.equal(snap.models[0].api, 'openai-completions')
  assert.equal(snap.promos.length, 2)
  assert.ok(snap.configKeys.includes('featureToggles'))
  assert.ok(fallbackCatalog('cn').models.length > 0)
  assert.ok(fallbackCatalog('global').models.length > 0)
})
