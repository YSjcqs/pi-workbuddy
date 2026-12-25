/**
 * native Provider（pi 1.5.2 官方推荐的完整 Provider 形态）。
 *
 * 与 hub 的 legacy registerProvider(id, config) + 自建 workbuddy-api 不同：
 *   · 凭据与模型缓存由 pi 管（auth.json / model store）；
 *   · streaming 委托内置 openAICompletionsApi，只替换 fetch 与 onPayload；
 *   · 不做 DSML 文本恢复，不做 delta.content 改写。
 */

import { fetchConfig, fallbackCatalog, projectConfig, snapshotFromStored, type CatalogSnapshot, type ModelDetail } from './catalog.ts'
import { createChatFetch, REQUEST_TIMEOUT_MS } from './transport.ts'
import { preparePayload } from './payload.ts'
import { PROVIDER_IDS, PROVIDER_NAMES, readSlot, slotToCredential, type OAuthSlot } from '../protocol/identity.ts'
import { refreshCredential } from '../protocol/checkin.ts'
import { forgetLogin, oauthPoll, oauthStart, regionOfOAuthAccount } from '../protocol/oauth.ts'
import { chatBase, type Region } from '../protocol/upstream.ts'
import { openLoginUrl, isAllowedLoginUrl } from '../browser.ts'
import { readConfig } from '../config.ts'
import { getSessionId } from '../session.ts'
import { saveBookAccount, type AccountCredential } from '../protocol/accounts.ts'

export interface ProviderBundle {
  provider: Record<string, unknown>
  catalog(): CatalogSnapshot
  detail(modelId: string): ModelDetail | undefined
  refresh(force?: boolean, credential?: AccountCredential): Promise<string>
  lastError?: string
}

interface StreamApi {
  stream(model: unknown, context: unknown, options?: unknown): unknown
  streamSimple(model: unknown, context: unknown, options?: unknown): unknown
}

/** 把 pi 的 OAuth 凭据形状转成账号层形状。 */
function credentialOf(region: Region, options?: Record<string, unknown>): AccountCredential {
  const providerId = PROVIDER_IDS[region]
  const slot = readSlot(providerId)
  const fromSlot = slot === undefined ? undefined : slotToCredential(slot)
  if (fromSlot !== undefined) return fromSlot
  const apiKey = options?.['apiKey']
  if (typeof apiKey === 'string' && apiKey !== '' && apiKey !== 'workbuddy-managed') {
    return { accessToken: apiKey, refreshToken: '', expiresAtMs: 0, domain: '', uid: '' }
  }
  throw new Error('WorkBuddy 没有可用凭据：请先 /workbuddy add 导入桌面端账号，或 /login 扫码')
}

function requestOptions(region: Region, options: Record<string, unknown> | undefined, sessionId?: string): Record<string, unknown> {
  const credential = credentialOf(region, options)
  const callerOnPayload = options?.['onPayload']
  return {
    ...options,
    // 与 createChatFetch 用同一个会话 id，保证 X-Conversation-ID 与 pi 侧会话身份一致。
    ...(sessionId === undefined ? {} : { sessionId }),
    apiKey: 'workbuddy-managed',
    maxRetries: options?.['maxRetries'] ?? 0,
    timeoutMs: options?.['timeoutMs'] ?? REQUEST_TIMEOUT_MS,
    fetch: createChatFetch({
      credential,
      region,
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(options?.['gzip'] === false ? { gzip: false } : {}),
      ...(options?.['signal'] instanceof AbortSignal ? { signal: options['signal'] as AbortSignal } : {}),
    }),
    async onPayload(payload: unknown, wireModel: unknown): Promise<unknown> {
      const prepared = preparePayload(payload)
      if (typeof callerOnPayload !== 'function') return prepared
      const replacement = await (callerOnPayload as (p: unknown, m: unknown) => unknown | Promise<unknown>)(prepared, wireModel)
      return replacement === undefined ? prepared : preparePayload(replacement)
    },
  }
}

/** pi 把会话 id 放在 SimpleStreamOptions.sessionId；退回 session_start 记下的 id。 */
function sessionId(options?: Record<string, unknown>): string | undefined {
  const value = options?.['sessionId']
  return typeof value === 'string' && value !== '' ? value : getSessionId()
}

