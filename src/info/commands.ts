/** /workbuddy 命令族：信息补齐的主要出口（footer 之外的第二通道）。 */

import { join } from 'node:path'
import {
  findAccounts, hasStableIdentity, listAccounts, parseCredentialDocument, piAgentDir,
  readDesktopAccount, readRecords, recordKey, removeBookAccount, saveBookAccount,
  type Account,
} from '../protocol/accounts.ts'
import { describeAtRestKey, describeAtRestKeyDiagnostics } from '../protocol/at-rest.ts'
import { readJsonObject } from '../protocol/jsonfile.ts'
import { beijingDay, daysLeftOf } from '../protocol/time.ts'
import { displayContext, resolveMaskLevel, scrubSecrets } from '../protocol/mask.ts'
import { doctorBlock, outcomeText, regionLabel, sourceLabel, type Row } from '../protocol/view.ts'
import { fetchCreditBalanceLookup, fetchStatus, type CreditLookup } from '../protocol/checkin.ts'
import { accountsPendingToday, runMany, summarize, totalCredit } from '../protocol/runner.ts'
import { clearFault, faultSummary, isAvailable, resetFaults } from '../protocol/failover.ts'
import { forgetLogin, oauthPoll, oauthStart, regionOfOAuthAccount } from '../protocol/oauth.ts'
import { openLoginUrl } from '../browser.ts'
import { activateAccount, activeUidFor, isActive, PROVIDER_IDS } from '../protocol/identity.ts'
import { checkinSummary, type Diagnostics, type StatusHub } from './status.ts'
import type { ProviderBundle } from '../provider/provider.ts'
import type { AutoSignScheduler } from '../checkin/auto.ts'
import type { Config } from '../config.ts'

export interface CommandUi {
  notify(message: string, type?: 'info' | 'warning' | 'error'): void
  select(title: string, options: string[]): Promise<string | undefined>
  confirm(title: string, message: string): Promise<boolean>
  input(title: string, placeholder?: string): Promise<string | undefined>
}

export interface CommandDeps {
  config: Config
  diagnostics: Diagnostics
  scheduler: AutoSignScheduler
  statusHub: StatusHub
  bundles: Record<'cn' | 'global', ProviderBundle>
  autoFailover: { value: boolean }
  activeModel: () => { provider?: string, id?: string } | undefined
  reload?: () => void | Promise<void>
  /** 会话级 UI，供后台登录在命令 handler 返回后继续通知/更新 footer。 */
  notify?: (message: string, type?: 'info' | 'warning' | 'error') => void
  setStatus?: (key: string, text: string | undefined) => void
}

const SUBCOMMANDS = [
  'status', 'sign', 'use', 'failover', 'model', 'credits', 'doctor', 'key',
  'log', 'refresh', 'logout', 'auto', 'add', 'rm', 'sync', 'login',
] as const

export function completions(prefix: string): { value: string, label: string }[] | null {
  const items = SUBCOMMANDS.filter(s => s.startsWith(prefix)).map(s => ({ value: s, label: s }))
  return items.length > 0 ? items : null
}

function slotState(providerId: string): 'ready' | 'missing' | 'invalid' {
  const slot = readJsonObject(join(piAgentDir(), 'auth.json'))[providerId]
  if (slot === undefined) return 'missing'
  if (typeof slot !== 'object' || slot === null || Array.isArray(slot)) return 'invalid'
  const raw = slot as Record<string, unknown>
  return typeof raw['access'] === 'string' && raw['access'] !== '' ? 'ready' : 'invalid'
}

function expiryText(account: Account): string {
  const days = daysLeftOf(account.expiresAtMs)
  return days === undefined ? '到期未知' : days < 0 ? `已过期 ${Math.abs(days).toFixed(1)} 天` : `剩 ${days.toFixed(1)} 天`
}

