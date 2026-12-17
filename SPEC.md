# qoder-input 桥接规范 v1

目标：让 DeepSeek Harness 能**在不抢焦点、不干扰用户**的前提下，向 macOS 上的
`Qoder CN`（bundleId `com.qodercn.app`）聊天输入框写入文字、读取/清空输入框，
并在明确确认时才提交。

架构：

```
DSH Host (Node)
  └─ 插件 dsh-qoder-input  (lib/index.js)
        └─ spawn  native/qoder-input/bin/qoder-input
              └─ macOS Accessibility API → Qoder CN (Electron/Chromium web UI)
```

原生 helper 由 DSH Host 作为子进程启动，因此 TCC「辅助功能」授权继承 DSH Desktop
（已在目标机上验证 `AXIsProcessTrusted == true`）。

## 1. 原生 helper 协议

可执行文件：包内 `native/qoder-input/bin/qoder-input`。

调用方式（一次性）：

- stdin 写入**一行** JSON 请求；
- 进程向 stdout 输出**一行** JSON 响应；
- 退出码：`0` 成功，`2` 业务错误（stdout 仍是 JSON）。

请求公共字段：`{"protocolVersion":1,"command":"...", ...}`。

成功响应：

```json
{ "ok": true, "value": { ... } }
```

失败响应：

```json
{ "ok": false, "error": { "code": "QODER_INPUT_NOT_FOUND", "message": "人类可读说明" } }
```

### 1.1 `health`

```json
{"protocolVersion":1,"command":"health"}
```

value：

```json
{
  "helperVersion": "1.0.0",
  "accessibility": "granted" | "denied",
  "screenRecording": "granted" | "denied",
  "darwin": true
}
```

### 1.2 `status`

```json
{"protocolVersion":1,"command":"status"}
```

value：

```json
{
  "app": {
    "running": true,
    "pid": 1618,
    "bundleId": "com.qodercn.app",
    "frontmost": false,
    "active": false
  },
  "window": { "title": "Qoder CN", "frame": {"x":399,"y":260,"width":1320,"height":800} },
  "input": {
    "found": true,
    "role": "AXTextArea",
    "subrole": "",
    "placeholder": "长按鼠标语音输入文字",
    "frame": {"x":..,"y":..,"width":..,"height":..},
    "value": "当前输入框文字",
    "valueLength": 8,
    "path": "W0/0/1/...",
    "valueSettable": true,
    "selectedTextSettable": true
  },
  "candidateCount": 2
}
```

未找到输入框时 `input.found=false`，其余字段省略；`app.running=false` 时只返回 app。

### 1.3 `candidates`

调试用：列出所有被判为「可编辑候选」的元素，按评分降序。

```json
{"protocolVersion":1,"command":"candidates"}
```

value：

```json
{ "candidates": [ { "role":"AXTextArea","subrole":"","placeholder":"...","frame":{...},
                    "valueLength":0,"valueSettable":true,"selectedTextSettable":true,
                    "path":"W0/...","score":95,"inBottomHalf":true,"width":900 } ] }
```

### 1.4 `type`

```json
{
  "protocolVersion": 1,
  "command": "type",
  "text": "要写入的文字",
  "mode": "append" | "replace",
  "allowFrontmost": false
}
```

- `mode=append`（默认）：不破坏已有文字，先定位到末尾再插入。
- `mode=replace`：清空输入框后写入。
- `allowFrontmost=false`（默认）：若 Qoder CN 是系统前台 App，直接拒绝，返回
  `QODER_FRONTMOST`。（工作区红线：用户正在用的 App 绝对不碰。）
- 绝不激活 / AXRaise / 不移动系统光标。

value：

```json
{
  "channel": "accessibility-selected-text" | "accessibility-value" | "keyboard",
  "input": { "value": "写入后的输入框文字", "valueLength": 12, "placeholder": "...", "role": "AXTextArea" },
  "verified": true,
  "frontmost": false,
  "elapsedMs": 120
}
```

`verified` 表示写入后重新读取 AX 值，确认包含期望文本。

