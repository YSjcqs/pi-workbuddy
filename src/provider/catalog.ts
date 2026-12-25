/**
 * /v3/config 的**全字段投影**。
 *
 * 与 pi-workbuddy-hub/provider/store.ts 只保留 6 个字段不同：这里保留倍率、
 * Pro 标记、免费促销期、思考档位、图像能力、以及上游文档里的顶层字段清单，
 * 供 /workbuddy model、status、doctor 与 footer 使用（设计 §3.2 的信息补齐）。
 *
 * 模型对象形状按 pi 1.5.2 实测契约：必须带 provider / api / baseUrl / compat。
 */

import {
  GLOBAL_CONFIG_PATH, MODELS_CATALOG_PATH, PRODUCT_UA, chatBase, globalBase, originReferer, type Region,
} from '../protocol/upstream.ts'
import { envelopeData, intOf, strOf } from '../protocol/fields.ts'
import { isPlainObject } from '../protocol/jsonfile.ts'
import { PROVIDER_IDS } from '../protocol/identity.ts'
import type { AccountCredential } from '../protocol/accounts.ts'

const LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
const COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

export interface ModelDetail {
  id: string
  name: string
  multiplier?: number
  proOnly?: boolean
  freeUntil?: number
  supportsImages?: boolean
  contextWindow: number
  maxTokens: number
  efforts?: string[]
  defaultEffort?: string
  canDisableThinking?: boolean
  samplingParams?: Record<string, number>
}

export interface CatalogSnapshot {
  models: Record<string, unknown>[]
  details: Map<string, ModelDetail>
  source: 'remote' | 'cache' | 'fallback'
  fetchedAt: number
  /** /v3/config 顶层字段名，不打印值 —— 用于 doctor 判断「上游又多给了什么」。 */
  configKeys: string[]
  /** 上游活动/促销摘要（只读展示）。 */
  promos: string[]
}

const FALLBACK: Readonly<Record<Region, readonly { id: string, name: string, contextWindow: number, maxTokens: number }[]>> = {
  cn: [
    { id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1_000_000, maxTokens: 48_000 },
    { id: 'deepseek-v4-pro', name: 'Deepseek-V4-Pro', contextWindow: 1_000_000, maxTokens: 50_000 },
    { id: 'hy3', name: 'Hy3', contextWindow: 192_000, maxTokens: 64_000 },
  ],
  global: [
    { id: 'deepseek-v4.1-flash', name: 'Deepseek-V4.1-Flash', contextWindow: 1_000_000, maxTokens: 128_000 },
    { id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1_000_000, maxTokens: 48_000 },
  ],
}

export function fallbackCatalog(region: Region): CatalogSnapshot {
  return projectConfig({
    models: FALLBACK[region].map(m => ({
      id: m.id, name: m.name, maxInputTokens: m.contextWindow, maxOutputTokens: m.maxTokens,
    })),
  }, region, 'fallback')
}

function multiplierOf(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined
  const match = /x\s*([0-9]*\.?[0-9]+)/iu.exec(value)
  if (match === null) return undefined
  const parsed = Number(match[1])
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
}

function billingRules(config: Record<string, unknown>): { pro: Set<string>, free: Map<string, number>, promos: string[] } {
  const pro = new Set<string>()
  const free = new Map<string, number>()
  const promos: string[] = []
  for (const tier of Array.isArray(config['modelTiers']) ? config['modelTiers'] : []) {
    if (!isPlainObject(tier) || tier['enabled'] !== true) continue
    const badge = tier['badge']
    const label = isPlainObject(badge) ? (badge['labelEn'] ?? badge['label']) : undefined
    if (label === 'Pro Only' && Array.isArray(tier['modelIds'])) {
      for (const id of tier['modelIds']) if (typeof id === 'string') pro.add(id)
      promos.push(`Pro 档：${(tier['modelIds'] as unknown[]).length} 个模型`)
    }
  }
  for (const promo of Array.isArray(config['modelPromotions']) ? config['modelPromotions'] : []) {
    if (!isPlainObject(promo) || promo['enabled'] !== true) continue
    const until = typeof promo['schedule'] === 'object' && promo['schedule'] !== null
      ? Date.parse(String((promo['schedule'] as Record<string, unknown>)['validUntil'] ?? ''))
      : Number.NaN
    const ids = Array.isArray(promo['modelIds']) ? promo['modelIds'].filter((id): id is string => typeof id === 'string') : []
    if (promo['kind'] === 'discount' && Number.isFinite(until) && until > Date.now()) {
      for (const id of ids) free.set(id, Math.min(until, free.get(id) ?? Number.POSITIVE_INFINITY))
    }
    promos.push(`${String(promo['kind'] ?? '活动')}：${ids.length} 个模型${Number.isFinite(until) ? `，至 ${new Date(until).toISOString().slice(0, 10)}` : ''}`)
  }
  return { pro, free, promos }
}

