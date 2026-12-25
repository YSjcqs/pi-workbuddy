/**
 * 账号 ↔ pi 的 provider 槽位。
 *
 * 与 pi-workbuddy-hub/switch.ts 的差别：native Provider 的凭据由 pi 自己管理，
 * 不存在「provider 刷新副本 + 进程内凭据缓存」，所以切号只需两步：
 *   ① 写 auth.json 对应槽位（备份、只改自己的键）
 *   ② 让 modelRegistry 刷新一次该 provider 的内存快照（allowNetwork:false）
 * 不再需要写 vault / 刷新副本 / invalidateCredentialCache 的 hack。
 */

import { join } from 'node:path'
import { piAgentDir, type Account, type AccountCredential } from './accounts.ts'
import { readJsonObject, writeJsonAtomic } from './jsonfile.ts'
import { regionOf, type Region } from './upstream.ts'

/** provider id：沿用既有习惯，国内在前。 */
export const PROVIDER_IDS: Readonly<Record<Region, string>> = {
  cn: 'workbuddy',
  global: 'workbuddy-global',
}

export const PROVIDER_NAMES: Readonly<Record<Region, string>> = {
  cn: 'WorkBuddy (CN)',
  global: 'WorkBuddy AI (Global)',
}

export function providerIdFor(account: Pick<Account, 'domain'>): string {
  return PROVIDER_IDS[regionOf(account.domain)]
}

function authFilePath(): string {
  return join(piAgentDir(), 'auth.json')
}

export function activeUidFor(providerId: string): string | undefined {
  const slot = readJsonObject(authFilePath())[providerId]
  if (typeof slot !== 'object' || slot === null) return undefined
  const uid = (slot as Record<string, unknown>)['uid']
  return typeof uid === 'string' ? uid : undefined
}

export function isActive(account: Account): boolean {
  return activeUidFor(providerIdFor(account)) === account.uid
}

/** pi 存在 auth.json 里的 OAuth 凭据（字段与 pi 自己写的一致）。 */
export interface OAuthSlot {
  type: string
  access?: string
  refresh?: string
  expires?: number
  domain?: string
  uid?: string
}

export function readSlot(providerId: string): OAuthSlot | undefined {
  const slot = readJsonObject(authFilePath())[providerId]
  return typeof slot === 'object' && slot !== null && !Array.isArray(slot)
    ? slot as OAuthSlot
    : undefined
}

/** 把槽位转成账号层用的凭据形状；只用于读，不回写。 */
export function slotToCredential(slot: OAuthSlot): AccountCredential | undefined {
  if (typeof slot.access !== 'string' || slot.access === '') return undefined
  return {
    accessToken: slot.access,
    refreshToken: typeof slot.refresh === 'string' ? slot.refresh : '',
    expiresAtMs: typeof slot.expires === 'number' ? slot.expires : 0,
    domain: typeof slot.domain === 'string' ? slot.domain : '',
    uid: typeof slot.uid === 'string' ? slot.uid : '',
  }
}

/** pi 自己的 OAuth 凭据形状，不多塞字段。 */
export function slotFor(account: Account): Record<string, unknown> {
  return {
    type: 'oauth',
    access: account.accessToken,
    refresh: account.refreshToken,
    expires: account.expiresAtMs,
    domain: account.domain,
    uid: account.uid,
  }
}

/** 由 session_start 注入，让所有切号入口共用同一个 registry 快照刷新。 */
let registryRefresher: ((providerId: string) => void) | undefined

export function setRegistryRefresher(fn: ((providerId: string) => void) | undefined): void {
  registryRefresher = fn
}

/** 尽力刷新内存快照；旧版 pi 没这个入口就算了，/model 打开时会自己读盘。 */
function refreshSnapshot(raw: unknown, providerId: string): void {
  registryRefresher?.(providerId)
  try {
    const registry = (raw as { modelRegistry?: { refresh?: (o?: unknown) => Promise<unknown> } } | null | undefined)?.modelRegistry
    if (typeof registry?.refresh !== 'function') return
    void Promise.resolve(registry.refresh({ providers: [providerId], allowNetwork: false })).catch(() => {})
  } catch {
    /* 尽力而为 */
  }
}

export interface ActivateResult {
  ok: boolean
  account: Account
  providerId: string
  message: string
  backupPath?: string
}

/** 把一个账号设为该区域 provider 的当前号。 */
export async function activateAccount(account: Account, raw?: unknown): Promise<ActivateResult> {
  const providerId = providerIdFor(account)
  const base = { account, providerId }
  try {
    const backupPath = writeJsonAtomic(
      authFilePath(),
      { ...readJsonObject<Record<string, unknown>>(authFilePath()), [providerId]: slotFor(account) },
      { backup: true },
    )
    refreshSnapshot(raw, providerId)
    return {
      ...base,
      ok: true,
      ...(backupPath === undefined ? {} : { backupPath }),
      message: `已设为 ${providerId} 的当前账号`,
    }
  } catch (error) {
    return { ...base, ok: false, message: `写入 auth.json 失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

export function verifyActive(account: Account): boolean {
  return activeUidFor(providerIdFor(account)) === account.uid
}

/** 删除指定区域的 auth.json 槽位（/workbuddy logout）。 */
export function clearAuthSlot(providerId: string): boolean {
  try {
    const file = readJsonObject(authFilePath())
    if (file[providerId] === undefined) return false
    delete file[providerId]
    writeJsonAtomic(authFilePath(), file, { backup: true })
    refreshSnapshot(undefined, providerId)
    return true
  } catch {
    return false
  }
}