export function createWorkbuddyProvider(region: Region, api: StreamApi): ProviderBundle {
  const providerId = PROVIDER_IDS[region]
  let catalog = fallbackCatalog(region)
  let catalogFetchedAt = 0
  let lastError: string | undefined
  const bundle: ProviderBundle = {
    provider: {},
    catalog: () => catalog,
    detail: (modelId: string) => catalog.details.get(modelId),
    refresh: async () => '',
    get lastError() { return lastError },
  }

  const provider: Record<string, unknown> = {
    id: providerId,
    name: PROVIDER_NAMES[region],
    baseUrl: `${chatBase({ domain: region === 'cn' ? '' : 'workbuddy.ai' })}/v2`,
    auth: {
      oauth: {
        name: PROVIDER_NAMES[region],
        isSubscription: true,
        loginLabel: region === 'cn' ? '扫码登录 WorkBuddy 国内版' : '登录 WorkBuddy AI 国际版',
        async login(interaction: Record<string, unknown>): Promise<OAuthSlot> {
          const started = await oauthStart(region)
          if ('error' in started) throw new Error(started.error)
          const url = started.verificationUri
          const instructions = '在浏览器中打开链接并登录，完成后此处会自动继续'
          // 完整 Provider 的 /login 收到 {signal, prompt, notify}（AuthEvent）；
          // legacy ProviderConfig 经 adaptOAuth 转出的才是 {onAuth, onProgress, signal}。两种都接。
          const notify = typeof interaction['notify'] === 'function'
            ? interaction['notify'] as (event: Record<string, unknown>) => void : undefined
          const onAuth = typeof interaction['onAuth'] === 'function'
            ? interaction['onAuth'] as (v: unknown) => void : undefined
          // 上游给的 authUrl 不可信：先过白名单，再决定交给谁打开。
          if (!isAllowedLoginUrl(url)) throw new Error('登录链接不在允许的域名内，已阻止自动打开')
          const openBrowser = readConfig().openBrowser
          let opened = { opened: false }
          if (notify !== undefined) {
            // 完整 Provider 的 AuthEvent(auth_url) 会让 pi 自己打开默认浏览器；
            // 不能再调 openLoginUrl，否则同一 URL 开两次。关闭开关时只发 info，保留手动出口。
            if (openBrowser) { notify({ type: 'auth_url', url, instructions }); opened = { opened: true } }
            else notify({ type: 'info', message: `请在浏览器打开：${url}` })
          } else {
            onAuth?.({ url, instructions })
            if (openBrowser) opened = openLoginUrl(url) // legacy 形状没有 pi 原生打开能力
          }
          const progress = (message: string): void => {
            if (notify !== undefined) notify({ type: 'progress', message })
            else if (typeof interaction['onProgress'] === 'function') {
              ;(interaction['onProgress'] as (v: string) => void)(message)
            }
          }
          progress(opened.opened
            ? '已用系统默认浏览器打开登录页，等待你在页面里扫码/确认…'
            : `等待登录… 如未自动打开浏览器，请手动打开：${url}`)
          const signal = interaction['signal'] as AbortSignal | undefined
          const deadline = Date.now() + started.expiresIn * 1000
          try {
          while (Date.now() < deadline) {
            if (signal?.aborted === true) throw new Error('登录已取消')
            await new Promise(resolve => setTimeout(resolve, 2000))
            const polled = await oauthPoll(started.loginId, region)
            if (!polled.done) continue
            if ('error' in polled) throw new Error(polled.error)
            const account = polled.account
            if (regionOfOAuthAccount(account) !== region) throw new Error('该账号属于另一区域，请用对应 /login 入口')
            // 原生 /login 写的是 pi 的 auth.json；账号簿也要有一份，
            // 否则该号不会出现在 status/credits/sign/doctor/footer 里。
            if (account.uid !== '') {
              saveBookAccount({
                accessToken: account.accessToken, refreshToken: account.refreshToken,
                expiresAtMs: account.expiresAtMs, domain: account.domain, uid: account.uid,
                ...(account.uin === undefined ? {} : { uin: account.uin }),
                ...(account.nickname === undefined ? {} : { nickname: account.nickname }),
                ...(account.enterpriseId === undefined ? {} : { enterpriseId: account.enterpriseId }),
              })
            }
            return {
              type: 'oauth',
              access: account.accessToken,
              refresh: account.refreshToken,
              expires: account.expiresAtMs,
              domain: account.domain,
              uid: account.uid,
            }
          }
          throw new Error('登录超时，请重试')
          } finally {
            forgetLogin(started.loginId)
          }
        },
        async refresh(credentials: OAuthSlot, signal?: AbortSignal): Promise<OAuthSlot> {
          const current = slotToCredential(credentials)
          if (current === undefined) throw new Error('凭据槽位里没有 access token')
          const renewed = await refreshCredential(current, signal)
          if (renewed === undefined) throw new Error('refreshToken 续期失败，请重新 /login 或 /workbuddy use')
          return {
            type: 'oauth',
            access: renewed.accessToken,
            refresh: renewed.refreshToken,
            expires: renewed.expiresAtMs,
            domain: renewed.domain,
            uid: renewed.uid,
          }
        },
        async toAuth(credentials: OAuthSlot): Promise<Record<string, unknown>> {
          return {
            apiKey: credentials.access ?? '',
            baseUrl: `${chatBase({ domain: credentials.domain ?? '' })}/v2`,
            headers: {},
          }
        },
      },
    },
    getModels: () => catalog.models,
    getCatalogStatus: () => ({ source: catalog.source, lastError, fetchedAt: catalogFetchedAt }),
    async refreshModels(context: Record<string, unknown>): Promise<void> {
      // 缓存目录可离线恢复：pi 负责持久化，这里只接受它交给我们的 stored 快照。
      if (catalog.source === 'fallback' && context['stored'] !== undefined && context['allowNetwork'] === false) {
        const stored = context['stored']
        if (typeof stored === 'object' && stored !== null) {
          try {
            const restored = snapshotFromStored(stored as Record<string, unknown>, region)
            if (restored.models.length > 0) {
              await applyCatalog(restored, context)
              return
            }
          } catch { /* 坏缓存不阻塞后续刷新 */ }
        }
      }
      if (context['allowNetwork'] === false) return
      const credential = context['credential']
      const candidate = typeof credential === 'object' && credential !== null
        ? slotToCredential(credential as OAuthSlot)
        : undefined
      const effective = candidate ?? (() => { try { return credentialOf(region) } catch { return undefined } })()
      if (effective === undefined) return
      try {
        const next = await fetchConfig(effective, region, context['signal'] as AbortSignal | undefined)
        await applyCatalog(next, context, { models: next.models, checkedAt: Date.now() })
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
        // 保留上一份目录，不假装成新目录
        throw error
      }
    },
    stream(model: unknown, context: unknown, options?: Record<string, unknown>) {
      return api.stream(model, context, requestOptions(region, options, sessionId(options)))
    },
    streamSimple(model: unknown, context: unknown, options?: Record<string, unknown>) {
      return api.streamSimple(model, context, requestOptions(region, options, sessionId(options)))
    },
  }

  async function applyCatalog(next: CatalogSnapshot, context?: Record<string, unknown>, persist?: Record<string, unknown>): Promise<void> {
    const install = (): void => {
      catalog = next
      catalogFetchedAt = Date.now()
      lastError = undefined
    }
    const publish = context?.['publish']
    if (typeof publish === 'function') {
      const accepted = await (publish as (v: unknown) => unknown)({ ...(persist === undefined ? {} : { persist }), update: install })
      if (accepted === false) return
      return
    }
    install()
  }

  bundle.provider = provider
  bundle.refresh = async (force = false, credential?: AccountCredential): Promise<string> => {
    if (!force && catalog.source !== 'fallback' && Date.now() - catalogFetchedAt < 10 * 60_000) {
      return `${providerId}: ${catalog.models.length} 个模型（缓存）`
    }
    const effective = credential ?? (() => { try { return credentialOf(region) } catch { return undefined } })()
    if (effective === undefined) throw new Error('没有可用凭据')
    try {
      catalog = await fetchConfig(effective, region)
      catalogFetchedAt = Date.now()
      lastError = undefined
      return `${providerId}: ${catalog.models.length} 个模型（已刷新）`
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
      throw error
    }
  }
  return bundle
}

export type { CatalogSnapshot, ModelDetail }