/** 把上游文档投影成 pi 的模型数组 + 展示用细节。绝不把未知字段当 0/true。 */
export function projectConfig(config: Record<string, unknown>, region: Region, source: CatalogSnapshot['source'], domain?: string): CatalogSnapshot {
  const { pro, free, promos } = billingRules(config)
  const available = Array.isArray(config['availableModels']) && config['availableModels'].length > 0
    ? new Set(config['availableModels'] as unknown[])
    : undefined
  const rawModels = Array.isArray(config['models']) ? config['models'] : []
  const cliIds: string[] = []
  for (const agent of Array.isArray(config['agents']) ? config['agents'] : []) {
    if (!isPlainObject(agent) || agent['name'] !== 'cli' || !Array.isArray(agent['models'])) continue
    cliIds.push(...(agent['models'] as unknown[]).filter((id): id is string => typeof id === 'string'))
    break
  }
  const byId = new Map<string, Record<string, unknown>>()
  for (const item of rawModels) if (isPlainObject(item) && typeof item['id'] === 'string') byId.set(item['id'], item)
  const ids = cliIds.length > 0 ? cliIds : [...byId.keys()]

  const models: Record<string, unknown>[] = []
  const details = new Map<string, ModelDetail>()
  for (const id of ids) {
    if (id === 'auto' || id === 'default-model') continue
    const item = byId.get(id)
    if (item === undefined || item['disabled'] === true || item['supportsToolCall'] === false) continue
    if (item['url'] !== undefined || item['apiKey'] !== undefined || item['useCustomProtocol'] === true) continue
    if (available !== undefined && !available.has(id)) continue
    const contextWindow = typeof item['maxInputTokens'] === 'number' ? item['maxInputTokens'] : 0
    const maxTokens = typeof item['maxOutputTokens'] === 'number' ? item['maxOutputTokens'] : 0
    if (contextWindow <= 0 || maxTokens <= 0) continue
    const reasoning = item['reasoning']
    const efforts = isPlainObject(reasoning) && Array.isArray(reasoning['supportedEfforts'])
      ? (reasoning['supportedEfforts'] as unknown[]).filter((e): e is string => typeof e === 'string' && (LEVELS as readonly string[]).includes(e))
      : []
    const defaultEffort = isPlainObject(reasoning) ? strOf(reasoning, 'defaultEffort', 'effort') : undefined
    const canDisable = isPlainObject(reasoning) && typeof reasoning['canDisableThinking'] === 'boolean'
      ? reasoning['canDisableThinking'] as boolean : undefined
    const supportsImages = item['disabledMultimodal'] === true
      ? false
      : typeof item['supportsImages'] === 'boolean' ? item['supportsImages'] as boolean : undefined
    const multiplier = multiplierOf(item['credits'])
    const name = typeof item['name'] === 'string' && item['name'] !== '' ? item['name'] : id
    const thinkingLevelMap = efforts.length > 0 || canDisable !== undefined
      ? Object.fromEntries(LEVELS.map(level => [level, efforts.includes(level) ? level : null]))
      : undefined
    const samplingParams: Record<string, number> = {}
    for (const key of ['temperature', 'top_p']) {
      if (typeof item[key] === 'number') samplingParams[key] = item[key] as number
    }
    models.push({
      id,
      name: multiplier === undefined ? name : `${name} · x${multiplier.toFixed(2)}`,
      provider: PROVIDER_IDS[region],
      api: 'openai-completions',
      baseUrl: chatBaseFor(region, domain),
      reasoning: efforts.length > 0 || defaultEffort !== undefined,
      input: supportsImages === true ? ['text', 'image'] : ['text'],
      cost: { ...COST },
      contextWindow,
      maxTokens,
      ...(thinkingLevelMap === undefined ? {} : { thinkingLevelMap }),
      ...(Object.keys(samplingParams).length > 0 ? { samplingParams } : {}),
      compat: {
        supportsDeveloperRole: false,
        supportsReasoningEffort: efforts.length > 0,
        maxTokensField: 'max_tokens',
        supportsStore: false,
      },
    })
    details.set(id, {
      id, name, contextWindow, maxTokens,
      ...(multiplier === undefined ? {} : { multiplier }),
      ...(pro.has(id) ? { proOnly: true } : {}),
      ...(free.has(id) ? { freeUntil: free.get(id) } : {}),
      ...(supportsImages === undefined ? {} : { supportsImages }),
      ...(efforts.length > 0 ? { efforts } : {}),
      ...(defaultEffort === undefined ? {} : { defaultEffort }),
      ...(canDisable === undefined ? {} : { canDisableThinking: canDisable }),
      ...(Object.keys(samplingParams).length > 0 ? { samplingParams } : {}),
    })
  }
  return {
    models, details, source, fetchedAt: Date.now(),
    configKeys: Object.keys(config),
    promos,
  }
}