### 1.5 `read`

```json
{"protocolVersion":1,"command":"read"}
```

value：`{ "input": { ... 同 status.input ... } }`

### 1.6 `clear`

同 `type`，但等价于 `mode=replace` 且 `text=""`。

```json
{"protocolVersion":1,"command":"clear","allowFrontmost":false}
```

value 同 `type`。

### 1.7 `submit`（高风险，必须显式确认）

```json
{"protocolVersion":1,"command":"submit","confirmed":true,"allowFrontmost":false}
```

- `confirmed` 不为 `true` → 返回 `QODER_SUBMIT_NOT_CONFIRMED`，不做任何事。
- 首选：找到发送按钮（AXButton，description/title 命中「发送 / Send / 提交」等）并 AXPress；
  找不到时回退为向 Qoder 进程定向发送 Return 键事件。
- 不激活 App。

value：`{ "channel":"accessibility-press" | "keyboard-return", "button": {"role":"AXButton","description":"发送"}, "frontmost": false }`

## 2. 错误码

| code | 含义 |
| --- | --- |
| `QODER_BAD_REQUEST` | 请求 JSON 或字段非法 |
| `QODER_ACCESSIBILITY_DENIED` | 当前进程没有辅助功能授权 |
| `QODER_NOT_RUNNING` | Qoder CN 未运行 |
| `QODER_FRONTMOST` | Qoder CN 正被用户使用（前台），按红线拒绝 |
| `QODER_NO_WINDOW` | 应用在运行但没有主窗口 |
| `QODER_INPUT_NOT_FOUND` | 没找到聊天输入框（例如当前不在对话页） |
| `QODER_VERIFY_FAILED` | 写入后回读校验失败 |
| `QODER_ACTION_BLOCKED` | 系统拒绝了 AX 写入 / 按键 |
| `QODER_SUBMIT_NOT_CONFIRMED` | submit 缺少 confirmed=true |

## 3. DSH 插件对外工具

插件名 `dsh-qoder-input`，提供 5 个模型可见工具：

| 工具 | 风险 | 说明 |
| --- | --- | --- |
| `qoder_input_status` | read | Qoder 是否运行/前台、输入框是否找到、当前值 |
| `qoder_input_type` | write | 写入文字（append/replace），返回回读校验 |
| `qoder_input_read` | read | 读取输入框当前文字 |
| `qoder_input_clear` | write | 清空输入框 |
| `qoder_input_send` | **write+sensitive** | 提交；必须 `confirmed:true`，默认拒绝 |

公共约定：

- 工具不得激活 Qoder CN，不得抢焦点，不得移动系统光标。
- 命中 `QODER_FRONTMOST` 时，工具返回错误并提示：用户正在使用 Qoder CN，
  需等用户切走，或在用户明确说「你来」后由调用方传 `allowFrontmost:true`。
- 工具结果要带上 `frontmost`、`channel`、`verified`、`valueLength` 等可核对字段。

## 4. 目录

```
qoder-bridge/
├── SPEC.md                  ← 本文件
├── native/qoder-input/      ← Swift 源码 + build.sh（Lead 负责）
├── package/                 ← npm 包源码（teammate 负责）
│   ├── package.json
│   ├── cordis.patch.yml
│   ├── lib/index.js
│   ├── native/qoder-input/bin/qoder-input   ← 构建时拷入
│   └── README.md
├── dist/                    ← npm pack 产物
└── verify/                  ← 实测证据
```

---

# SPEC v2（2026-11-23 22:55 实测后修订，取代 v1 的原生 helper 架构）

## 为什么改

在本机（macOS，Qoder CN 0.5.17 / Electron，bundleId `com.qodercn.app`）实测：

