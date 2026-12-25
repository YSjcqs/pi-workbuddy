/**
 * 把登录链接交给系统默认浏览器打开。
 *
 * 安全红线：URL 来自上游 /auth/state 的 authUrl，不能直接拼进 shell。
 *   · 只放行已知登录域的 https URL；
 *   · Windows 用 `rundll32 url.dll,FileProtocolHandler <url>` 直传参数（不经过 cmd，
 *     URL 里的 & 不会被当命令分隔符），macOS 用 open，Linux 用 xdg-open；
 *   · 子进程 detached + stdio ignore + unref，绝不阻塞 pi 的命令/会话。
 */

import { spawn } from 'node:child_process'

const ALLOWED_HOSTS: ReadonlySet<string> = new Set([
  'www.codebuddy.cn', 'codebuddy.cn',
  'www.workbuddy.ai', 'workbuddy.ai',
  'www.codebuddy.ai', 'codebuddy.ai',
])

export function isAllowedLoginUrl(value: string): boolean {
  if (/[\s"'<>\\^|`]/u.test(value) || /[\u0000-\u001f]/u.test(value)) return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.username === '' && url.password === ''
      && ALLOWED_HOSTS.has(url.hostname.toLowerCase())
  } catch {
    return false
  }
}

export interface OpenResult {
  opened: boolean
  reason?: string
}

/** 可注入 launcher 便于离线测试；生产用真实的进程启动器。 */
export type Launcher = (command: string, args: string[]) => void

function defaultLauncher(command: string, args: string[]): void {
  const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true })
  child.on('error', () => { /* 打不开就算了，链接仍会显示给用户 */ })
  child.unref()
}

export function openLoginUrl(value: string, launcher: Launcher = defaultLauncher): OpenResult {
  if (!isAllowedLoginUrl(value)) return { opened: false, reason: '登录链接不在允许的域名内，已阻止自动打开' }
  try {
    if (process.platform === 'win32') launcher('rundll32', ['url.dll,FileProtocolHandler', value])
    else if (process.platform === 'darwin') launcher('open', [value])
    else launcher('xdg-open', [value])
    return { opened: true }
  } catch (error) {
    return { opened: false, reason: error instanceof Error ? error.message : String(error) }
  }
}
