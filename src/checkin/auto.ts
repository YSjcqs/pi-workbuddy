/**
 * 启动自动签到：**session_start 驱动，不需要命令，也不需要系统定时器**。
 *
 * 纪律（对应设计 D3）：
 *   · 三层幂等：本地北京日记录 → 上游只读活动状态 → 业务码 1001/1002/1003；
 *   · 不阻塞会话启动（fire-and-forget），不弹交互，失败不刷屏；
 *   · 并发 3，整批 60s 上限，单请求 20s（checkin.ts 的 billingPost）；
 *   · session_shutdown / ctx.signal 取消，timer 清理；
 *   · 会话内按北京时间 00:05 轻量补签，跨零点后也能自动签。
 */

import { listAccounts, readRecords, recordKey, type Account } from '../protocol/accounts.ts'
import { beijingDay, nextBeijingMidnight } from '../protocol/time.ts'
import { accountsPendingToday, runMany, summarize, totalCredit, totalBalance, type RunOneResult } from '../protocol/runner.ts'
import { isActive } from '../protocol/identity.ts'
import { displayContext, resolveMaskLevel } from '../protocol/mask.ts'
import type { Config } from '../config.ts'

export interface AutoSignUi {
  notify(message: string, type?: 'info' | 'warning' | 'error'): void
  setStatus?(key: string, text: string | undefined): void
}

export interface AutoSignState {
  running: boolean
  lastRunAt?: number
  lastDay?: string
  lastSummary?: string
  pending: number
  failures: number
}

const BATCH_TIMEOUT_MS = 60_000
const RECHECK_OFFSET_MS = 5 * 60_000

export class AutoSignScheduler {
  private timer: ReturnType<typeof setTimeout> | undefined
  private controller: AbortController | undefined
  private generation = 0
  private run: Promise<void> | undefined
  readonly state: AutoSignState = { running: false, pending: 0, failures: 0 }

  constructor(
    private readonly config: Config,
    private readonly ui: AutoSignUi,
    private readonly onResult?: (results: readonly RunOneResult[]) => void,
  ) {}

  /** session_start：立即异步跑一次，并挂跨日补签 timer。 */
  start(signal?: AbortSignal): void {
    if (!this.config.checkinAuto) return
    this.stop() // 复位上一代，避免旧批把 running 闩死
    this.generation += 1
    const generation = this.generation
    this.controller = new AbortController()
    if (signal !== undefined) signal.addEventListener('abort', () => this.controller?.abort(signal.reason), { once: true })
    this.run = this.runOnce(this.controller.signal, generation)
    void this.run
    this.scheduleRecheck(generation)
  }

  /** 等待当前这一批签到跑完（测试与需要确定结论的调用方用）。 */
  whenIdle(): Promise<void> { return this.run ?? Promise.resolve() }

  /** session_shutdown：取消在途请求与 timer，不留后台资源。 */
  stop(): void {
    this.generation += 1
    this.controller?.abort(new Error('会话结束'))
    this.controller = undefined
    this.state.running = false
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
  }

  private scheduleRecheck(generation: number): void {
    if (!this.config.checkinDailyRecheck) return
    if (this.timer !== undefined) clearTimeout(this.timer)
    const delay = Math.max(1000, nextBeijingMidnight() + RECHECK_OFFSET_MS - Date.now())
    this.timer = setTimeout(() => {
      if (generation !== this.generation) return
      this.run = this.runOnce(this.controller?.signal, generation)
      void this.run
      this.scheduleRecheck(generation)
    }, delay)
    ;(this.timer as unknown as { unref?: () => void }).unref?.()
  }

  /** 只挑今天还没结论的号；全部已签时零网络请求。 */
  private pendingAccounts(signal?: AbortSignal): Account[] {
    if (signal?.aborted === true) return []
    const all = listAccounts()
    const pending = accountsPendingToday(all)
    return this.config.checkinScope === 'active' ? pending.filter(a => isActive(a)) : pending
  }

  async runOnce(signal?: AbortSignal, generation = this.generation): Promise<void> {
    if (generation !== this.generation) return
    if (this.state.running) return this.run
    const accounts = this.pendingAccounts(signal)
    this.state.pending = accounts.length
    if (accounts.length === 0) {
      this.state.lastDay = beijingDay()
      this.state.lastSummary = '今日已签，无待签账号'
      return
    }
    this.state.running = true
    const batch = AbortSignal.timeout(BATCH_TIMEOUT_MS)
    const combined = signal === undefined ? batch : AbortSignal.any([signal, batch])
    try {
      const results = await runMany(accounts, { concurrency: 3, signal: combined })
      if (generation !== this.generation) return
      this.onResult?.(results)
      this.report(results)
    } catch (error) {
      if (generation !== this.generation) return
      console.warn('[workbuddy-proxy] 自动签到异常：', error instanceof Error ? error.message : error)
    } finally {
      // 旧批（/reload 或连续 session_start）不能改新批的状态。
      if (generation === this.generation) {
        this.state.running = false
        this.state.lastRunAt = Date.now()
        this.state.lastDay = beijingDay()
        this.state.pending = this.pendingAccounts().length
      }
    }
  }

  private report(results: readonly RunOneResult[]): void {
    const ui = displayContext(resolveMaskLevel(), listAccounts())
    const gained = totalCredit(results)
    const balance = totalBalance(results)
    const bad = results.filter(r => r.outcome === 'failed' || r.outcome === 'expired')
    this.state.failures = bad.length
    const lines = [
      `自动签到：${summarize(results)}${gained > 0 ? `，合计 +${gained} 积分` : ''}`,
      ...(balance.accounts > 0 ? [`当前可用积分：${balance.total}（${balance.accounts}/${balance.known} 个账号读到余额）`] : []),
      ...bad.map(r => `  ⚠ ${ui.name(r.account)}：${ui.scrub(r.message)}`),
    ]
    this.state.lastSummary = lines[0]
    if (!this.config.checkinQuiet) this.ui.notify(lines.join('\n'), bad.length > 0 ? 'warning' : 'info')
  }

  /** 给 footer / status 的一句话。 */
  summary(): string {
    const records = readRecords()
    const day = beijingDay()
    const today = listAccounts().filter(a => records[recordKey(a.region, a.id)]?.day === day)
    return `签到 ${today.length}/${listAccounts().length}${this.state.running ? '（进行中）' : ''}`
  }
}
