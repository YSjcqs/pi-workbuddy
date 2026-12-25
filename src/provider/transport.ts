/**
 * 聊天传输层：**只做帧规范化与终止保证，绝不改写 delta.content**。
 *
 * 这是针对 pi-workbuddy-hub「edit 会话卡死」的架构性修复：
 *   · 不做 DSML 文本→tool_calls 恢复（那层会在代码围栏/反引号/`<` 上吞掉工具调用）；
 *   · 不覆盖已有的原生 delta.tool_calls；
 *   · 每个请求有总超时，SSE 帧之间有 idle 看门狗，单帧有大小上限；
 *   · 超时/坏帧一律明确报错，让宿主重试或提示，绝不静默 pending。
 *
 * SSE 帧规范化（tool_call index/id 重复、统一帧边界）参照 pi-workbuddy 的
 * native-transport.js（MIT）；header 口径参照 pi-workbuddy-hub 的 client.ts（MIT）。
 */

import { randomUUID } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { CLIENT_UA, CHAT_PATH, chatBase, originReferer, type Region } from '../protocol/upstream.ts'
import type { AccountCredential } from '../protocol/accounts.ts'

export const REQUEST_TIMEOUT_MS = 120_000
export const IDLE_TIMEOUT_MS = 30_000
export const MAX_FRAME_BYTES = 1024 * 1024
export const ERROR_BODY_LIMIT = 4096

const EXTENSION_VERSION = '0.1.0'

export interface UpstreamFailure {
  status: number
  code?: number
  kind: string
  message: string
}

const CREDIT_MARKERS = ['insufficient credit', 'quota exceeded', '积分不足', '额度不足', '积分用完', 'credits exhausted']
const BUSY_CODES = [14003]
const QUEUE_CODES = [6020, 6021, 6022]
/** 分类结果映射成业务码，写进可见错误串，让 message_end 能还原结构化信号。 */
const KIND_CODE: Readonly<Record<string, number>> = {
  hard_credit: 14018, session_dead: 12153, model_busy: 14003, soft_rate: 37,
  model_queue: 6020, context_overflow: 11115, policy_reject: 11140, channel_reject: 11128,
}

function businessCodeOf(text: string): number | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const raw = parsed as Record<string, unknown>
    const code = raw['code'] ?? (raw['error'] as Record<string, unknown> | undefined)?.['code']
    return typeof code === 'number' ? code : typeof code === 'string' && /^\d{4,6}$/u.test(code) ? Number(code) : undefined
  } catch {
    return /"code"\s*:\s*"?(\d{4,6})/u.exec(text)?.[1] === undefined
      ? undefined
      : Number(/"code"\s*:\s*"?(\d{4,6})/u.exec(text)![1])
  }
}

/** 分类只为「补救建议」，不把限流/瞬态错误改写成 overflow。 */
export function classifyFailure(status: number, body: string): UpstreamFailure {
  const code = businessCodeOf(body)
  const lower = body.toLowerCase()
  const clipped = (body.length > 240 ? `${body.slice(0, 240)}…` : body).replace(/\s+/gu, ' ')
  let kind = 'client'
  if (status === 402 || code === 14018 || CREDIT_MARKERS.some(m => lower.includes(m.toLowerCase()))) kind = 'hard_credit'
  else if (code === 12153 || status === 401 || lower.includes('offline user session not found')) kind = 'session_dead'
  else if (code === 11140) kind = 'policy_reject'
  else if (code === 11128 || lower.includes('unapproved channel')) kind = 'channel_reject'
  else if (code === 11115) kind = 'context_overflow'
  else if (code !== undefined && BUSY_CODES.includes(code)) kind = 'model_busy'
  else if (code !== undefined && QUEUE_CODES.includes(code)) kind = 'model_queue'
  else if (status === 429 || code === 37) kind = 'soft_rate'
  else if (status >= 500) kind = 'server'
  return {
    status,
    ...(code === undefined ? {} : { code }),
    kind,
    message: failureMessage(kind, status, body, code),
  }
}

