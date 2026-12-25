/**
 * 扫码登录（一次性 CLI）：复用扩展自身的 OAuth 协议层，与 /workbuddy login 同一份实现。
 *
 *   node --experimental-transform-types bin/scan-login.mjs [--region cn|global] [--activate]
 *
 * 输出登录 URL 后轮询；成功只入库（账号簿），加 --activate 才写 pi 的 auth.json 槽位。
 * 绝不打印 accessToken / refreshToken / 登录 state。
 */

import { oauthStart, oauthPoll, regionOfOAuthAccount } from '../src/protocol/oauth.ts'
import { saveBookAccount } from '../src/protocol/accounts.ts'
import { activateAccount, PROVIDER_IDS } from '../src/protocol/identity.ts'
import { openLoginUrl } from '../src/browser.ts'
import { readConfig } from '../src/config.ts'

const args = process.argv.slice(2)
const regionArg = args[args.indexOf('--region') + 1]
const region = regionArg === 'global' ? 'global' : 'cn'
const activate = args.includes('--activate')

const minutesArg = Number(args[args.indexOf('--minutes') + 1])
const started = await oauthStart(region, {
  ...(Number.isFinite(minutesArg) && minutesArg > 0 ? { timeoutSeconds: Math.round(minutesArg * 60) } : {}),
})
if ('error' in started) {
  console.error(`登录发起失败：${started.error}`)
  process.exit(1)
}
const opened = args.includes('--no-browser') || !readConfig().openBrowser
  ? { opened: false } : openLoginUrl(started.verificationUri)
console.log(opened.opened
  ? `已用系统默认浏览器打开登录页（${region === 'cn' ? '国内版' : '国际版'}，页面里可扫码/确认）：`
  : `请打开以下链接完成登录（${region === 'cn' ? '国内版' : '国际版'}，页面里可扫码/确认）：`)
console.log(started.verificationUri)
console.log(`有效期 ${Math.round(started.expiresIn / 60)} 分钟；等待登录完成…`)
console.log('（Ctrl+C 可取消；不会打印 token 或 state）')

const deadline = Date.now() + started.expiresIn * 1000
let result
for (;;) {
  if (Date.now() > deadline) {
    console.error('登录超时，请重新发起')
    process.exit(1)
  }
  await new Promise(resolve => setTimeout(resolve, 2000))
  result = await oauthPoll(started.loginId, region)
  if (result.done) break
}
if ('error' in result) {
  console.error(`登录失败：${result.error}`)
  process.exit(1)
}
const account = result.account
if (regionOfOAuthAccount(account) !== region) {
  console.error('该账号属于另一区域，请用 --region 指定正确区域')
  process.exit(1)
}
const id = saveBookAccount({
  accessToken: account.accessToken,
  refreshToken: account.refreshToken,
  expiresAtMs: account.expiresAtMs,
  domain: account.domain,
  uid: account.uid,
  ...(account.uin === undefined ? {} : { uin: account.uin }),
  ...(account.nickname === undefined ? {} : { nickname: account.nickname }),
  ...(account.enterpriseId === undefined ? {} : { enterpriseId: account.enterpriseId }),
})
console.log(`登录成功：账号 ${id} 已入库（uid ${account.uid.slice(0, 8)}***，域 ${account.domain}）`)
if (activate) {
  const { listAccounts } = await import('../src/protocol/accounts.ts')
  const added = listAccounts().find(a => a.id === id)
  if (added !== undefined) {
    const activated = await activateAccount(added)
    console.log(`${PROVIDER_IDS[region]}：${activated.message}`)
  }
} else {
  console.log(`如需激活为 pi 当前账号：/workbuddy use ${id}`)
}
