/** 常驻信息面：诊断记录 + footer 状态（pi 1.5.2 的 ctx.ui.setStatus）。 */

import { join } from 'node:path'
import { listAccounts, recordKey, readRecords, workbuddyDataDir } from '../protocol/accounts.ts'
import { readJsonObject, writeJsonQuietly } from '../protocol/jsonfile.ts'
import { beijingDay } from '../protocol/time.ts'
import { isAvailable, faultSummary } from '../protocol/failover.ts'
import { fetchCreditBalanceLookup, fetchStatus, type CreditLookup } from '../protocol/checkin.ts'
import { displayContext, resolveMaskLevel, scrubSecrets } from '../protocol/mask.ts'
import { PROVIDER_IDS } from '../protocol/identity.ts'
import type { SessionNote } from '../session.ts'
import type { Config } from '../config.ts'
import type { AutoSignScheduler } from '../checkin/auto.ts'
import type { ProviderBundle } from '../provider/provider.ts'

const NOTES_PATH = () => join(workbuddyDataDir(), 'proxy-diagnostics.json')
const MAX_NOTES = 200
const BALANCE_TTL_MS = 60_000

/** 落盘前一律按 mask 档脱敏；full 档（TUI 默认）在这里不生效，避免原文进文件。 */
function sanitize(text: string): string {
  return displayContext('mask', listAccounts()).scrub(scrubSecrets(String(text))).slice(0, 400)
}

export class Diagnostics {
  private notes: SessionNote[] = []

  constructor() {
    const saved = readJsonObject(NOTES_PATH())['notes']
    if (Array.isArray(saved)) {
      this.notes = (saved.slice(-MAX_NOTES) as SessionNote[])
        .map(n => ({ ...n, text: sanitize(String(n.text ?? '')) }))
    }
  }

  note(entry: SessionNote): void {
    this.notes.push({ ...entry, text: sanitize(entry.text) })
    if (this.notes.length > MAX_NOTES) this.notes = this.notes.slice(-MAX_NOTES)
    writeJsonQuietly(NOTES_PATH(), { notes: this.notes })
  }

  recent(count = 20): SessionNote[] {
    return this.notes.slice(-count).reverse().map(n => ({ ...n, text: sanitize(n.text) }))
  }
  clear(): void { this.notes = []; writeJsonQuietly(NOTES_PATH(), { notes: [] }) }
}

export interface StatusHub {
  refresh(ctx: { ui?: { setStatus?: (key: string, text: string | undefined) => void } }, force?: boolean): Promise<void>
  text(): string
  balances(): Map<string, number>
  coolingCount(): number
}

export function createStatusHub(
  config: Config,
  diagnostics: Diagnostics,
  scheduler: AutoSignScheduler,
  bundles: Record<'cn' | 'global', ProviderBundle>,
  activeModel: () => { provider?: string, id?: string } | undefined,
): StatusHub {
  const balances = new Map<string, number>()
  let lastBalanceAt = 0
  let streakDays: number | undefined

  const text = (): string => {
    const accounts = listAccounts()
    const ui = displayContext(resolveMaskLevel(), accounts)
    const model = activeModel()
    const detail = model?.provider === PROVIDER_IDS.cn ? bundles.cn.detail(model.id ?? '')
      : model?.provider === PROVIDER_IDS.global ? bundles.global.detail(model.id ?? '') : undefined
    const total = [...balances.values()].reduce((sum, value) => sum + value, 0)
    const cooling = accounts.filter(a => !isAvailable(a).ok).length
    const parts = [
      `WB · ${accounts.length}号`,
      ...(balances.size > 0 ? [`积分 ${Math.round(total * 100) / 100}（${balances.size}/${accounts.length}）`] : []),
      model?.id ? `模型 ${model.id}${detail?.multiplier === undefined ? '' : ` x${detail.multiplier.toFixed(2)}`}` : '',
      scheduler.summary(),
      ...(streakDays === undefined ? [] : [`连签 ${streakDays} 天`]),
      ...(cooling > 0 ? [`冷却 ${cooling}`] : []),
    ].filter(part => part !== '')
    return parts.join(' · ')
  }

  const refresh = async (ctx: { ui?: { setStatus?: (key: string, text: string | undefined) => void } }, force = false): Promise<void> => {
    if (!config.status) return
    if (force || Date.now() - lastBalanceAt > BALANCE_TTL_MS) {
      lastBalanceAt = Date.now()
      const accounts = listAccounts()
      const lookups = await Promise.all(accounts.map(a =>
        fetchCreditBalanceLookup(a, AbortSignal.timeout(20_000)).catch((): CreditLookup => ({ reason: '查询异常' }))))
      if (accounts.length > 0) {
        const status = await fetchStatus(accounts[0]).catch(() => undefined)
        streakDays = status?.streakDays
      }
      balances.clear()
      accounts.forEach((account, index) => {
        const value = lookups[index]?.balance?.remaining
        if (value !== undefined) balances.set(recordKey(account.region, account.id), value)
      })
      if (lookups.some(l => l.reason !== undefined)) {
        diagnostics.note({ at: Date.now(), kind: 'balance', text: `余额未读到：${lookups.filter(l => l.reason !== undefined).map(l => l.reason).join('；')}` })
      }
    }
    // print/RPC 模式或会话已销毁时 setStatus 可能抛；footer 是尽力而为，不能带崩进程。
    try { ctx.ui?.setStatus?.('workbuddy', text()) } catch { /* 尽力而为 */ }
  }

  return {
    refresh,
    text,
    balances: () => balances,
    coolingCount: () => listAccounts().filter(a => !isAvailable(a).ok).length,
  } as StatusHub & { balances(): Map<string, number> }
}

/** doctor / status 用的当日签到摘要，不含凭据。 */
export function checkinSummary(): string {
  const accounts = listAccounts()
  const records = readRecords()
  const day = beijingDay()
  const ui = displayContext('mask', accounts)
  const lines = accounts.map(a => {
    const record = records[recordKey(a.region, a.id)]
    return `  ${ui.name(a)}：${record?.day === day ? `${record.outcome}${record.credit === undefined ? '' : ` +${record.credit}`}` : '无记录'}`
  })
  const faults = faultSummary(accounts)
  return [...lines, ...(faults.length > 0 ? ['', '  冷却/故障：', ...faults.map(f => `    ${ui.scrub(scrubSecrets(f))}`)] : [])].join('\n')
}
