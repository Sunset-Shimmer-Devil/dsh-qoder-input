# dsh-qoder-input（v2 · Electron CDP 架构）

让 DSH（DeepSeek Harness）控制 macOS 上 **Qoder CN**（Qoder 中国版，bundleId
`com.qodercn.app`，Electron 桌面 App）的聊天输入框：查看状态、写入文字、读取/清空、
在用户明确确认后提交；必要时一次性把 Qoder CN 重启到带 CDP 调试端口的模式。

全部通过 **Electron CDP（`--remote-debugging-port`）** 在 DOM 层完成：
不需要 App 前台、不抢焦点、不移动系统光标、不需要 TCC「辅助功能」授权。

```
DSH Host (Node)
  └─ 插件 dsh-qoder-input (lib/index.js，注册 6 个模型可见工具)
        ├─ HTTP GET http://127.0.0.1:9222/json/list     → 找 Qoder 页面 target
        ├─ WebSocket（Node 内置全局 WebSocket）→ CDP
        │     └─ Runtime.evaluate → 页面内找输入框 / 注入文字 / 点发送
        └─ 一次性启用：quit Qoder → 带 --remote-debugging-port 重启 → 等端口就绪
```

## 为什么是 CDP（不是辅助功能 helper）

在本机（macOS，Qoder CN 0.5.17 / Electron）实测：

| 方案 | 结果 |
| --- | --- |
| AX 写 `AXValue` / `AXSelectedText` | Chromium React 输入框拒绝：AX 返回成功，界面仍为空 |
| AX 设焦点 + 定向 `CGEventPostToPid` 键盘 | 后台焦点设不上；按键被排队，App 下次被激活时一次性灌入（会污染用户输入框） |
| Qoder deeplink | 会激活 App 抢焦点，且未观察到预填 |
| **Electron CDP** | **可用**：DOM 级注入，不需前台、不抢焦点、不移动光标、无需 TCC |

CDP 注入文字必须用 `document.execCommand('insertText', false, text)`（真实触发
`beforeinput`/`input`，React 受控组件才会更新），**不能** `el.value = text`。

## 一次性启用 CDP（关键）

Qoder 是 **单实例** Electron App：已经在跑时，带 `--remote-debugging-port` 的新实例会
自己退出；所以必须「先退出旧实例，再带 flag 重启」。默认端口 `9222`，可用环境变量
`DSH_QODER_CDP_PORT` 覆盖。

工具的启用流程（`qoder_bridge_enable_cdp`，**必须 `confirmed:true`**）：

1. 若检测到端口上 CDP 已就绪 → 直接返回 `alreadyEnabled:true`（不碰 App）；
2. `osascript` 优雅退出 `com.qodercn.app`，等进程从 `lsappinfo` 消失
   （AppleScript 被系统拦下时回退 `killall -TERM`，并在结果里给出 warning）；
3. 优先 `open -a "Qoder CN" --args --remote-debugging-port=<port>`（launchd 给干净环境）；
   失败才直接 exec App 二进制，并且**从子进程 env 删除 `ELECTRON_RUN_AS_NODE`**——
   DSH 宿主环境里带这个变量，不删会导致 Electron 以 Node 模式启动并报
   `bad option: --remote-debugging-port=...`；
4. 轮询 `GET /json/version` 直到就绪（最长 30 s），返回 `port/targetCount/version`。

注意：

- 这个动作会**重启 Qoder CN**，未发送的输入框草稿可能丢失；只有用户明确要求时才可调用。
- 首次 quit 时 macOS 可能弹一次「DSH Desktop 想要控制 Qoder CN」的自动化授权，需要允许。
- 重启后 Qoder 恢复原来的窗口/布局，但 9222 端口只在本次运行期间有效；用户完全退出再
  手动启动 Qoder 后需要再调一次 `qoder_bridge_enable_cdp`（或让用户手动带 flag 启动）。

## 工具（6 个）

