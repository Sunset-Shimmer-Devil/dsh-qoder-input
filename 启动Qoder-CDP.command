#!/bin/bash
# 用 CDP 调试端口启动 Qoder CN，供 DSH 的 dsh-qoder-input 插件在后台控制输入框。
# 用法：双击本文件；或在终端执行 ./启动Qoder-CDP.command
# 说明：先优雅退出正在运行的 Qoder CN，再带 --remote-debugging-port 重新启动。
set -u
PORT="${DSH_QODER_CDP_PORT:-9222}"
echo "Qoder CN CDP 启动器（端口 $PORT）"
if pgrep -f "Qoder CN.app/Contents/MacOS/Qoder CN" >/dev/null 2>&1; then
  echo "→ 正在退出旧的 Qoder CN…"
  osascript -e 'tell application "Qoder CN" to quit' >/dev/null 2>&1 || pkill -TERM -f "Qoder CN.app/Contents/MacOS/Qoder CN" 2>/dev/null
  for i in $(seq 1 40); do
    pgrep -f "Qoder CN.app/Contents/MacOS/Qoder CN" >/dev/null 2>&1 || break
    sleep 0.25
  done
fi
# 关键：DSH 宿主环境里带 ELECTRON_RUN_AS_NODE=1，必须去掉，否则 Electron 会跑成 Node 模式
env -u ELECTRON_RUN_AS_NODE /usr/bin/open -a "Qoder CN" --args "--remote-debugging-port=$PORT"
for i in $(seq 1 60); do
  sleep 0.5
  if curl -s --max-time 1 "http://127.0.0.1:$PORT/json/version" >/dev/null 2>&1; then
    echo "✅ CDP 已就绪：http://127.0.0.1:$PORT"
    exit 0
  fi
done
echo "❌ CDP 端口未就绪，请检查 Qoder CN 是否成功启动"
exit 1
