/** 故障 → 判定 → 换号（复用 hub 已验证的分级规则，简化接线）。 */

import {
  classifyError, clearFault, isAvailable, pickNextAccount, recordFault,
  RATE_LIMITED_COOLDOWN_MS, type FaultVerdict,
} from '../protocol/failover.ts'
import { BillingError, refreshCredential } from '../protocol/checkin.ts'
import { listAccounts, saveAccount, type Account } from '../protocol/accounts.ts'
import { activateAccount, isActive, PROVIDER_IDS } from '../protocol/identity.ts'
import { displayContext, resolveMaskLevel } from '../protocol/mask.ts'
import type { Diagnostics } from '../info/status.ts'

export interface FaultDeps {
  autoFailover: { value: boolean }
  notify(message: string, type?: 'info' | 'warning' | 'error'): void
  diagnostics: Diagnostics
}

export interface FaultHandler {
  onFault(providerId: string, input: { status?: number, code?: number, message?: string }): Promise<void>
  onSuccess(providerId: string): void
  preSwitch(providerId: string): Promise<void>
}

function accountOf(providerId: string): Account | undefined {
  return listAccounts().find(a => PROVIDER_IDS[a.region] === providerId && isActive(a))
}

async function heal(account: Account): Promise<'healed' | 'revoked' | 'unknown'> {
  try {
    const renewed = await refreshCredential(account)
    if (renewed === undefined) return 'unknown'
    saveAccount(renewed, account.source)
    clearFault(account)
    return 'healed'
  } catch (error) {
    return error instanceof BillingError && error.unauthorized ? 'revoked' : 'unknown'
  }
}

export function createFaultHandler(deps: FaultDeps): FaultHandler {
  let lastSwitch: { toId: string, at: number } | undefined

  const onFault = async (providerId: string, input: { status?: number, message?: string }): Promise<void> => {
    // 扩展自己的本地错误不是上游故障，不该记账/换号/弹「网络错误」。
    if (/非信任端点|拒绝把 WorkBuddy 凭据|没有可用凭据/u.test(input.message ?? '')) return
    const account = accountOf(providerId)
    if (account === undefined) return
    // 去重必须在记账/heal 之前：响应后 hook 与消息结束 hook 会重复报同一次失败，
    // 若先记账，会以「刚切过去的新号」身份污染新号的 strikes。
    if (lastSwitch !== undefined && Date.now() - lastSwitch.at < 30_000 && account.id === lastSwitch.toId) return
    const verdict = classifyError(input)
    if (verdict === undefined) return
    const ui = displayContext(resolveMaskLevel(), listAccounts())
    deps.diagnostics.note({ at: Date.now(), kind: 'fault', provider: providerId, text: `${verdict.kind}: ${verdict.detail}` })

    let effective: FaultVerdict | undefined = verdict
    if (verdict.kind === 'revoked') {
      const healed = await heal(account)
      if (healed === 'healed') {
        deps.notify(`🔑 ${ui.name(account)}：401 但 refreshToken 续期成功，号已救回。`, 'info')
        effective = undefined
      } else if (healed === 'unknown') {
        effective = {
          kind: 'rate-limited', switchAccount: true, cooldownMs: RATE_LIMITED_COOLDOWN_MS,
          detail: `401 但续期接口无应答，先冷却观察：${verdict.detail}`,
        }
      }
    }
    if (effective !== undefined) recordFault(account, effective)
    const active = effective ?? verdict
    if (!active.switchAccount || !deps.autoFailover.value) {
      deps.notify(`⚠ ${ui.name(account)}：${active.detail}`, 'warning')
      return
    }
    const next = pickNextAccount(listAccounts(), { from: account, sameProvider: true })
    if (next === undefined) {
      deps.notify(`⚠ ${ui.name(account)}：${active.detail}\n${providerId} 上没有可用备用号（/workbuddy failover）。`, 'error')
      return
    }
    const result = await activateAccount(next)
    if (!result.ok) { deps.notify(`自动换号失败：${result.message}`, 'error'); return }
    lastSwitch = { toId: next.id, at: Date.now() }
    deps.notify(`🔀 ${ui.name(account)} → ${ui.name(next)}\n  ${active.detail}\n  下一个请求会用新账号发出。`, 'info')
  }

  const onSuccess = (providerId: string): void => {
    const account = accountOf(providerId)
    if (account !== undefined) clearFault(account)
  }

  const preSwitch = async (providerId: string): Promise<void> => {
    const account = accountOf(providerId)
    if (account === undefined || isAvailable(account).ok) return
    const next = pickNextAccount(listAccounts(), { from: account, sameProvider: true })
    if (next === undefined) return
    const result = await activateAccount(next)
    if (result.ok) {
      deps.notify(`🔀 请求前自动换号 → ${displayContext(resolveMaskLevel(), listAccounts()).name(next)}`, 'info')
    }
  }

  return { onFault, onSuccess, preSwitch }
}
