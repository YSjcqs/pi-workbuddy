/** 自动打开浏览器：域名白名单与参数安全（不真的启动进程）。 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isAllowedLoginUrl, openLoginUrl } from '../src/browser.ts'

const LOGIN_URL = 'https://www.codebuddy.cn/login?platform=workbuddy&state=00000000-0000-0000-0000-000000000000'

test('只放行已知登录域的 https 链接', () => {
  assert.equal(isAllowedLoginUrl(LOGIN_URL), true)
  assert.equal(isAllowedLoginUrl('https://www.workbuddy.ai/login?state=x'), true)
  assert.equal(isAllowedLoginUrl('https://www.codebuddy.ai/login'), true)
  assert.equal(isAllowedLoginUrl('http://www.codebuddy.cn/login'), false)
  assert.equal(isAllowedLoginUrl('https://evil.example/login?state=x'), false)
  assert.equal(isAllowedLoginUrl('https://www.codebuddy.cn.evil.example/login'), false)
  assert.equal(isAllowedLoginUrl('https://www.codebuddy.cn/login" & calc.exe'), false)
  assert.equal(isAllowedLoginUrl('https://www.codebuddy.cn/login\n&calc'), false)
})

test('URL 作为单个参数直传，不经 shell 解析（& 不会被拆成命令）', () => {
  const calls = []
  const result = openLoginUrl(LOGIN_URL, (command, args) => calls.push([command, args]))
  assert.equal(result.opened, true)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0][1].includes(LOGIN_URL), true)
  assert.ok(['rundll32', 'open', 'xdg-open'].includes(calls[0][0]))
  if (process.platform === 'win32') {
    assert.equal(calls[0][0], 'rundll32')
    assert.equal(calls[0][1][0], 'url.dll,FileProtocolHandler')
  }
})

test('不在白名单的链接绝不启动进程', () => {
  const calls = []
  const result = openLoginUrl('https://evil.example/login', (command, args) => calls.push([command, args]))
  assert.equal(result.opened, false)
  assert.match(result.reason, /阻止自动打开/)
  assert.equal(calls.length, 0)
})