const ADVICE: Readonly<Record<string, string>> = {
  hard_credit: '积分已用尽：换号或充值',
  session_dead: '登录态失效：/workbuddy use 或重新 /login',
  policy_reject: '服务端策略拒绝：调整请求内容',
  channel_reject: '网关渠道校验拦截：与账号/积分无关，换号无用',
  context_overflow: 'context_length_exceeded：prompt 超出模型窗口，/compact 或减小上下文',
  model_busy: '模型负载高：换模型或稍后重试（不换号）',
  model_queue: '模型排队中：稍后重试或换模型（不换号）',
  soft_rate: '账号限流：/workbuddy failover 自动换号或稍后重试',
  server: '上游 5xx：退避重试（不换号）',
  client: '请求被上游拒绝：看 /workbuddy log 的业务码',
}

/** 可见错误文案：把分类结果映射成业务码写进前缀，供 message_end 还原结构化信号。 */
export function failureMessage(kind: string, status: number, body: string, code?: number): string {
  const clipped = (body.length > 240 ? `${body.slice(0, 240)}…` : body).replace(/\s+/gu, ' ')
  return `WorkBuddy 上游失败（http ${status}, code ${code ?? KIND_CODE[kind] ?? 0}）：${ADVICE[kind] ?? ''}${clipped === '' ? '' : ` · ${clipped}`}`
}