function rowOf(account: Account, ui: ReturnType<typeof displayContext>, balance?: number): Row {
  const availability = isAvailable(account)
  const records = readRecords()
  const record = records[recordKey(account.region, account.id)]
  return {
    mark: isActive(account) ? '◉' : ' ',
    name: ui.name(account),
    region: regionLabel(account.region),
    expiry: expiryText(account),
    credit: balance === undefined ? '未知' : String(balance),
    today: record === undefined ? '无记录'
      : `${record.day === beijingDay() ? '今日' : record.day} ${outcomeText(record.outcome)}${record.credit === undefined ? '' : ` +${record.credit}`}`,
    status: availability.ok ? '' : availability.reason ?? '不可用',
    details: [],
  }
}

async function mapLimited<T, R>(items: readonly T[], fn: (item: T, signal: AbortSignal) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let cursor = 0
  const signal = AbortSignal.timeout(60_000)
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor++
      if (index >= items.length) return
      out[index] = await fn(items[index], signal)
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, Math.max(1, items.length)) }, () => worker()))
  return out
}

async function balancesOf(accounts: readonly Account[]): Promise<{
  balances: Map<string, number>, reasons: string[], lookups: (CreditLookup | undefined)[]
}> {
  const balances = new Map<string, number>()
  const reasons: string[] = []
  const lookups = await mapLimited(accounts, (a, signal) =>
    fetchCreditBalanceLookup(a, signal).catch(() => ({ reason: '查询异常' }))) as CreditLookup[]
  accounts.forEach((account, index) => {
    const value = lookups[index]?.balance?.remaining
    if (value !== undefined) balances.set(recordKey(account.region, account.id), value)
    else reasons.push(lookups[index]?.reason ?? '未知原因')
  })
  return { balances, reasons, lookups }
}

/** 签到活动明细（只读状态接口），不再只报一个余额总数。 */
async function activityLines(accounts: readonly Account[]): Promise<string[]> {
  const ui = displayContext(resolveMaskLevel(), accounts)
  const statuses = await mapLimited(accounts, (a, signal) => fetchStatus(a, signal).catch(() => undefined))
  const out: string[] = []
  statuses.forEach((status, index) => {
    if (status === undefined) return
    // 今日分只有「已签且上游给了 todayCredit」才能报，每日额度不是已领积分。
    const today = status.todayCheckedIn && status.todayCredit !== undefined
      ? `今日 +${status.todayCredit}` : (status.todayCheckedIn ? '今日已签' : '今日未签')
    const parts = [
      ui.scrub((status.activityName ?? '未命名活动').slice(0, 80)),
      `连签 ${status.streakDays ?? '未知'} 天`,
      today,
      `累计 ${status.totalCredits ?? '未知'}`,
      `本周 ${status.weekCheckinDays ?? '未知'} 天`,
      `每日额度 ${status.dailyCredit ?? '未知'}`,
    ]
    out.push(`  ${ui.name(accounts[index])}：${parts.join(' · ')}`)
  })
  return out
}

/** 逐条资源包明细（剩余 + 上游给的到期值），最多 4 条。 */
function packageLines(lookups: readonly (CreditLookup | undefined)[], accounts: readonly Account[]): string[] {
  const ui = displayContext(resolveMaskLevel(), accounts)
  const out: string[] = []
  lookups.forEach((lookup, index) => {
    const items = lookup?.balance?.items ?? []
    if (items.length === 0) return
    out.push(`  ${ui.name(accounts[index])} 资源包 ${items.length} 个：`)
    for (const item of items.slice(0, 4)) {
      out.push(`    ${item.remaining}${item.expiresAt === undefined ? '' : ` · 到期 ${ui.scrub(String(item.expiresAt).slice(0, 60))}`}${item.capacityType === undefined ? '' : ` · 类型 ${item.capacityType}`}`)
    }
    if (items.length > 4) out.push(`    +${items.length - 4} 个更多`)
  })
  return out
}

