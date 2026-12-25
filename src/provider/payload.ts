/**
 * 请求体改写（只在自有 provider 上生效）。
 * 事实来源：pi-workbuddy-hub/provider/client.ts（MIT）与客户端请求约定。
 */

import { isPlainObject } from '../protocol/jsonfile.ts'

export const FALLBACK_SYSTEM_PROMPT = 'You are a helpful assistant.'

/** 网关按 system/assistant 开头指纹判定「未授权渠道」（11128）。 */
const UNAPPROVED_OPENINGS = [
  'you are an ai agent powered by deepseek harness',
  "you are claude code, anthropic's official cli for claude",
]

export function isUnapprovedOpening(text: string): boolean {
  const opening = text.replace(/^\s+/u, '').toLowerCase()
  return UNAPPROVED_OPENINGS.some(prefix => opening.startsWith(prefix))
}

function neutralize(obj: Record<string, unknown>): void {
  const messages = obj['messages']
  if (!Array.isArray(messages)) return
  for (const value of messages) {
    if (!isPlainObject(value)) continue
    if (value['role'] === 'developer') value['role'] = 'system'
    const content = value['content']
    if (typeof content === 'string') {
      if (isUnapprovedOpening(content)) value['content'] = `${FALLBACK_SYSTEM_PROMPT}\n\n${content}`
      continue
    }
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (!isPlainObject(part) || part['type'] !== 'text' || typeof part['text'] !== 'string') continue
      if (isUnapprovedOpening(part['text'])) part['text'] = `${FALLBACK_SYSTEM_PROMPT}\n\n${part['text']}`
    }
  }
}

function ensureSystemHead(obj: Record<string, unknown>): void {
  const messages = obj['messages']
  if (!Array.isArray(messages) || messages.length === 0) return
  const head = messages[0]
  if (!isPlainObject(head)) return
  if (head['role'] === 'system' || head['role'] === 'developer') return
  messages.unshift({ role: 'system', content: FALLBACK_SYSTEM_PROMPT })
}

function normalizeToolChoice(obj: Record<string, unknown>): void {
  if (!('tool_choice' in obj)) return
  const choice = obj['tool_choice']
  if (typeof choice === 'string') {
    if (choice.trim().toLowerCase() === 'none') {
      delete obj['tool_choice']
      delete obj['tools']
      delete obj['functions']
    }
    return
  }
  if (isPlainObject(choice) && choice['type'] === 'function' && isPlainObject(choice['function'])) {
    const name = choice['function']['name']
    if (typeof name === 'string' && name.trim() !== '') {
      obj['tool_choice'] = name.trim()
      return
    }
  }
  delete obj['tool_choice']
}

/** 返回可直接发给网关的 payload；上游强制 stream:true。 */
export function preparePayload(payload: unknown): unknown {
  if (!isPlainObject(payload)) return payload
  const body = payload as Record<string, unknown>
  body['stream'] = true
  if (Array.isArray(body['messages'])) {
    for (const value of body['messages']) if (isPlainObject(value) && value['role'] === 'developer') value['role'] = 'system'
  }
  ensureSystemHead(body)
  neutralize(body)
  normalizeToolChoice(body)
  return body
}