/** 会话身份头：一次 pi 会话一个 X-Conversation-ID，便于上游会话连续性与排障。 */
function chatHeaders(credential: AccountCredential, region: Region, sessionId: string): Record<string, string> {
  const requestId = randomUUID()
  const base = originReferer(credential)
  return {
    'Accept': 'text/event-stream',
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${credential.accessToken}`,
    'Origin': base,
    'Referer': `${base}/`,
    'User-Agent': CLIENT_UA,
    'X-Requested-With': 'XMLHttpRequest',
    'X-Product': 'SaaS',
    'X-Conversation-ID': sessionId,
    'X-Conversation-Request-ID': requestId,
    'X-Conversation-Message-ID': requestId,
    'X-Request-ID': requestId,
    'X-Agent-Intent': 'craft',
    'X-IDE-Type': 'pi',
    'X-IDE-Name': 'pi-workbuddy-proxy',
    'X-IDE-Version': EXTENSION_VERSION,
    'X-Private-Data': 'true',
    ...(credential.uid === '' ? { 'X-No-User-Id': '1' } : { 'X-User-Id': credential.uid }),
    ...(credential.enterpriseId === undefined || credential.enterpriseId === ''
      ? { 'X-No-Enterprise-Id': '1' }
      : { 'X-Enterprise-Id': credential.enterpriseId, 'X-Tenant-Id': credential.enterpriseId }),
    ...(credential.domain === '' ? { 'X-No-Department-Info': '1' } : { 'X-Domain': credential.domain }),
  }
}

/** 统一 SSE 帧边界，修 tool_call 的 index/id 重复；不碰 delta.content。 */
export function normalizeSse(
  body: ReadableStream<Uint8Array>,
  onActivity?: () => void,
  onFinished?: () => void,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let pending = ''
  const ids = new Set<string>()
  const indexes = new Map<string, number>()
  let nextIndex = 0
  let sawFrame = false
  const activeIndexes: number[] = []
  let fragmentCursor = 0

  const frame = (text: string): Uint8Array => {
    const lines = text.split(/\r?\n/u)
    const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
    if (data === '' || data.trim() === '[DONE]') {
      if (data.trim() === '[DONE]') sawFrame = true
      return encoder.encode(`${text}\n\n`)
    }
    let value: unknown
    try {
      value = JSON.parse(data)
    } catch {
      throw new Error('WorkBuddy 返回了坏 SSE JSON 帧')
    }
    if (typeof value !== 'object' || value === null) return encoder.encode(`${text}\n\n`)
    const chunk = value as Record<string, unknown>
    if (chunk['error'] !== undefined || (typeof chunk['code'] === 'number' && chunk['code'] !== 0)) {
      throw new Error(`WorkBuddy SSE 报告错误（code ${String(chunk['code'] ?? '')}）`)
    }
    sawFrame = true
    const choices = Array.isArray(chunk['choices']) ? chunk['choices'] : []
    for (const choice of choices) {
      const finish = (choice as Record<string, unknown>)['finish_reason']
      if (finish !== null && finish !== undefined) sawFrame = true
      if (typeof choice !== 'object' || choice === null) continue
      const delta = (choice as Record<string, unknown>)['delta']
      if (typeof delta !== 'object' || delta === null) continue
      const calls = (delta as Record<string, unknown>)['tool_calls']
      if (!Array.isArray(calls)) continue
      for (const call of calls) {
        if (typeof call !== 'object' || call === null) continue
        const raw = call as Record<string, unknown>
        const fn = typeof raw['function'] === 'object' && raw['function'] !== null
          ? raw['function'] as Record<string, unknown> : undefined
        // arguments 分片：无 id、无 name/type，只有 function.arguments。
        const isFragment = raw['id'] === undefined && raw['type'] === undefined
          && fn !== undefined && fn['name'] === undefined && typeof fn['arguments'] === 'string'
        if (!Number.isInteger(raw['index'])) {
          if (typeof raw['id'] === 'string' && indexes.has(raw['id'])) raw['index'] = indexes.get(raw['id'])
          else if (isFragment && activeIndexes.length > 0) {
            // 无 index 的 arguments 分片按顺序轮转归属活跃调用；
            // 单调用时仍是「最后一个」，多调用交错时不会全部并进同一个工具。
            raw['index'] = activeIndexes.length === 1
              ? activeIndexes[activeIndexes.length - 1]
              : activeIndexes[fragmentCursor % activeIndexes.length]
            fragmentCursor++
          } else {
            // 同一帧里多个并行调用各自拿一个新 index，arguments 不会合并到错工具。
            raw['index'] = nextIndex++
            fragmentCursor = 0
            activeIndexes.push(raw['index'] as number)
            if (typeof raw['id'] === 'string') indexes.set(raw['id'], raw['index'] as number)
          }
        } else {
          const known = raw['index'] as number
          if (!activeIndexes.includes(known)) activeIndexes.push(known)
          nextIndex = Math.max(nextIndex, known + 1)
          if (typeof raw['id'] === 'string') indexes.set(raw['id'], raw['index'] as number)
        }
        if (typeof raw['id'] === 'string') {
          if (ids.has(raw['id'])) delete raw['id']
          else ids.add(raw['id'])
        }
      }
    }
    return encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`)
  }

  const drain = (controller: TransformStreamDefaultController<Uint8Array>, final = false): void => {
    let match: RegExpExecArray | null
    while ((match = /\r?\n\r?\n/u.exec(pending)) !== null) {
      const value = pending.slice(0, match.index)
      if (Buffer.byteLength(value, 'utf8') > MAX_FRAME_BYTES) throw new Error('WorkBuddy SSE 单帧过大')
      pending = pending.slice(match.index + match[0].length)
      controller.enqueue(frame(value))
    }
    if (Buffer.byteLength(pending, 'utf8') > MAX_FRAME_BYTES) throw new Error('WorkBuddy SSE 单帧过大')
    if (final) {
      if (pending.trim() !== '') {
        controller.enqueue(frame(pending))
        pending = ''
      }
      // 完全没收到任何帧的空流要明确报错，不能静默 close 让会话停住。
      if (!sawFrame) throw new Error('WorkBuddy SSE 流未返回任何帧')
    }
  }

  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(bytes, controller) {
      try {
        onActivity?.()
        pending += decoder.decode(bytes, { stream: true })
        drain(controller)
      } catch (error) {
        onFinished?.()
        throw error
      }
    },
    flush(controller) {
      try {
        pending += decoder.decode()
        drain(controller, true)
      } finally {
        // 坏帧/正常收尾都必须让上层清掉 idle timer，否则每请求泄漏一个 30s 活跃句柄。
        onFinished?.()
      }
    },
  }))
}

export interface ChatFetchOptions {
  credential: AccountCredential
  region: Region
  sessionId?: string
  gzip?: boolean
  signal?: AbortSignal
  /** 可注入的超时，供离线夹具测试；生产用默认值。 */
  requestTimeoutMs?: number
  idleTimeoutMs?: number
  /** 每次收到数据都会调用，供上层记录诊断。 */
  onActivity?: () => void
}

