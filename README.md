# pi-workbuddy-proxy

WorkBuddy（国内 / 国际双区域）的 pi 1.5.2 扩展：**native Provider + 启动自动签到 + 完整信息面 + 会话保护**。

## 安装 / 运行

```bash
# 开发态单次加载
pi -e ./src/index.ts --list-models
pi -e ./src/index.ts -p "只回复 OK" --model workbuddy/glm-5.3

# 正式安装（先确保没有同时装 pi-workbuddy-hub / pi-workbuddy）
pi install .
```

provider id：`workbuddy`（国内）、`workbuddy-global`（国际）；命令前缀 `/workbuddy`。
凭据默认自动从桌面端加密登录态读取（at-rest 密钥自动探测：桌面端主程序 → `WORKBUDDY_AT_REST_KEY` → `~/.workbuddy-account-hub/at-rest-key`），
只写 pi 自己的 `auth.json`（覆盖前留备份），桌面端文件**永不回写**。也可 `/login` 扫码或 `/workbuddy add` 手贴。

## 启动自动签到（无需命令）

`session_start` 即触发，三层幂等（本地北京日记录 → 上游只读活动状态 → 业务码 1001/1002/1003），并发 3、单请求 20s / 整批 60s 上限，
`session_shutdown` 取消，会话内按北京时间 00:05 轻量补签。今日已签则**零网络请求**。

配置（`WB_*` 环境变量或 `~/.pi/agent/settings.json` 的 `workbuddy` 段）：

| 键 | 默认 | 含义 |
|---|---|---|
| `checkinAuto` / `WB_CHECKIN_AUTO` | on | 启动自动签到 |
| `checkinScope` / `WB_CHECKIN_SCOPE` | all | all / active |
| `checkinQuiet` / `WB_CHECKIN_QUIET` | off | 不弹汇总通知 |
| `checkinDailyRecheck` / `WB_CHECKIN_RECHECK` | on | 跨日补签 |
| `gzip` / `WB_GZIP` | on | gzip 请求体 |
| `sessionTrim` / `WB_SESSION_TRIM` | off | 上下文超预算时裁剪 |
| `status` / `WB_STATUS` | on | footer 常驻状态 |
| `openBrowser` / `WB_OPEN_BROWSER` | on | 扫码登录时自动打开系统默认浏览器 |
| `WB_DEBUG` | off | 调试日志 |

## 扫码登录

| 入口 | 用法 |
|---|---|
| **最直观** | `/workbuddy add` → 选 **扫码登录（国内版 · 打开链接扫码）** 或 **（国际版 · 打开链接登录）**；登录在后台等待，命令立即返回，`/workbuddy login cancel` 或会话结束可取消 |
| pi TUI 其它入口 | `/workbuddy login [cn\|global \| cancel]`；`/login` 选 **WorkBuddy (CN)** / **WorkBuddy AI (Global)** |
| 一次性 CLI | `npm run login -- --region cn [--minutes 30] [--activate]`，打印链接后在本进程轮询，成功后入库（`--activate` 才写 `auth.json` 槽位） |

改过扩展代码后，在已打开的 pi 会话里先敲 `/reload` 才会看到新菜单。

**所有入口拿到链接后都会自动打开系统默认浏览器**（`/workbuddy add`、`/workbuddy login`、CLI 用同一份 `openLoginUrl`；
原生 `/login` 走 pi 的 `AuthEvent({type:'auth_url'})` 并保留白名单兜底），不需要再按 Enter 或手点链接；
只放行已知登录域的 https URL，Windows 用 `rundll32 url.dll,FileProtocolHandler` 直传参数（不经 shell）。
可用 `WB_OPEN_BROWSER=0`、settings.json 的 `workbuddy.openBrowser=false` 或 CLI 的 `--no-browser` 关闭。

登录成功后凭据进账号簿（`~/.pi/agent/workbuddy/multi/`），桌面端文件不回写；槽位为空时自动激活，否则用 `/workbuddy use <id>` 切换。
**不打印 accessToken / refreshToken / 登录 state。**

> pi 1.5.2 的 `pi auth login <provider>` 子命令**不加载扩展注册的 provider**（会报 `Unknown provider "workbuddy"`），所以扫码登录走 `/login`、`/workbuddy login` 或上面的 CLI，不用 `pi auth login`。

## 命令

`/workbuddy status | sign | use | failover | model [id] | credits | doctor | key | log | refresh | logout | auto | add | rm | sync | login`

- `status`：账号 / 区域 / token 剩余 / 积分与合计 / 今日签到 / 冷却 / 模型目录 / `/v3/config` 顶层字段 / 活动促销 / 自动签到状态
- `model`：倍率、Pro、免费期、上下文/输出上限、思考档位、图像能力
- `doctor`：provider 准入、at-rest 探测诊断、账号详情、最近请求与故障
- `log`：最近诊断记录（不含凭据）
- `failover`：沿用已验证的分级规则（429/37 换号 10 分钟、14018 冷却到明天、401 先续期、14003/5xx/网络不换号）

## 会话保护（针对「edit 卡死」）

- **不做 DSML 文本→tool_calls 恢复**，不改写 `delta.content`，不覆盖原生 `tool_calls`；
- 请求总超时 120s、SSE idle 看门狗 30s、单帧 1 MB 上限、坏帧明确报错；
- 会话身份 `X-Conversation-ID` 按 pi sessionId 稳定；`developer→system`、保证 system 开头、摊平 `tool_choice`、渠道指纹中性化；
- 故障归因只作用于自有 provider，扩展自身本地错误不记账/不换号。

## 许可与第三方代码

本项目 MIT（见 `LICENSE`）。`src/protocol/` 的协议/账号层移植自以下 MIT 项目，版权归各自作者，
源文件头部保留了来源说明；本包自研部分（`src/provider/`、`src/info/`、`src/checkin/auto.ts`、
`src/session.ts` 等）为原创实现：

| 项目 | 作者 | 复用范围 |
|---|---|---|
| `pi-workbuddy-hub` | lucaslz | 账号解析、at-rest 解密、签到协议与批量执行、故障分级、脱敏、时间/文件辅助 |
| `pi-provider-workbuddy` | lorlike | 上游端点、header 与业务码口径（经上一项目继承） |
| `pi-workbuddy` | lutfi238 | SSE 帧规范化口径、native Provider 目录投影口径 |

## 验证

```bash
npm test          # 56 个离线回归（SSE 夹具、payload、目录投影、自动签到幂等、切号、诊断）
npm run smoke     # pi -e ./src/index.ts --list-models
npm run typecheck # tsc --noEmit（宿主模块用 types/pi-stub.d.ts 的最小声明）
```

已实测：桌面端 at-rest 密钥自动探测成功；`/v3/config` 拉到 42 个国内模型与 27 个顶层字段；
启动即签到（当日「活动未开启」正确落盘、余额读取正常）；真机最小对话返回 `OK`；
含代码围栏/反引号/`<` 的文件经 edit 工具成功修改且会话正常结束。
