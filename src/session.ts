/**
 * 会话调整层：pi 1.5.2 的 hooks 接线。
 *
 * 这里只做「观察 + 有边界的改写」，不碰会话格式、不改 pi 全局压缩设置：
 *   · 会话身份头按 pi sessionId 稳定（真正的注入在 provider/transport.ts）；
 *   · context 裁剪默认关闭，开启时保留 system 与最近消息；
 *   · 工具调用完整性/请求诊断落到 Diagnostics，供 /workbuddy log 与 doctor 回看；
 *   · 故障归因按「发请求的那个 provider」，绝不把别的 provider 的 429 记到 WB 账号上。
 */

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { Config } from './config.ts'
import { PROVIDER_IDS } from './protocol/identity.ts'

let currentSessionId: string | undefined
export function setSessionId(id: string | undefined): void { currentSessionId = id }
export function getSessionId(): string | undefined { return currentSessionId }

const OWN_PROVIDERS = new Set(Object.values(PROVIDER_IDS))

export interface SessionNote {
  at: number
  kind: string
  provider?: string
  model?: string
  text: string
}

export interface SessionDeps {
  config: Config
  note(note: SessionNote): void
  onSettled(): void
  onFault(providerId: string, input: { status?: number, code?: number, message?: string }): Promise<void>
  onSuccess(providerId: string): void
  preSwitch(providerId: string, ctx: ExtensionContext): Promise<void>
  autoFailover(): boolean
}

function providerOfEvent(source: unknown, ctx: ExtensionContext): string | undefined {
  const stamped = (source as { provider?: unknown } | null | undefined)?.provider
  if (typeof stamped === 'string' && stamped !== '') return stamped
  return ctx.model?.provider
}

/** 估算 token 数（粗粒度，只用于触发裁剪阈值，不用于计费）。 */
function estimate(messages: readonly unknown[]): number {
  let chars = 0
  for (const message of messages) {
    try { chars += JSON.stringify(message).length } catch { /* 忽略不可序列化项 */ }
  }
  return Math.ceil(chars / 4)
}

export function registerSessionHooks(pi: ExtensionAPI, deps: SessionDeps): void {
  let inFlightProvider: string | undefined

  pi.on('before_provider_request', (event, ctx) => {
    inFlightProvider = ctx.model?.provider
    if (!OWN_PROVIDERS.has(inFlightProvider ?? '')) return
    const payload = (event as { payload?: unknown }).payload
    const messages = typeof payload === 'object' && payload !== null
      ? (payload as Record<string, unknown>)['messages'] : undefined
    deps.note({
      at: Date.now(), kind: 'request', provider: inFlightProvider,
      model: ctx.model?.id,
      text: `payload ${Array.isArray(messages) ? messages.length : 0} 条消息，约 ${estimate(Array.isArray(messages) ? messages : [])} tokens`,
    })
  })

  pi.on('after_provider_response', async (event, ctx) => {
    const providerId = inFlightProvider ?? ctx.model?.provider
    if (!OWN_PROVIDERS.has(providerId ?? '')) return
    const status = (event as { status?: number }).status ?? 0
    if (status >= 400) {
      deps.note({ at: Date.now(), kind: 'response', provider: providerId, text: `http ${status}` })
      if (status === 429 || status === 401 || status >= 500) {
        await deps.onFault(providerId!, { status })
      }
    }
  })

  pi.on('message_end', async (event, ctx) => {
    const message = (event as { message?: { role?: string, provider?: string, stopReason?: string, errorMessage?: string } }).message
    if (message?.role !== 'assistant') return
    const providerId = providerOfEvent(message, ctx)
    if (!OWN_PROVIDERS.has(providerId ?? '')) return
    if (message.stopReason !== 'error') {
      deps.onSuccess(providerId!)
      return
    }
    const text = message.errorMessage ?? ''
    if (text === '') return
    deps.note({ at: Date.now(), kind: 'error', provider: providerId, text: text.slice(0, 400) })
    // pi 把上游错误拼成一条字符串；把结构化 status/code 还原出来，别只靠关键词猜。
    const head = text.slice(0, 160)
    const status = /http\s*(\d{3})/iu.exec(head)?.[1]
    const code = /(?:^|[,;]\s*|\b)code\s*[:=]?\s*(\d{4,6})\b/iu.exec(head)?.[1]
    await deps.onFault(providerId!, {
      message: text,
      ...(status === undefined ? {} : { status: Number(status) }),
      ...(code === undefined ? {} : { code: Number(code) }),
    })
  })

  pi.on('before_agent_start', async (_event, ctx) => {
    const providerId = ctx.model?.provider
    if (!deps.autoFailover() || !OWN_PROVIDERS.has(providerId ?? '')) return
    await deps.preSwitch(providerId!, ctx)
  })

  pi.on('context', (event, ctx) => {
    if (!deps.config.sessionTrim) return undefined
    const messages = (event as { messages?: unknown[] }).messages
    if (!Array.isArray(messages) || messages.length < 8) return undefined
    const window = ctx.model?.contextWindow ?? 128_000
    const budget = Math.floor(window * 0.9)
    if (estimate(messages) <= budget) return undefined
    // context 事件不含 system（docs/extensions.md:821），pi 会把 prompt/工具声明重放到返回列表之前。
    // 从最旧的消息开始裁，并丢掉「调用已被裁掉」的 toolResult，避免拆开 toolCall/toolResult 对。
    let kept = messages.slice()
    while (kept.length > 4 && estimate(kept) > budget) kept = kept.slice(1)
    const callIds = new Set<string>()
    for (const message of kept) {
      const content = (message as { content?: unknown }).content
      if (!Array.isArray(content)) continue
      for (const part of content) {
        if (typeof part !== 'object' || part === null) continue
        const raw = part as Record<string, unknown>
        if (raw['type'] === 'toolCall' || raw['type'] === 'tool_call') {
          const id = raw['id'] ?? raw['toolCallId']
          if (typeof id === 'string') callIds.add(id)
        }
      }
    }
    const paired = kept.filter(message => {
      const raw = message as Record<string, unknown>
      if (raw['role'] !== 'toolResult' && raw['role'] !== 'tool') return true
      const id = raw['toolCallId'] ?? raw['tool_call_id']
      return typeof id !== 'string' || callIds.has(id)
    })
    deps.note({ at: Date.now(), kind: 'trim', text: `上下文裁剪：${messages.length} → ${paired.length} 条` })
    return { messages: paired }
  })

  pi.on('tool_execution_end', (event) => {
    const raw = event as { toolName?: string, toolCallId?: string, isError?: boolean, result?: unknown }
    deps.note({
      at: Date.now(), kind: 'tool',
      text: `${raw.toolName ?? 'unknown'}${raw.isError === true ? ' 失败' : ' 完成'}`,
    })
  })

  pi.on('agent_settled', () => deps.onSettled())

  pi.on('session_shutdown', () => setSessionId(undefined))
}

/** 会话 ID 透传给 provider，用于稳定的 X-Conversation-ID。 */
export function sessionIdOf(ctx: ExtensionContext): string | undefined {
  try {
    return ctx.sessionManager?.getSessionId?.() ?? currentSessionId
  } catch {
    return currentSessionId
  }
}
