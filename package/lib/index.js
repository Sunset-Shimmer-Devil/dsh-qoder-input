/**
 * dsh-qoder-input v2 · Host 端插件入口。
 *
 * 架构（SPEC v2）：DSH Host → HTTP /json/list 找 Qoder 页面 → Node 内置 WebSocket
 * → CDP Runtime.evaluate → 在 Qoder CN 的页面里找聊天输入框并注入 DOM 事件。
 * 纯 Node，无原生二进制、无 TCC 依赖；不激活 App、不抢焦点、不移动光标。
 *
 * 注册 6 个模型可见工具：
 *   qoder_input_status        读桥接状态 / 输入框内容（只读）
 *   qoder_input_type          写入文字（DOM insertText，append/replace）
 *   qoder_input_read          读输入框文字（只读）
 *   qoder_input_clear         清空输入框
 *   qoder_input_send          提交消息（敏感，必须 confirmed:true）
 *   qoder_bridge_enable_cdp   一次性启用 CDP（敏感，必须 confirmed:true，会重启 Qoder）
 *
 * 红线（工作区约定，2026-11-02 修订）：
 *   - Qoder CN 是当前前台 App（页面 document.hasFocus()===true）时默认拒绝写操作；
 *     只有用户明确说「你来 / go ahead」时调用方才可传 allowFrontmost:true；
 *   - 绝不调用 Page.bringToFront、绝不激活 Qoder CN、绝不移动系统光标。
 */
import { defineTool } from '@deepseek-ai/dsh-tools'

import { buildToolSpecs, TOOL_NAMES } from './tools.js'

export const name = 'dsh-qoder-input'

/**
 * cordis 服务注入：与 dsh-english-voice / dsh-vibe-video-workbench 一致。
 * tools 服务在 apply 内用 ctx.inject 等待，避免 Host 启动时序问题。
 */
export const inject = ['connection']

function registerTools(toolsCtx) {
  for (const spec of buildToolSpecs()) toolsCtx.tools.register(defineTool(spec))
}

export function apply(ctx) {
  if (typeof ctx.inject === 'function') {
    ctx.inject(['tools'], (toolsCtx) => registerTools(toolsCtx))
    return
  }
  // 兼容没有 ctx.inject 的极老 cordis：直接注册。
  registerTools(ctx)
}

export { buildToolSpecs, TOOL_NAMES }