| 工具 | 风险 | 参数 | 说明 |
| --- | --- | --- | --- |
| `qoder_input_status` | read | 无 | CDP 端口 / 页面 target / 输入框是否找到、当前文字、`document.hasFocus()` |
| `qoder_input_type` | write | `text`（必填）、`mode`（`append` 默认 / `replace`）、`allowFrontmost`（默认 `false`） | DOM `insertText` 写入并回读校验 |
| `qoder_input_read` | read | 无 | 读输入框当前文字 |
| `qoder_input_clear` | write | `allowFrontmost`（默认 `false`） | select all + delete 清空（带回退） |
| `qoder_input_send` | **sensitive** | `confirmed`（必填，必须 `true`）、`allowFrontmost`（默认 `false`） | 点发送按钮，找不到则向 composer 派发 Enter |
| `qoder_bridge_enable_cdp` | **sensitive** | `confirmed`（必填，必须 `true`） | 退出并带调试端口重启 Qoder，等端口就绪 |

工具结果是格式化 JSON，带可核对字段：`frontmost`（页面 `document.hasFocus()`）、
`channel`（`cdp-insertText` / `cdp-execCommand-delete` / `cdp-send-button` /
`cdp-enter-key` / `cdp-dom`）、`verified`、`valueLength`、`target`、`port` 等。

### 红线（工作区约定，2026-11-02 修订）

1. **不激活 Qoder CN、不抢焦点、不移动系统光标、不弹窗**；绝不调用 `Page.bringToFront`。
2. 页面里 `document.hasFocus() === true`（用户正在用 Qoder）时，写操作/发送默认返回
   `QODER_FRONTMOST` 拒绝。正确姿势：等用户切走；**只有用户明确说「你来 / go ahead」**，
   调用方才可传 `allowFrontmost:true`。模型不得自行决定。
3. `qoder_input_send`、`qoder_bridge_enable_cdp` 必须由用户明确要求，且传 `confirmed:true`。
4. `qoder_input_send` 返回 `verified:false` 时**不要盲目重试**：输入框没被观察到清空不代表
   没发出去，盲目重试会产生重复消息。
5. 用户随时可以退出 Qoder（CDP 端口随即关闭），插件不会常驻任何东西。

## 环境要求

- macOS + Qoder CN 已安装（bundleId `com.qodercn.app`）
- Node.js ≥ 22.19.0（需要内置全局 `WebSocket` 与 `fetch`）
- Qoder CN 处于「带调试端口」运行状态：首次调用 `qoder_bridge_enable_cdp` 建立

## 打包与安装（供打包者 / Lead）

纯 JS，**没有原生二进制、没有构建步骤**：

```bash
cd qoder-bridge
mkdir -p dist
cd package
npm pack --pack-destination ../dist
# → ../dist/dsh-qoder-input-1.1.2.tgz
```

然后用 DSH 的安装入口安装本地 tarball（不要手动改 profile 文件）：

```text
plugin_manager({ action: "install_bundle", target: "<绝对路径>/qoder-bridge/dist/dsh-qoder-input-1.1.2.tgz" })
```

返回 `applied` 表示当前 Profile 已生效；`restart-required` 时按提示重启 Harness。
安装后插件注册 6 个工具（Host 侧），没有浏览器半侧（package.json 无 `dsh.client`）。

`package/native/` 已删除；`files` 只包含 `lib/`、`cordis.patch.yml`、`README.md`。

## 首次使用流程

1. `qoder_input_status` → 若报 `QODER_CDP_UNAVAILABLE`（Qoder 在运行但没开端口）或
   `QODER_NOT_RUNNING`，向用户说明并请求一次性启用；
2. 用户明确同意后：`qoder_bridge_enable_cdp({ confirmed: true })`
   （macOS 可能弹自动化授权；Qoder 会被重启）；
3. `qoder_input_status` 确认 `composerFound:true`、`frontmost:false`（用户已切走）；
4. 写入：`qoder_input_type({ text: "..." })`，必要时 `mode:"replace"`；
5. 读取/清空：`qoder_input_read` / `qoder_input_clear`；
6. 只有用户明确要求时才 `qoder_input_send({ confirmed: true })`，并核对返回的
   `channel`/`verified`/`after`。

## 自测（不需要 DSH Host / 真 Qoder / 真 CDP）