async function showStatus(ctx: CommandUi, deps: CommandDeps): Promise<void> {
  const accounts = listAccounts()
  if (accounts.length === 0) { ctx.notify('没有发现账号。/workbuddy add 导入桌面端凭据，或 /login 扫码。', 'warning'); return }
  const ui = displayContext(resolveMaskLevel(), accounts)
  const { balances, reasons, lookups } = await balancesOf(accounts)
  const activity = await activityLines(accounts)
  const packages = packageLines(lookups, accounts)
  const total = [...balances.values()].reduce((s, v) => s + v, 0)
  const lines = [
    `WorkBuddy 自研扩展 · ${beijingDay()}（北京时区）`,
    '',
    '    ' + ['账号', '区域', 'token', '积分', '今日', '状态'].join(' / '),
    ...accounts.map(a => {
      const row = rowOf(a, ui, balances.get(recordKey(a.region, a.id)))
      return `  ${row.mark} ${row.name} · ${row.region} · ${row.expiry} · ${row.credit} · ${row.today}${row.status === '' ? '' : ` · ⚠ ${row.status}`}`
    }),
    '',
    ...(balances.size === 0
      ? ['  积分合计：未知（余额接口没有应答）', ...(reasons.length > 0 ? [`  余额没读到：${[...new Set(reasons)].join('；')}`] : [])]
      : [`  积分合计：${total.toFixed(2)}（${balances.size}/${accounts.length} 个账号读到余额）`]),
    ...(activity.length > 0 ? ['', '  签到活动：', ...activity] : []),
    ...(packages.length > 0 ? ['  资源包明细：', ...packages] : []),
    '',
    `  模型目录：国内 ${deps.bundles.cn.catalog().models.length} 个（${deps.bundles.cn.catalog().source}）/ 国际 ${deps.bundles.global.catalog().models.length} 个`,
    `  上游 /v3/config 顶层字段：${deps.bundles.cn.catalog().configKeys.join(', ') || '(未拉取)'}`,
    ...(deps.bundles.cn.catalog().promos.length > 0 ? [`  活动/促销：${deps.bundles.cn.catalog().promos.join('；')}`] : []),
    '',
    `  自动签到：${deps.config.checkinAuto ? '开启（启动即触发）' : '关闭'} · ${deps.scheduler.summary()} · ${deps.scheduler.state.lastSummary ?? ''}`,
    `  footer：${deps.statusHub.text()}`,
    '',
    '  ◉ = pi 当前使用的 provider 账号；积分 = 钱包可用余额（与签到活动累计分口径）',
    '  扫码登录：/workbuddy login [cn|global]，或 /workbuddy add → 扫码登录（国内版/国际版）',
  ]
  ctx.notify(lines.join('\n'), 'info')
}

async function showModel(ctx: CommandUi, deps: CommandDeps, target: string): Promise<void> {
  const cn = deps.bundles.cn
  const global = deps.bundles.global
  const all = [...cn.catalog().details.values(), ...global.catalog().details.values()]
  if (target !== '' && !/^[\w./:-]+$/u.test(target)) { ctx.notify('模型名只支持字母、数字与 . / : - _', 'warning'); return }
  const filtered = target === '' ? all : all.filter(d => d.id.includes(target))
  const detail = target === '' ? undefined : (cn.detail(target) ?? global.detail(target))
  if (detail === undefined) {
    const shown = filtered.slice(0, 60)
    ctx.notify([
      `模型 ${filtered.length} 个${target === '' ? '' : `（匹配 "${target}"）`}（/workbuddy model <id> 看详情）`,
      ...shown.map(d => `  ${d.id} · x${d.multiplier ?? '?'}${d.proOnly ? ' · Pro' : ''}${d.freeUntil ? ` · 免费至 ${new Date(d.freeUntil).toISOString().slice(0, 10)}` : ''}`),
      ...(filtered.length > shown.length ? [`  +${filtered.length - shown.length} 个更多，用前缀缩小范围`] : []),
    ].join('\n'), target !== '' && filtered.length === 0 ? 'warning' : 'info')
    return
  }
  ctx.notify([
    `${detail.name}（${detail.id}）`,
    `  倍率 x${detail.multiplier ?? '未知'}${detail.proOnly ? ' · Pro Only' : ''}${detail.freeUntil ? ` · 免费至 ${new Date(detail.freeUntil).toISOString().slice(0, 10)}` : ''}`,
    `  上下文 ${detail.contextWindow} · 输出上限 ${detail.maxTokens} · 图像 ${detail.supportsImages === true ? '支持' : detail.supportsImages === false ? '不支持' : '未声明'}`,
    `  思考档位 ${detail.efforts?.join('/') ?? '未声明'} · 默认 ${detail.defaultEffort ?? '未声明'} · 可关闭 ${detail.canDisableThinking === true ? '是' : detail.canDisableThinking === false ? '否' : '未声明'}`,
  ].join('\n'), 'info')
}