/** pi 的 openai-completions 会在 baseUrl 后追加 /chat/completions，所以这里必须带 /v2；
 * 国际版还要跟凭据签发域（workbuddy.ai / codebuddy.ai），否则网关会以 HTML 401 拒绝。 */
function chatBaseFor(region: Region, domain?: string): string {
  return region === 'cn' ? 'https://copilot.tencent.com/v2' : `${globalBase(domain ?? '')}/v2`
}

/** pi 的 persist/stored 形状是 { models: [pi-ai Model], checkedAt }，不是 /v3/config 文档。 */
export function snapshotFromStored(stored: Record<string, unknown>, region: Region): CatalogSnapshot {
  const raw = Array.isArray(stored['models']) ? stored['models'] as Record<string, unknown>[] : []
  const models = raw.filter(m => typeof m === 'object' && m !== null)
  const details = new Map<string, ModelDetail>()
  for (const model of models) {
    const id = model['id']
    if (typeof id !== 'string') continue
    const name = typeof model['name'] === 'string' ? model['name'] : id
    const multiplier = /· x(\d+(?:\.\d+)?)$/u.exec(name)?.[1]
    details.set(id, {
      id, name,
      contextWindow: typeof model['contextWindow'] === 'number' ? model['contextWindow'] as number : 0,
      maxTokens: typeof model['maxTokens'] === 'number' ? model['maxTokens'] as number : 0,
      ...(multiplier === undefined ? {} : { multiplier: Number(multiplier) }),
    })
  }
  return {
    models, details, source: 'cache',
    fetchedAt: typeof stored['checkedAt'] === 'number' ? stored['checkedAt'] as number : Date.now(),
    configKeys: [], promos: [],
  }
}

async function readConfig(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text()
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error(`/v3/config 返回了非 JSON（http ${response.status}）：${text.slice(0, 160)}`)
  }
  if (!isPlainObject(parsed)) throw new Error('/v3/config 返回了意外文档')
  const code = intOf(parsed, 'code')
  if (!response.ok || (code !== undefined && code !== 0)) {
    throw new Error(`/v3/config 失败（http ${response.status}, code ${code ?? '-'}）`)
  }
  const data = envelopeData(parsed)
  return data['models'] !== undefined || data['agents'] !== undefined ? data : { ...data, models: data['models'] ?? [] }
}

/** 拉上游目录；国内版失败时回落旧端点（与 hub 的降级口径一致）。 */
export async function fetchConfig(credential: AccountCredential, region: Region, signal?: AbortSignal): Promise<CatalogSnapshot> {
  const base = chatBase(credential)
  const headers: Record<string, string> = {
    'Authorization': `Bearer ${credential.accessToken}`,
    'Accept': 'application/json',
    'Origin': originReferer(credential),
    'Referer': `${originReferer(credential)}/`,
    'User-Agent': PRODUCT_UA,
  }
  // 上层 signal（可能是长生命周期的 session signal）不能取消目录请求自带的 20s 上限。
  const timeout = signal === undefined
    ? AbortSignal.timeout(20_000)
    : AbortSignal.any([signal, AbortSignal.timeout(20_000)])
  const read = async (path: string): Promise<CatalogSnapshot> =>
    projectConfig(await readConfig(await fetch(`${base}${path}`, { headers, signal: timeout })), region, 'remote', credential.domain)
  try {
    return await read(GLOBAL_CONFIG_PATH)
  } catch (error) {
    if (region === 'global') throw error
    return await read(MODELS_CATALOG_PATH)
  }
}
