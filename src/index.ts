/** pi-workbuddy-proxy · 接线层：provider、hooks、启动自动签到、/workbuddy、footer。 */

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { openAICompletionsApi } from '@earendil-works/pi-ai/compat'
import { listAccounts, prepareAccounts } from './protocol/accounts.ts'
import { displayContext, scrubSecrets } from './protocol/mask.ts'
import { activateAccount, activeUidFor, PROVIDER_IDS, setRegistryRefresher } from './protocol/identity.ts'
import { setActiveUidLookup } from './protocol/failover.ts'
import { createWorkbuddyProvider } from './provider/provider.ts'
import { readConfig, debugLog, type Config } from './config.ts'
import { AutoSignScheduler } from './checkin/auto.ts'
import { registerSessionHooks, setSessionId, sessionIdOf, type SessionNote } from './session.ts'
import { Diagnostics, createStatusHub } from './info/status.ts'
import { cancelLogin, completions, dispatch, type CommandUi } from './info/commands.ts'
import { createFaultHandler } from './failover/actions.ts'

const LOG = '[workbuddy-proxy]'

export default async function workbuddyOwn(pi: ExtensionAPI): Promise<void> {
  const config: Config = readConfig()
  // failover 需要知道「谁是当前号」，否则 pickNextAccount 会把当前号当候选，切回自己。
  setActiveUidLookup(activeUidFor)
  await prepareAccounts().catch((error: unknown) => {
    console.warn(`${LOG} at-rest 密钥探测失败:`, displayContext('mask', listAccounts()).scrub(scrubSecrets(error instanceof Error ? error.message : String(error))))
  })

  // 凭据自动导入（只写 pi 自己的 auth.json，带备份；桌面端文件只读）。
  const accounts = listAccounts()
  for (const account of accounts) {
    if (activeUidFor(PROVIDER_IDS[account.region]) !== undefined) continue
    const result = await activateAccount(account)
    if (!result.ok) console.warn(`${LOG} ${result.message}`)
  }

  const api = openAICompletionsApi()
  const bundles = {
    cn: createWorkbuddyProvider('cn', api),
    global: createWorkbuddyProvider('global', api),
  }
  pi.registerProvider(bundles.cn.provider as never)
  pi.registerProvider(bundles.global.provider as never)

  const diagnostics = new Diagnostics()
  const note = (entry: SessionNote): void => {
    const clean = displayContext('mask', listAccounts()).scrub(scrubSecrets(String(entry.text))).slice(0, 400)
    diagnostics.note({ ...entry, text: clean })
    debugLog(config, entry.kind, clean.slice(0, 120))
  }
  let currentCtx: ExtensionContext | undefined
  const ui = () => currentCtx?.ui

  const scheduler = new AutoSignScheduler(
    config,
    {
      notify: (message, type) => ui()?.notify(message, type) ?? console.log(`${LOG} ${message}`),
      setStatus: (key, text) => ui()?.setStatus(key, text),
    },
    (results) => note({
      at: Date.now(), kind: 'checkin',
      text: results.map(r => `${r.account.id}:${r.outcome}`).join(','),
    }),
  )

  const statusHub = createStatusHub(
    config, diagnostics, scheduler, bundles,
    () => currentCtx?.model as { provider?: string, id?: string } | undefined,
  )
  const autoFailover = { value: true }
  const faults = createFaultHandler({
    autoFailover,
    notify: (message, type) => ui()?.notify(message, type) ?? console.log(`${LOG} ${message}`),
    diagnostics,
  })

  registerSessionHooks(pi, {
    config,
    note,
    onSettled: () => { if (currentCtx !== undefined) void statusHub.refresh(currentCtx) },
    onFault: faults.onFault,
    onSuccess: faults.onSuccess,
    preSwitch: providerId => faults.preSwitch(providerId),
    autoFailover: () => autoFailover.value,
  })

  pi.on('session_start', async (event, ctx) => {
    currentCtx = ctx
    setSessionId(sessionIdOf(ctx))
    // 切号后刷新 pi 进程内的 OAuth/模型快照；所有 activateAccount 调用点共用这一个入口。
    setRegistryRefresher(providerId => {
      try {
        const registry = (ctx as unknown as { modelRegistry?: { refresh?: (o?: unknown) => Promise<unknown> } }).modelRegistry
        if (typeof registry?.refresh !== 'function') return
        void Promise.resolve(registry.refresh({ providers: [providerId], allowNetwork: false })).catch(() => {})
      } catch { /* 尽力而为 */ }
    })
    debugLog(config, 'session_start', event.reason)
    // 后台刷新目录，不阻塞会话启动；启动自动签到同样是非阻塞的。
    void (async () => {
      for (const [region, bundle] of Object.entries(bundles)) {
        try { await bundle.refresh(true) }
        catch (error) {
          note({ at: Date.now(), kind: 'catalog', text: `${region} 目录刷新失败：${error instanceof Error ? error.message : String(error)}` })
        }
      }
      if (currentCtx !== undefined) await statusHub.refresh(currentCtx).catch(() => {})
    })()
    scheduler.start(ctx.signal)
    if (config.status) ui()?.setStatus('workbuddy', statusHub.text())
  })

  pi.on('session_shutdown', () => {
    cancelLogin()
    try { ui()?.setStatus('workbuddy-login', undefined) } catch { /* 会话已销毁 */ }
    scheduler.stop()
    setRegistryRefresher(undefined)
    currentCtx = undefined
  })

  pi.registerCommand('workbuddy', {
    description: 'WorkBuddy 中枢（status/sign/use/model/credits/doctor/log/failover/auto/refresh/add/login）',
    getArgumentCompletions: prefix => completions(prefix),
    handler: async (args, ctx) => {
      const commandUi: CommandUi = {
        notify: (message, type) => ctx.ui.notify(message, type),
        select: (title, options) => ctx.ui.select(title, options),
        confirm: (title, message) => ctx.ui.confirm(title, message),
        input: (title, placeholder) => ctx.ui.input(title, placeholder),
      }
      await dispatch(commandUi, args ?? '', {
        config, diagnostics, scheduler, statusHub, bundles, autoFailover,
        notify: (message, type) => ctx.ui.notify(message, type),
        setStatus: (key, text) => ctx.ui.setStatus(key, text),
        activeModel: () => ctx.model as { provider?: string, id?: string } | undefined,
        ...(typeof (ctx as { reload?: unknown }).reload === 'function'
          ? { reload: () => (ctx as unknown as { reload(): void }).reload() } : {}),
      })
    },
  })
}