async function showDoctor(ctx: CommandUi, deps: CommandDeps): Promise<void> {
  const accounts = listAccounts()
  const ui = displayContext(resolveMaskLevel(), accounts)
  const desktop = readDesktopAccount()
  const lines = [
    'WorkBuddy 诊断',
    '',
    `北京日：${beijingDay()} · at-rest 密钥：${displayContext('mask', accounts).scrub(scrubSecrets(describeAtRestKey()))}`,
    `自动签到：${deps.config.checkinAuto ? 'on' : 'off'}（${deps.scheduler.state.lastSummary ?? '未运行'}）· 自动换号：${deps.autoFailover.value ? 'on' : 'off'}`,
    '',
    'provider 准入：',
    ...Object.values(PROVIDER_IDS).map(id => `  ${slotState(id) === 'ready' ? '✓' : '⚠'} ${id}：${slotState(id)}（uid ${(activeUidFor(id) ?? '空').slice(0, 8)}***）`),
    '',
    ...describeAtRestKeyDiagnostics().map(line => `  ${displayContext('mask', accounts).scrub(scrubSecrets(line))}`),
    '',
    `账号 ${accounts.length} 个 · 桌面端：${displayContext('mask', accounts).scrub(scrubSecrets(String(desktop.reason ?? `${desktop.accounts?.length ?? 0} 个`)))}`,
    '',
    '今日签到：',
    checkinSummary(),
    '',
    '最近请求/工具事件：',
    ...deps.diagnostics.recent(8).map(n => `  ${new Date(n.at).toISOString().slice(11, 19)} ${n.kind}${n.provider ? ` [${n.provider}]` : ''} ${displayContext('mask', listAccounts()).scrub(scrubSecrets(n.text)).slice(0, 160)}`),
  ]
  const { balances, lookups } = await balancesOf(accounts)
  const doctorPackages = packageLines(lookups, accounts)
  lines.push('', '资源包明细：', ...(doctorPackages.length > 0 ? doctorPackages : ['  （未读到明细）']))
  for (const account of accounts) {
    lines.push(...doctorBlock({
      ...rowOf(account, ui, balances.get(recordKey(account.region, account.id))),
      details: [`${sourceLabel(account.source)} · refreshToken ${account.refreshToken === '' ? '无' : '有'}`, '（来源路径已隐藏）'],
    }))
  }
  ctx.notify(lines.join('\n'), 'info')
}

