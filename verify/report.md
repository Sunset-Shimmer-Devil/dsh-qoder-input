# 验收报告：DSH 控制 Qoder CN 输入框

日期：2026-11-23 23:00–23:26（Asia/Shanghai）
结论：**已实装并通过端到端验收**。DeepSeek Harness 现在可以在后台把文字写进 Qoder CN 的聊天输入框，
不激活 App、不抢焦点、不移动系统光标。

## 一、环境

| 项 | 值 |
| --- | --- |
| macOS | 15.0.1（x86_64 Intel） |
| Qoder CN | 0.5.17（bundleId `com.qodercn.app`，Electron 43.8.4 / Chrome 150） |
| DSH Desktop | 0.14.0 |
| Node（宿主自带） | v24.21.0 |
| 插件 | `dsh-qoder-input@1.1.0`（安装于 Desktop Profile） |

## 二、方案选择（先找现成方案，再自研）

用户要求「先去 GitHub 找方案，找不到再自己实现」。检索结论：

| 候选方案 | 来源 | 实测结果 |
| --- | --- | --- |
| 官方 Deeplink 预填输入框 | https://docs.qoder.cn/user-guide/deeplinks.md | 文档要求 scheme `qoder-cn-ide`，本机 0.5.17 只注册了 `qoder-cn`；`open` 会**激活 App 抢焦点**，实测未预填。放弃作为主通道 |
| VS Code 扩展 `workbench.action.chat.open` | microsoft/vscode#210819 / xpl.chat-uri | Qoder 不是 VS Code 扩展宿主，自研 chat UI，无此 command |
| macOS Accessibility（AXValue / AXSelectedText / 焦点+键盘） | trycua/cua#2081 等 | **全部无效**：AX 写值假成功（React 不认）；后台设不上焦点；定向键盘事件被排队，等 App 下次激活才灌入（会污染输入框）。实测截图确认输入框仍为空 |
| **Electron CDP（`--remote-debugging-port`）** | Electron 标准调试协议 | **可用**：DOM 级注入，不需要前台、不抢焦点、无 TCC 依赖 |

因此最终方案：**DSH 插件 + Electron CDP**，用 `document.execCommand('insertText')` 触发真实
`beforeinput/input` 事件，让 Qoder 的 React 受控输入框接受文字。

## 三、实装内容

- 插件包：`qoder-bridge/package/`（源码）→ `dist/dsh-qoder-input-1.1.0.tgz`（10 个文件，27 KB）
- 安装位置：`~/Library/Application Support/dsh-desktop/harness/profiles/desktop/node_modules/dsh-qoder-input`
- 已生成 generation：`dsh-qoder-input+1.1.0+00d5ac1677fe`
- 6 个模型可见工具：
  `qoder_input_status` / `qoder_input_type` / `qoder_input_read` / `qoder_input_clear` /
  `qoder_input_send`（敏感，需 confirmed）/ `qoder_bridge_enable_cdp`（敏感，需 confirmed）
- 兼容启动器：`qoder-bridge/启动Qoder-CDP.command`（双击即带调试端口启动 Qoder）

## 四、验收步骤与结果

| # | 操作 | 期望 | 实际 | 结论 |
| --- | --- | --- | --- | --- |
| 1 | `qoder_bridge_enable_cdp(confirmed:true)`（1.0.0） | 退出并带端口重启 | 失败：`open` 继承了宿主 `ELECTRON_RUN_AS_NODE=1`，Qoder 以 Node 模式启动后立即退出 | ❌ → 已修复 |
| 2 | 修复后从已安装包直接调用 `launchQoder(9222)` | CDP 就绪 | `method=open, envSanitized=true, removedEnv=[ELECTRON_RUN_AS_NODE]`，**1 秒内** `/json/version` 就绪 | ✅ |
| 3 | Qoder 进程环境检查 | 无 `ELECTRON_RUN_AS_NODE` | `ps eww` 计数 0 | ✅ |
| 4 | `qoder_input_status` | 找到 composer | `tagName=DIV role=textbox contentEditable=true`，`rect 401,636,766×52`，strategy=contenteditable | ✅ |
| 5 | `qoder_input_type`（replace，中文+emoji） | 写入并校验 | `channel=cdp-insertText`、`verified=true`、`valueLength=60`；**截图确认输入框显示文字且发送按钮变绿（React 已接收）** | ✅ |
| 6 | `qoder_input_read` | 返回当前文字 | 返回同一段文字，60 字符 | ✅ |
| 7 | `qoder_input_type` 不带 `allowFrontmost`，Qoder 在前台 | 拒绝 | `QODER_FRONTMOST` + 红线说明 | ✅ |
| 8 | `qoder_input_clear` | 清空并校验 | `verified=true`、`value=""`、`valueLength=0`；截图确认输入框恢复占位符 | ✅ |
| 9 | `qoder_input_send(confirmed:false)` | 拒绝 | `QODER_SUBMIT_NOT_CONFIRMED` | ✅ |
| 10 | 第二次完整验收（重启后新 target） | 再次写入/清空 | `verified=true`，37 字符，清空后 0 | ✅ |
| 11 | 插件自测 `node scripts/selftest.mjs` | 全绿 | `SELFTEST_OK 60/60`（含 3 个新回归用例：环境变量清理、open 传干净 env、open 后进程没起来时回退 direct-exec） | ✅ |

截图证据：

- `verify/e2e-typed.png` / `verify/e2e-typed-crop.png`：第一次验收，输入框显示 DSH 写入的文字、发送按钮变绿
- `verify/e2e-cleared.png` / `verify/e2e-cleared-crop.png`：清空后恢复占位符

## 五、已知限制

1. **Qoder 每次冷启动默认没有调试端口**。需要：
   - 重启 Harness 后调用 `qoder_bridge_enable_cdp({"confirmed":true})`；或
   - 双击 `qoder-bridge/启动Qoder-CDP.command`；
   - 不启用时写操作会返回 `QODER_CDP_UNAVAILABLE` 并给出下一步提示。
2. **当前运行中的 Host 仍持有 1.0.0 的模块缓存**：本次会话里 `qoder_bridge_enable_cdp` 仍是旧代码
   （会重现第 1 行的问题）。**重启一次 Harness** 后即加载 1.1.0 修复版。输入类工具（type/read/clear）
   两版逻辑相同，不受影响，只要 CDP 已经开着就能用。
3. `qoder_input_send` 只验证了「未确认时拒绝」；**没有真的提交过消息**（避免打扰用户 Qoder 会话）。
   首次真用时请留意工具返回的 `verified` 与 `before/after` 文字。
4. composer 空状态含一个零宽空格（ZWSP），所以 `qoder_input_status` 在空输入框时可能报
   `valueLength=1`，属正常现象。
5. CDP 端口监听在 `127.0.0.1`，仅本机可访问；启用期间本机任意进程理论上可用它控制 Qoder，属已知取舍。
6. 重启 Qoder 会丢失未发送的草稿文字（Qoder 会话本身会保留）。

## 六、回滚

```bash
# 卸载插件
# （在 DSH 里）plugin_manager action=remove_bundle target=dsh-qoder-input
# 或还原到不带调试端口启动：正常退出 Qoder，再从 Dock/启动台打开即可
```

## 七、复现命令

```bash
# 重新构建/自测
cd qoder-bridge/package && node scripts/selftest.mjs
# 重新打包
npm pack --pack-destination ../dist
# 手工启用 CDP
open -a "Qoder CN" --args --remote-debugging-port=9222   # 需在干净 shell/en 里，见 launcher.js
curl -s http://127.0.0.1:9222/json/version
```
