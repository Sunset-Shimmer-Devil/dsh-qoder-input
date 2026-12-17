# DSH → Qoder CN 输入框桥接 · 实装说明

**已实装**：DeepSeek Harness 现在能控制 Qoder CN（`com.qodercn.app`）的聊天输入框写入文字，
全程在后台完成——不激活 Qoder、不抢焦点、不移动系统光标。

- 插件：`dsh-qoder-input@1.1.2`，安装在 DSH Desktop Profile
- 工具：`qoder_input_status` / `qoder_input_type` / `qoder_input_read` / `qoder_input_clear` /
  `qoder_input_send` / `qoder_bridge_enable_cdp`
- 验收证据：`verify/report.md`、`verify/e2e-typed*.png`、`verify/e2e-cleared*.png`

## 一、怎么用（用户视角）

直接跟 DSH 说就行，例如：

- 「把这段文字打进 Qoder 的输入框：帮我重构这个函数」
- 「看看 Qoder 输入框里现在写了什么」
- 「清空 Qoder 输入框」
- 「把这句发到 Qoder」（发送是敏感动作，需要你明确要求）

模型会自动调用对应工具，并在返回里给出 `verified`、`valueLength`、`frontmost`，可以核对是否真的写进去。

## 二、一次性启用 CDP（重要）

Qoder 只有在带 `--remote-debugging-port=9222` 启动时，DSH 才能控制它的输入框。
**Qoder 每次冷启动默认没有这个开关**，二选一启用：

1. **让 DSH 来做**：我（或你在任何会话里）说一句「启用 Qoder 调试端口」，模型调用
   `qoder_bridge_enable_cdp({"confirmed":true})`——它会优雅退出 Qoder 再带端口重启，
   macOS 可能弹一次「DSH Desktop 想要控制 Qoder CN」的自动化授权，点允许即可。
2. **自己双击** `qoder-bridge/启动Qoder-CDP.command`（终端脚本，作用同上）。

未启用时，写操作会返回 `QODER_CDP_UNAVAILABLE`，并提示你先启用，不会误写。

> 注：`qoder_bridge_enable_cdp` 的第 1 版有一个环境变量 bug（`open` 会把宿主
> `ELECTRON_RUN_AS_NODE=1` 传给 Qoder，导致 Electron 跑成 Node 模式后立即退出）。
> 1.1.0 已修复并加了回归测试；1.1.1 修复「发送」误点旧消息编辑按钮；1.1.2 修复输入框定位（优先视口内可见的底部输入框）。
> 升级后**需要重启一次 Harness**（当前 Host 仍持有旧模块缓存），重启后发送按钮选择即为新版逻辑。**当前正在运行的 Harness 进程仍持有旧模块缓存，
> 重启一次 Harness 后该工具即为修复版**；输入类工具不受影响。

## 三、依赖与权限

- 不需要额外安装任何依赖（纯 Node 22+ 内置 `fetch`/`WebSocket`）。
- 不需要给 DSH 或任何新二进制授予「辅助功能」权限（这条路线不碰 AX）。
- 只需要 Qoder 以调试端口启动；端口只监听 `127.0.0.1`。

## 四、红线（照旧执行）

- Qoder CN 是你的**前台 App** 时，写操作默认拒绝（`QODER_FRONTMOST`），等你切走；
  只有你在对话里明确说「你来/可以」时才允许 `allowFrontmost:true`。
- 发送消息属于敏感动作，必须你明确要求，工具才会带 `confirmed:true` 提交。
- 本方案不激活 App、不抢焦点、不移动系统光标；启用 CDP 的那次重启是唯一会动 Qoder 进程的动作。

## 五、目录

```
qoder-bridge/
├── SPEC.md                       # 协议与两版方案（v1 AX 失败记录 + v2 CDP）
├── INSTALL.md                    # 本文件
├── 启动Qoder-CDP.command          # 手工启用 CDP 的启动器
├── package/                      # 插件源码
│   ├── lib/{index,cdp,composer,launcher,tools,validate,errors}.js
│   ├── scripts/selftest.mjs      # 60 项自测（node scripts/selftest.mjs）
│   ├── cordis.patch.yml
│   └── README.md
├── dist/dsh-qoder-input-1.1.2.tgz
├── native/                       # v1 的 AX 原生 helper（已被 CDP 取代，仅留档）
└── verify/                       # 验收报告与截图
```

## 六、维护与回滚

- 重新打包安装：`cd package && node scripts/selftest.mjs && npm pack --pack-destination ../dist`，
  然后 `plugin_manager install_bundle`（同版本需先 `remove_bundle`）。
- 卸载：`plugin_manager action=remove_bundle target=dsh-qoder-input`。
- 关闭调试端口：正常退出 Qoder，再从 Dock 重新打开（不带参数）即可。
- 重新验证：`qoder_input_status` 应返回 `composerFound:true`。