async function signNow(ctx: CommandUi, deps: CommandDeps, target: string): Promise<void> {
  const accounts = listAccounts()
  const selected = target === '' ? accountsPendingToday(accounts) : findAccounts(accounts, target)
  if (selected.length === 0) { ctx.notify('今日已签，无需重复（/workbuddy status 看结论）。', 'info'); return }
  const results = await runMany(selected, { concurrency: 3 })
  const ui = displayContext(resolveMaskLevel(), accounts)
  const gained = totalCredit(results)
  ctx.notify([
    `签到完成：${summarize(results)}${gained > 0 ? `，合计 +${gained} 积分` : ''}`,
    ...results.map(r => `  ${r.outcome === 'failed' || r.outcome === 'expired' ? '⚠' : '·'} ${ui.name(r.account)}：${ui.scrub(r.message)}`),
  ].join('\n'), results.some(r => r.outcome === 'failed' || r.outcome === 'expired') ? 'warning' : 'info')
  await deps.statusHub.refresh({}, true).catch(() => {})
}

async function useAccount(ctx: CommandUi, target: string): Promise<void> {
  const accounts = listAccounts()
  const ui = displayContext(resolveMaskLevel(), accounts)
  if (target === '') {
    ctx.notify(['当前 provider 账号：', ...accounts.map(a => `  ${isActive(a) ? '◉' : '·'} ${ui.name(a)} [${a.id}]`)].join('\n'), 'info')
    return
  }
  const matches = findAccounts(accounts, target)
  if (matches.length !== 1) { ctx.notify(matches.length === 0 ? `没有账号匹配 "${target}"` : '匹配多个，请用 id', 'warning'); return }
  const account = matches[0]
  if (isActive(account)) { ctx.notify(`${ui.name(account)} 已是当前账号。`, 'info'); return }
  const result = await activateAccount(account)
  if (result.ok) clearFault(account)
  ctx.notify(result.message, result.ok ? 'info' : 'error')
}

async function addAccount(ctx: CommandUi, pasted: string, config: Config, deps: CommandDeps): Promise<void> {
  if (pasted !== '') {
    const credential = parseCredentialDocument(pasted)
    if (credential === undefined || !hasStableIdentity(credential)) {
      ctx.notify('凭据 JSON 解析失败或缺少 uid/uin。', 'warning'); return
    }
    ctx.notify(`已添加 ${saveBookAccount(credential)}；用 /workbuddy use <id> 激活。`, 'info')
    return
  }
  const choice = await ctx.select('从哪里添加账号？', [
    '扫码登录（国内版 · 打开链接扫码）',
    '扫码登录（国际版 · 打开链接登录）',
    '桌面端当前登录（只读导入）',
    '粘贴完整凭据 JSON',
  ])
  if (choice === undefined) return
  if (choice.startsWith('扫码登录')) return startBackgroundLogin(ctx, choice.includes('国际') ? 'global' : 'cn', config, deps)
  if (choice.startsWith('桌面端')) {
    const desktop = readDesktopAccount()
    if (desktop.account === undefined) { ctx.notify(`读不到桌面端账号：${desktop.reason ?? '未知'}`, 'warning'); return }
    ctx.notify(`已导入 ${saveBookAccount(desktop.account)}；用 /workbuddy use <id> 激活。`, 'info')
    return
  }
  const input = await ctx.input('粘贴凭据 JSON', '')
  if (input === undefined || input.trim() === '') return
  await addAccount(ctx, input.trim(), config, deps)
}

let loginController: AbortController | undefined
let loginRegion: string | undefined

/** 供 /workbuddy login cancel 与 session_shutdown 调用。 */
let loginFooter: ((text: string | undefined) => void) | undefined

export function cancelLogin(): boolean {
  if (loginController === undefined) return false
  loginController.abort(new Error('登录已取消'))
  // 立即复位：cancel → 再 login 不必等旧轮询的 finally。
  loginController = undefined
  loginRegion = undefined
  try { loginFooter?.(undefined) } catch { /* 会话已销毁 */ }
  loginFooter = undefined
  return true
}

export function loginStatus(): string | undefined {
  return loginRegion === undefined ? undefined : `登录等待中（${loginRegion}）`
}