```bash
cd qoder-bridge/package
node scripts/selftest.mjs
```

依赖注入式自测（stub CDP client / stub launcher），覆盖：

- `lib/cdp.js`：端口解析、`/json/list` 发现、`type=page && url 含 qoder` 匹配、
  WebSocket 连接、`Runtime.evaluate(returnByValue+awaitPromise)`、CDP 协议错误、
  页面异常、超时、连接关闭、`withCdpSession` 自动清理；
- `lib/composer.js`：页面脚本关键点（`execCommand('insertText')`、`document.hasFocus()`
  守卫、禁止 `el.value = text`）、输入框定位、读/写/清空/发送结果校验与 SPEC 错误码；
- `lib/launcher.js`：`/json/version` 快速路径、quit→launch→等就绪、`open -a` 参数、
  **direct-exec 回退时删除 `ELECTRON_RUN_AS_NODE`**、退出失败/就绪超时；
- `lib/validate.js`：6 个工具参数校验与默认值（`append`、`allowFrontmost:false`、
  `confirmed` 必须 true）；
- `lib/tools.js`：6 个工具注册顺序/描述/参数/presentCall、工具层错误映射；
- 静态检查：package.json v2 字段、cordis.patch.yml、index.js 入口约定、v1 helper/native 已删除。

通过时最后一行输出 `SELFTEST_OK n/n`，退出码 0。

## CDP 细节

- 发现：`GET http://127.0.0.1:<port>/json/list`，取 `type === 'page'` 且 url 含 `qoder`
  （大小写不敏感，实测形如 `qoder-cn-app://...`）的 target；
- 连接：`webSocketDebuggerUrl`，Node 22 内置全局 `WebSocket`；
- 执行：`Runtime.evaluate({ expression, returnByValue: true, awaitPromise: true })`；
- 超时：HTTP 5 s、WebSocket 建连 5 s、单条 CDP 命令 10 s（超时报 `QODER_CDP_TIMEOUT`）；
- 端口：`DSH_QODER_CDP_PORT`，默认 `9222`。

> 安全提醒：CDP 调试端口等价于本机页面控制权限，默认只监听 `127.0.0.1`。不要把 Qoder
> 以 `--remote-debugging-address=0.0.0.0` 暴露到局域网；不要把这个端口映射到公网。

## 错误码

| code | 含义 / 处理 |
| --- | --- |
| `QODER_CDP_UNAVAILABLE` | 端口不可用（Qoder 未带调试端口启动 / 没有 Qoder 页面 target）；调用 `qoder_bridge_enable_cdp` |
| `QODER_NOT_RUNNING` | Qoder CN 未运行；先启动或调 `qoder_bridge_enable_cdp` |
| `QODER_COMPOSER_NOT_FOUND` | 页面里没找到聊天输入框；确认 Qoder 在对话页 |
| `QODER_FRONTMOST` | Qoder 正在被用户使用（`document.hasFocus()===true`）；等用户切走或用户明确授权后传 `allowFrontmost:true` |
| `QODER_SUBMIT_NOT_CONFIRMED` | `qoder_input_send` 缺少 `confirmed:true`；先向用户确认 |
| `QODER_BAD_REQUEST` | 参数或 `DSH_QODER_CDP_PORT` 非法；检查参数 |
| `QODER_EVALUATE_FAILED` | 页面 evaluate 抛错，或写入/清空后回读校验失败；用 `qoder_input_read` 核对 |
| `QODER_CDP_TIMEOUT` | CDP 命令超时；Qoder 可能卡住，重试一次 |
| `QODER_INTERNAL_ERROR` | 内部兜底（不属于 SPEC v2 对外错误码），消息里带原始异常 |

工具层会把错误码和「下一步」拼成一条错误消息返回给模型，不会让 Host 崩溃。

## 故障排查

- **`QODER_CDP_UNAVAILABLE` 但 Qoder 明明在运行**：说明它不是带调试端口启动的。
  让用户确认后调 `qoder_bridge_enable_cdp`；若仍失败，检查 `/json/version` 是否可访问。