| 方案 | 实测结果 |
| --- | --- |
| AX 写 `AXValue` / `AXSelectedText` | Chromium React 输入框**拒绝**：AX 返回成功，界面仍为空（与 trycua/cua#2081 一致） |
| AX 设焦点 `AXFocused` + 定向 `CGEventPostToPid` 键盘 | 后台时**焦点设不上**；键盘事件被排队，等 App 下次被激活时才一次性灌进去（危险：会污染用户输入框） |
| AXPress / 定向鼠标点击 + 键盘 | 同样无效 |
| 官方 Deeplink `qoder-cn://.../chat?text=` | 该版本注册 scheme 只有 `qoder-cn`（文档写 `qoder-cn-ide`）；`open` 会**激活 App 抢焦点**，且未观察到预填 |
| **Electron CDP（`--remote-debugging-port`）** | **可用**：启动日志 `DevTools listening on ws://127.0.0.1:PORT/...`。DOM 级注入，不需要 App 前台、不抢焦点、不移动光标、无需 TCC 授权 |

关键坑（务必写进文档）：

1. DSH 宿主环境里有 `ELECTRON_RUN_AS_NODE=1`。**直接 exec Qoder 二进制会继承它**，
   导致 Electron 以 Node 模式运行并报 `bad option: --remote-debugging-port`。
   必须在子进程 env 里删掉 `ELECTRON_RUN_AS_NODE`（或改用 `open -a`，让 launchd 用干净环境）。
2. Qoder 是单实例：已有实例在跑时，带 flag 的新实例会立即退出。启用 CDP 必须
   **先退出旧实例，再带 `--remote-debugging-port=<port>` 重新启动**。
3. 端口默认 `9222`，可用环境变量 `DSH_QODER_CDP_PORT` 覆盖。

## v2 架构

```
DSH Host (Node 22，插件 dsh-qoder-input)
  └─ HTTP GET http://127.0.0.1:9222/json/list   找 Qoder 页面 target
  └─ WebSocket（Node 内置全局 WebSocket）→ CDP 目标
        · Runtime.evaluate  ← 找输入框 / 读写内容 / 点发送
        · 注入文本用 document.execCommand('insertText')（会真实触发 beforeinput/input，
          React/Angular 受控组件能收到），不用 el.value= 直赋
```

## v2 工具

| 工具 | 风险 | 说明 |
| --- | --- | --- |
| `qoder_input_status` | read | App 是否运行、CDP 端口、页面 target、输入框是否找到、当前文字、App 是否前台 |
| `qoder_input_type` | write | `text` + `mode=append\|replace` + `allowFrontmost`；DOM 注入并回读校验 |
| `qoder_input_read` | read | 读输入框当前文字 |
| `qoder_input_clear` | write | 清空 |
| `qoder_input_send` | sensitive | 点发送按钮 / Enter；必须 `confirmed:true` |
| `qoder_bridge_enable_cdp` | sensitive | 退出 Qoder → 带调试端口重启 → 等端口就绪；必须 `confirmed:true` |

### 前台判定（v2）

CDP 能在 App 处于后台时静默写入。但工作区红线要求「用户正在用的 App 绝对不碰」，
所以：

- 用 `Runtime.evaluate` 读 `document.hasFocus()`（Qoder 窗口是否真的在前台被用户使用）
  和 `document.visibilityState`。
- `hasFocus()===true` 且调用方没有显式 `allowFrontmost=true` → 拒绝，返回
  `QODER_FRONTMOST`，提示等用户切走或用户明确说「你来」后重试。
- 绝不调用 `Page.bringToFront`、绝不 activation。

### 输入框识别（初版启发式，实测后校准）

在页面里按优先级找：

1. `textarea[placeholder*="输入"]`、`textarea[placeholder*="发送"]`、`textarea` 且可见、宽 > 300；
2. `[contenteditable="true"][role="textbox"]`、`.ProseMirror`；
3. 兜底：所有可见 `textarea` / `[contenteditable]` 里位于视口下半部、宽度最大的那个。

返回 element 的 `tagName/placeholder/rect/value` 便于校准。发送按钮：
`button[aria-label*="发送"]`、`[data-testid*="send"]`、最后是 composer 容器内最后一个可点按钮。

## v2 打包

纯 JS，无原生二进制、无 TCC 依赖。package `files` 只要 `lib/`、`cordis.patch.yml`、`README.md`。
