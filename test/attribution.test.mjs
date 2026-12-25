/** 归因统一回归：结构化 code 优先、排队码不换号、错误文案可还原业务码。 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { classifyError } from '../src/protocol/failover.ts'
import { classifyFailure, failureMessage } from '../src/provider/transport.ts'

test('业务码不被响应体关键词覆盖（第四轮 P1）', () => {
  // 上下文溢出 + body「限流」：不该换号
  assert.equal(classifyError({ status: 400, code: 11115, message: '限流 请求过于频繁' }), undefined)
  // 模型负载 + body「积分不足」：不该压到明天
  assert.equal(classifyError({ status: 400, code: 14003, message: '积分不足' })?.kind, 'upstream-busy')
  assert.equal(classifyError({ status: 400, code: 14003, message: '积分不足' })?.switchAccount, false)
  // 额度耗尽 + body「上游 429」：结构化 code 决定 quota
  assert.equal(classifyError({ status: 400, code: 14018, message: '请求过于频繁' })?.kind, 'quota')
})

test('6020-6022 排队码在 transport 与 failover 两边都是「不换号」', () => {
  for (const code of [6020, 6021, 6022]) {
    const verdict = classifyError({ status: 400, code })
    assert.equal(verdict?.kind, 'upstream-busy', `code ${code}`)
    assert.equal(verdict?.switchAccount, false, `code ${code} 不该换号`)
    const failure = classifyFailure(400, JSON.stringify({ code, msg: 'queue' }))
    assert.equal(failure.kind, 'model_queue')
    assert.match(failureMessage(failure.kind, failure.status, JSON.stringify({ code })), /不换号/)
  }
})

test('429 / 37 / 14018 / 12153 仍按原分级换号', () => {
  assert.equal(classifyError({ status: 429 })?.kind, 'rate-limited')
  assert.equal(classifyError({ status: 400, code: 37 })?.kind, 'rate-limited')
  assert.equal(classifyError({ status: 402, code: 14018 })?.kind, 'quota')
  assert.equal(classifyError({ status: 401, code: 12153 })?.kind, 'revoked')
})

test('无业务码时仍按文本兜底；网络/5xx 明确不换号', () => {
  assert.equal(classifyError({ status: 400, message: '请求过于频繁' })?.kind, 'rate-limited')
  assert.equal(classifyError({ status: 500, message: '积分不足' })?.switchAccount, false)
  assert.equal(classifyError({ status: 0, message: 'ECONNRESET' })?.kind, 'transient')
  assert.equal(classifyError({ status: 0, message: 'something else' }), undefined)
})

test('可见错误文案带上可还原的 code，让 message_end 能结构化归因', () => {
  const cases = [
    ['hard_credit', 402, '{"msg":"积分不足"}', 14018],
    ['session_dead', 401, '{"msg":"expired"}', 12153],
    ['model_busy', 400, '{"msg":"busy"}', 14003],
    ['model_queue', 429, '{"msg":"queue"}', 6020],
  ]
  for (const [kind, status, body, want] of cases) {
    const message = failureMessage(kind, status, body)
    const extracted = /(?:^|[,;]\s*|\b)code\s*[:=]?\s*(\d{4,6})\b/iu.exec(message.slice(0, 160))?.[1]
    assert.equal(Number(extracted), want, `${kind} 应还原 code ${want}`)
    const verdict = classifyError({ status, code: Number(extracted), message })
    if (kind === 'hard_credit') assert.equal(verdict?.kind, 'quota')
    if (kind === 'session_dead') assert.equal(verdict?.kind, 'revoked')
    if (kind === 'model_busy' || kind === 'model_queue') assert.equal(verdict?.switchAccount, false)
  }
})