- **端口被别的进程占用**：`DSH_QODER_CDP_PORT=9333` 后重新 enable；不要占用 9222 的其他服务。
- **enable 时 Qoder 重启后没有 target**：等 1–2 秒（页面还在加载）后重试 status；
  仍没有则 `QODER_CDP_UNAVAILABLE` 会列出当前 target 供校准。
- **quit 失败**：macOS 自动化授权被拒绝时工具会回退 `killall -TERM` 并给出 warning；
  两者都失败时按错误提示手动退出 Qoder 再重试。
- **direct-exec 启动失败**：确认 `/Applications/Qoder CN.app` 存在；插件只在 `open -a`
  失败时才走这条路，并且会清掉 `ELECTRON_RUN_AS_NODE`。
- **输入框找不到（`QODER_COMPOSER_NOT_FOUND`）**：Qoder 前端版本变化可能导致启发式失效；
  先用 `qoder_input_status` 看页面 target/title，必要时按 `lib/composer.js` 里的优先级
  调整选择器。

## 文件

```
package/
├── package.json          # files = lib/ + cordis.patch.yml + README.md；无 native、无 dsh.client
├── cordis.patch.yml      # insert: id=qoder-input, name=dsh-qoder-input
├── README.md
├── lib/
│   ├── index.js          # cordis 入口：name / inject / apply，defineTool 注册 6 个工具
│   ├── tools.js          # 6 个工具定义（依赖注入，可被 selftest 直接构建）
│   ├── validate.js       # 6 个工具参数校验与默认值
│   ├── errors.js         # SPEC v2 错误码 / QoderError / 错误→提示映射
│   ├── cdp.js            # /json/list 发现 + WebSocket + Runtime.evaluate
│   ├── composer.js       # 页面内 JS：找输入框 / insertText 写入 / 读 / 清空 / 发送
│   └── launcher.js       # 一次性启用：quit → launch(--remote-debugging-port) → 等就绪
└── scripts/
    └── selftest.mjs      # 依赖注入式自测（仅源码仓库有，不打进 npm 包）
```

## 卸载

在 DSH 的插件管理入口移除 `dsh-qoder-input`（会同时从 profile 的
`dsh.profile.bundles` / `cordis.patch.yml` 撤掉对应行）。卸载后 Qoder CN 不受影响；
如果不再需要，把 Qoder 正常退出再手动打开即可去掉调试端口。


## 更新记录

### 1.1.2（2026-11-24）
- 修复输入框定位：同时存在「消息编辑框」与底部输入框时，优先选择**视口内可见**的输入框（此前可能命中已滚出视口的编辑框，导致把草稿写进旧消息编辑器）。
- 自测增至 62 项。

### 1.1.1（2026-11-24）
- 修复 `qoder_input_send` 误点旧消息「编辑并重新发送」按钮的问题：
  - 候选按钮排除 `编辑/重新/重发/再发/edit/resend/regenerate/retry` 等辅助动作；
  - 优先在输入框（composer）容器内查找发送按钮，其次按与输入框的距离就近选择（≤420px），避免命中消息列表里的重发按钮；
  - 点击后若输入框未清空：内容未变化则回退按 Enter；内容被意外替换则中止并明确警告（避免把错误内容发出去），不再把「输入框内容变了」误判为发送成功。
- 发送结果判定改为「输入框是否被清空（忽略零宽空格）」，更贴近真实提交行为。
- 自测增至 61 项（新增发送按钮选择回归断言）。

### 1.1.0（2026-11-23）
- 修复 `qoder_bridge_enable_cdp` 在真机上「退出成功但没起来」的问题：`open -a` 同样会把宿主的
  `ELECTRON_RUN_AS_NODE=1` 传给 Qoder，导致 Electron 以 Node 模式启动、报
  `bad option: --remote-debugging-port` 后立即退出。现在 open 与 direct-exec 两条路径都使用
  清理过的环境变量，并在 open 后确认进程真的存活，否则自动回退 direct-exec。
- selftest 增加 3 个回归用例（环境变量清理、open 传 env、open 成功但进程没起来的回退）。
