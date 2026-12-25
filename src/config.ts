/** 配置：环境变量 > ~/.pi/agent/settings.json 的 workbuddy 段 > 默认值。 */

import { join } from 'node:path'
import { piAgentDir } from './protocol/accounts.ts'
import { readJsonObject } from './protocol/jsonfile.ts'

export interface Config {
  checkinAuto: boolean
  checkinQuiet: boolean
  checkinScope: 'all' | 'active'
  checkinDailyRecheck: boolean
  gzip: boolean
  sessionTrim: boolean
  status: boolean
  /** 扫码登录时自动打开系统默认浏览器 */
  openBrowser: boolean
  debug: boolean
}

function bool(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase()
    if (['1', 'true', 'on', 'yes'].includes(lower)) return true
    if (['0', 'false', 'off', 'no'].includes(lower)) return false
  }
  return fallback
}

export function readConfig(): Config {
  const file = readJsonObject(join(piAgentDir(), 'settings.json'))
  const section = file['workbuddy']
  const custom = typeof section === 'object' && section !== null && !Array.isArray(section)
    ? section as Record<string, unknown>
    : {}
  const env = process.env
  const scope = env['WB_CHECKIN_SCOPE'] ?? custom['checkinScope']
  return {
    checkinAuto: bool(env['WB_CHECKIN_AUTO'] ?? custom['checkinAuto'], true),
    checkinQuiet: bool(env['WB_CHECKIN_QUIET'] ?? custom['checkinQuiet'], false),
    checkinScope: scope === 'active' ? 'active' : 'all',
    checkinDailyRecheck: bool(env['WB_CHECKIN_RECHECK'] ?? custom['checkinDailyRecheck'], true),
    gzip: bool(env['WB_GZIP'] ?? custom['gzip'], true),
    sessionTrim: bool(env['WB_SESSION_TRIM'] ?? custom['sessionTrim'], false),
    status: bool(env['WB_STATUS'] ?? custom['status'], true),
    openBrowser: bool(env['WB_OPEN_BROWSER'] ?? custom['openBrowser'], true),
    debug: bool(env['WB_DEBUG'], false),
  }
}

export function debugLog(config: Config, ...args: unknown[]): void {
  if (config.debug) console.warn('[workbuddy-proxy]', ...args)
}
