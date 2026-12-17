# dsh-qoder-input · DSH ↔ Qoder CN 输入桥

让 **DeepSeek Harness（DSH）** 控制 macOS 上 **Qoder CN**（Qoder 中国版，bundleId `com.qodercn.app`）的聊天输入框：查看状态、写入文字、读取、清空，以及在用户明确确认后发送。

全部通过 **Electron CDP**（`--remote-debugging-port`）在 DOM 层完成：不需要 Qoder 到前台、不抢焦点、不移动系统光标、不需要「辅助功能」授权。

## 提供的工具

| 工具 | 说明 |
| --- | --- |
| `qoder_input_status` | 读取 CDP 状态、输入框内容与前台状态 |
| `qoder_input_type` | 向输入框写入文字（`append` / `replace`） |
| `qoder_input_read` | 读取输入框当前内容 |
| `qoder_input_clear` | 清空输入框 |
| `qoder_input_send` | 提交输入框（需 `confirmed: true`） |
| `qoder_bridge_enable_cdp` | 退出 Qoder 并带调试端口重启（需 `confirmed: true`） |

## 环境要求

- macOS + Qoder CN 已安装
- Node.js ≥ 22.19.0（需要内置全局 `WebSocket` 与 `fetch`）
- Qoder CN 处于「带调试端口」运行状态（首次用 `qoder_bridge_enable_cdp` 建立）

## 安装

`package/` 是插件源码，`dist/` 里是打包好的 tarball（`dsh-qoder-input-1.1.2.tgz`）。在 DSH 里通过插件管理安装本地 tarball：

```text
plugin_manager({ action: "install_bundle", target: "<绝对路径>/dist/dsh-qoder-input-1.1.2.tgz" })
```

返回 `applied` 表示已生效；返回 `restart-required` 时按提示重启 Harness。

## 文档

- [INSTALL.md](INSTALL.md) — 实装说明、首次启用 CDP、验收证据
- [package/README.md](package/README.md) — 完整原理、工具参数、错误码、故障排查
- [SPEC.md](SPEC.md) — 规格说明
- [verify/report.md](verify/report.md) — 端到端验证报告

## 许可

MIT（见 [LICENSE](LICENSE) 与 [package/package.json](package/package.json)）。