interface LoginUi {
  notify(message: string, type?: 'info' | 'warning' | 'error'): void
  setStatus?(key: string, text: string | undefined): void
}

/** UI 调用一律包 try/catch：/reload 或会话替换后旧 ctx 的 getter 会抛。 */
function safeUi(ctx: CommandUi, deps: CommandDeps): LoginUi {
  const emit = deps.notify ?? ((message, type) => ctx.notify(message, type))
  const status = deps.setStatus
  return {
    notify: (message, type) => {
      try { emit(message, type) } catch { /* 尽力而为 */ }
    },
    setStatus: (_key, text) => {
      try { status?.('workbuddy-login', text) } catch { /* 尽力而为 */ }
    },
  }
}

/** 后台跑一次登录：命令 handler 立即返回，TUI 不被长轮询占住。 */
function startBackgroundLogin(ctx: CommandUi, region: 'cn' | 'global', config: Config, deps: CommandDeps): void {
  if (loginController !== undefined) {
    ctx.notify('已有登录在等待；/workbuddy login cancel 可取消。', 'warning')
    return
  }
  const controller = new AbortController()
  const ui = safeUi(ctx, deps)
  const clear = (text: string | undefined): void => ui.setStatus?.('workbuddy-login', text)
  try {
    loginController = controller
    loginRegion = region
    loginFooter = clear
    clear(`登录等待中（${region}）· /workbuddy login cancel 取消`)
    ctx.notify('登录已在后台开始：浏览器会自动打开，完成后通知你；/workbuddy login cancel 可取消。', 'info')
  } catch (error) {
    // 同步段抛错不能留下「已有登录在等待」死锁。
    loginController = undefined
    loginRegion = undefined
    loginFooter = undefined
    ui.notify(`登录启动失败：${error instanceof Error ? error.message : String(error)}`, 'error')
    return
  }
  void runLogin(ui, region, config, controller.signal)
    .catch(error => {
      console.warn('[workbuddy-proxy] 后台登录异常：', error instanceof Error ? error.message : error)
      ui.notify('登录异常，已停止等待。', 'error')
    })
    .finally(() => {
      if (loginController === controller) {
        loginController = undefined
        loginRegion = undefined
        loginFooter = undefined
      }
      clear(undefined)
    })
}

/** 可取消的等待：取消信号到达时立刻结束 sleep，不白等 2 秒。 */
function sleepCancellable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(); return }
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
  })
}