/** 造一个只服务自有 provider 的 fetch：header、gzip、SSE 规范化、超时、错误分类。 */
export function createChatFetch(options: ChatFetchOptions): (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> {
  const conversationId = options.sessionId ?? randomUUID()
  const idleMs = options.idleTimeoutMs ?? IDLE_TIMEOUT_MS
  const allowedOrigins = new Set([
    ...(options.region === 'cn'
      ? ['https://copilot.tencent.com', 'https://www.codebuddy.cn']
      : ['https://www.workbuddy.ai', 'https://www.codebuddy.ai']),
    new URL(chatBase(options.credential)).origin,
  ])

  return async (input, init) => {
    // 超时按每次请求起算，并合并上层/调用方/本次 Request 的取消信号。
    const timeout = AbortSignal.timeout(options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS)
    const signals = [timeout, ...(options.signal === undefined ? [] : [options.signal])]
    const request = new Request(input, init)
    signals.push(request.signal)
    const signal = AbortSignal.any(signals)
    const url = new URL(request.url)
    if (!allowedOrigins.has(url.origin) || url.pathname !== CHAT_PATH || url.search
      || url.username || url.password || request.method !== 'POST') {
      throw new Error('拒绝把 WorkBuddy 凭据发到非信任端点')
    }
    const headers = new Headers(request.headers)
    for (const [key, value] of Object.entries(chatHeaders(options.credential, options.region, conversationId))) {
      headers.set(key, value)
    }
    headers.delete('Content-Length')
    if (options.gzip === false) headers.delete('Content-Encoding')
    else headers.set('Content-Encoding', 'gzip')

    const body = Buffer.from(await request.arrayBuffer())
    let response: Response
    try {
      signal.throwIfAborted()
      response = await fetch(url, {
        method: 'POST',
        headers,
        body: options.gzip === false ? body : gzipSync(body),
        redirect: 'error',
        signal,
      })
    } catch (error) {
      if (signal.aborted) throw new Error('WorkBuddy 聊天请求超时或被取消')
      throw new Error(`WorkBuddy 连接失败：${error instanceof Error ? error.message : String(error)}`)
    }
    if (!response.ok) {
      const text = (await response.text()).slice(0, ERROR_BODY_LIMIT)
      const failure = classifyFailure(response.status, text)
      const error = new Error(failure.message) as Error & { status?: number, code?: number, kind?: string }
      error.status = failure.status
      error.code = failure.code
      error.kind = failure.kind
      throw error
    }
    if (!response.headers.get('content-type')?.includes('text/event-stream') || response.body === null) {
      await response.body?.cancel()
      throw new Error('WorkBuddy 没有返回 SSE 流')
    }
    const responseHeaders = new Headers(response.headers)
    responseHeaders.delete('content-encoding')
    responseHeaders.delete('content-length')

    // idle 看门狗：帧之间超过阈值就明确报错，不让流永远 pending。
    // finished 保证下游 flush/坏帧路径不会再 arm 一个没人清的 timer。
    const idle = new AbortController()
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    let finished = false
    const finish = (): void => {
      finished = true
      if (idleTimer !== undefined) clearTimeout(idleTimer)
      idleTimer = undefined
    }
    const touch = (): void => {
      if (finished) return
      if (idleTimer !== undefined) clearTimeout(idleTimer)
      // 不 unref：超时必须是一个真实活跃的 handle，否则在 print/RPC 模式下
      // 事件循环可能先于看门狗结束，流反而变成永远 pending。
      idleTimer = setTimeout(() => idle.abort(new Error('WorkBuddy SSE 流空闲超时（上游未继续发送）')), idleMs)
    }
    touch()
    const watched = new ReadableStream<Uint8Array>({
      start(controller) {
        const reader = response.body!.getReader()
        const onAbort = (): void => {
          finish()
          void reader.cancel(idle.signal.reason).catch(() => {})
          controller.error(idle.signal.reason)
        }
        if (idle.signal.aborted) { onAbort(); return }
        idle.signal.addEventListener('abort', onAbort, { once: true })
        const pump = async (): Promise<void> => {
          try {
            for (;;) {
              const { done, value } = await reader.read()
              if (done) break
              touch()
              options.onActivity?.()
              controller.enqueue(value)
            }
            finish()
            controller.close()
          } catch (error) {
            finish()
            controller.error(error)
          }
        }
        void pump()
      },
      cancel(reason) {
        finish()
        idle.abort(reason)
      },
    })
    return new Response(normalizeSse(watched, touch, finish), { status: response.status, headers: responseHeaders })
  }
}