async function runLogin(ui: LoginUi, region: 'cn' | 'global', config: Config, signal: AbortSignal): Promise<void> {
  const started = await oauthStart(region)
  if ('error' in started) { ui.notify(`登录发起失败：${started.error}`, 'error'); return }
  const opened = config.openBrowser ? openLoginUrl(started.verificationUri) : { opened: false }
  ui.notify([
    opened.opened
      ? `扫码登录（${region === 'cn' ? '国内版' : '国际版'}）：已用系统默认浏览器打开登录页，页面里有二维码，`
      : `扫码登录（${region === 'cn' ? '国内版' : '国际版'}）：请在浏览器打开下面的链接，页面里会显示二维码，`,
    `用 WorkBuddy/CodeBuddy App 扫码并完成登录；已登录网页账号也可以直接在页面点确认。`,
    started.verificationUri,
    opened.reason === undefined ? '' : `（自动打开未执行：${opened.reason}）`,
    `等待登录完成（/workbuddy login cancel 取消）…`,
  ].filter(line => line !== '').join('\n'), 'info')
  const deadline = Date.now() + started.expiresIn * 1000
  try {
    for (;;) {
      if (signal.aborted) { ui.notify('登录已取消。', 'warning'); return }
      if (Date.now() > deadline) { ui.notify('登录超时，请重新 /workbuddy login。', 'warning'); return }
      await sleepCancellable(2000, signal)
      if (signal.aborted) { ui.notify('登录已取消。', 'warning'); return }
      const polled = await oauthPoll(started.loginId, region)
      // 取消可能落在 poll 在途；返回后必须再检查，绝不把账号写进去。
      if (signal.aborted) { ui.notify('登录已取消。', 'warning'); return }
      if (!polled.done) continue
      if ('error' in polled) { ui.notify(`登录失败：${polled.error}`, 'error'); return }
      const account = polled.account
      if (regionOfOAuthAccount(account) !== region) {
        ui.notify('该账号属于另一区域，请用 /workbuddy login global 或 cn。', 'warning'); return
      }
      const id = saveBookAccount({
        accessToken: account.accessToken, refreshToken: account.refreshToken,
        expiresAtMs: account.expiresAtMs, domain: account.domain, uid: account.uid,
        ...(account.uin === undefined ? {} : { uin: account.uin }),
        ...(account.nickname === undefined ? {} : { nickname: account.nickname }),
        ...(account.enterpriseId === undefined ? {} : { enterpriseId: account.enterpriseId }),
      })
      let activated = ''
      if (slotState(PROVIDER_IDS[region]) !== 'ready') {
        const found = listAccounts().find(a => a.id === id)
        if (found !== undefined) activated = (await activateAccount(found)).ok ? `，已激活为 ${PROVIDER_IDS[region]} 当前账号` : ''
      }
      ui.notify(`登录成功：${id} 已入库（uid ${account.uid.slice(0, 8)}***，域 ${account.domain}）${activated}。`
        + (activated === '' ? ` 如需切换：/workbuddy use ${id}` : ''), 'info')
      return
    }
  } finally {
    forgetLogin(started.loginId)
  }
}

export async function dispatch(ctx: CommandUi, args: string, deps: CommandDeps): Promise<void> {
  const [sub = 'status', ...rest] = (args ?? '').trim() === '' ? [] : (args ?? '').trim().split(/\s+/u)
  const remainder = rest.join(' ')
  switch (sub) {
    case 'status': return showStatus(ctx, deps)
    case 'model': return showModel(ctx, deps, remainder)
    case 'doctor': return showDoctor(ctx, deps)
    case 'key': return ctx.notify(['at-rest 密钥诊断', '', ...describeAtRestKeyDiagnostics().map(l => `  ${displayContext('mask', listAccounts()).scrub(scrubSecrets(l))}`)].join('\n'), 'info')
    case 'log': return ctx.notify(['最近诊断（不含凭据）', '', ...deps.diagnostics.recent(30).map(n =>
      `  ${new Date(n.at).toISOString().slice(0, 19).replace('T', ' ')} ${n.kind}${n.provider ? ` [${n.provider}]` : ''} ${displayContext('mask', listAccounts()).scrub(scrubSecrets(n.text)).slice(0, 200)}`)].join('\n'), 'info')
    case 'sign': return signNow(ctx, deps, remainder)
    case 'use': return useAccount(ctx, remainder)
    case 'add': return addAccount(ctx, remainder, deps.config, deps)
    case 'login': {
      const wanted = remainder.trim().toLowerCase()
      if (wanted === 'cancel') {
        return ctx.notify(cancelLogin() ? '已取消登录等待。' : '当前没有登录等待。', 'info')
      }
      if (wanted !== '' && wanted !== 'cn' && wanted !== 'global') {
        return ctx.notify('区域只能是 cn 或 global。', 'warning')
      }
      return startBackgroundLogin(ctx, wanted === 'global' ? 'global' : 'cn', deps.config, deps)
    }
    case 'credits': {
      const accounts = listAccounts()
      const { balances, reasons, lookups } = await balancesOf(accounts)
      const ui = displayContext(resolveMaskLevel(), accounts)
      const activity = await activityLines(accounts)
      const packages = packageLines(lookups, accounts)
      return ctx.notify(['可用积分（钱包口径）', ...accounts.map(a =>
        `  ${ui.name(a)}：${balances.get(recordKey(a.region, a.id)) ?? '未知'}`),
      ...(reasons.length > 0 ? [`  没读到的原因：${[...new Set(reasons)].join('；')}`] : []),
      ...(packages.length > 0 ? ['', '资源包明细：', ...packages] : []),
      ...(activity.length > 0 ? ['', '签到活动：', ...activity] : [])].join('\n'), 'info')
    }
    case 'sync': {
      const accounts = listAccounts()
      return ctx.notify(`共 ${accounts.length} 个账号：${accounts.map(a => `${sourceLabel(a.source)}/${a.region}`).join('、')}`, 'info')
    }
    case 'rm': {
      if (remainder === '') { ctx.notify('用法：/workbuddy rm <id>', 'warning'); return }
      ctx.notify(removeBookAccount(remainder) ? '已从账号簿删除。' : '删除失败（文件不存在或来源不可删）。', 'info')
      return
    }
    case 'logout': {
      const ids = remainder.trim() === '' ? Object.values(PROVIDER_IDS) : [remainder.trim()]
      const { clearAuthSlot } = await import('../protocol/identity.ts')
      return ctx.notify(`已清除 ${ids.map(id => `${id}:${clearAuthSlot(id) ? 'ok' : '无槽位'}`).join('、')}`, 'info')
    }
    case 'refresh': {
      for (const bundle of Object.values(deps.bundles)) {
        try { ctx.notify(await bundle.refresh(true), 'info') }
        catch (error) { ctx.notify(`目录刷新失败：${error instanceof Error ? error.message : String(error)}`, 'warning') }
      }
      if (deps.reload !== undefined) {
        try { await deps.reload() } catch (error) { ctx.notify(`重载失败：${error instanceof Error ? error.message : String(error)}`, 'warning') }
      }
      return
    }
    case 'failover': {
      const value = remainder.trim().toLowerCase()
      if (value === 'on' || value === 'off') {
        deps.autoFailover.value = value === 'on'
        return ctx.notify(`自动换号已${deps.autoFailover.value ? '开启' : '关闭'}。`, 'info')
      }
      if (value === 'reset') return ctx.notify(`已清除 ${resetFaults()} 条故障记录。`, 'info')
      const faults = faultSummary(listAccounts())
      return ctx.notify(['自动故障转移', `  开关：${deps.autoFailover.value ? 'on' : 'off'}`,
        '  429/code=37 → 换号冷却 10 分钟；14018 → 冷却到明天；12153/401 → 先续期再永久跳过',
        '  14003/5xx/网络错误 → 不换号，退避重试；连败 3 次 → 压到明天',
        '', ...(faults.length === 0 ? ['  无故障记录'] : ['  故障记录：', ...faults.map(f => `    ${f}`)])].join('\n'), 'info')
    }
    case 'auto': {
      const value = remainder.trim().toLowerCase()
      if (value === 'on') { deps.config.checkinAuto = true; return ctx.notify('自动签到已开启（本次会话生效；持久化请用 WB_CHECKIN_AUTO 或 settings.json）。', 'info') }
      if (value === 'off') { deps.config.checkinAuto = false; deps.scheduler.stop(); return ctx.notify('自动签到已关闭。', 'info') }
      return ctx.notify([
        `自动签到：${deps.config.checkinAuto ? '开启' : '关闭'}（启动 pi 即触发，无需命令）`,
        `  范围：${deps.config.checkinScope} · 静默：${deps.config.checkinQuiet} · 跨日补签：${deps.config.checkinDailyRecheck}`,
        `  状态：${deps.scheduler.state.lastSummary ?? '未运行'} · 待签 ${deps.scheduler.state.pending}`,
      ].join('\n'), 'info')
    }
    default: return ctx.notify(`未知子命令 "${sub}"。可用：${SUBCOMMANDS.join(' / ')}`, 'warning')
  }
}
