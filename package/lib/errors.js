/**
 * dsh-qoder-input v2 · 统一错误码与错误对象。
 *
 * SPEC v2 固定 8 个错误码；Node 侧模块（cdp / composer / launcher / tools）只抛
 * QoderError，由 tools.js 统一翻译成「错误码 + 下一步该做什么」交给模型。
 */

/** SPEC v2 错误码 → 含义（中文，供文档与调试阅读）。 */
export const ERROR_CODES = Object.freeze({
  QODER_CDP_UNAVAILABLE: 'CDP 调试端口不可用（Qoder 未带 --remote-debugging-port 启动，或没有 Qoder 页面 target）',
  QODER_NOT_RUNNING: 'Qoder CN 未运行',
  QODER_COMPOSER_NOT_FOUND: 'CDP 页面里没有找到聊天输入框',
  QODER_FRONTMOST: 'Qoder CN 正被用户使用（document.hasFocus()===true），按红线拒绝',
  QODER_SUBMIT_NOT_CONFIRMED: 'submit 缺少 confirmed=true',
  QODER_BAD_REQUEST: '工具参数或环境变量非法',
  QODER_EVALUATE_FAILED: '页面 Runtime.evaluate 失败，或写入后回读校验失败',
  QODER_CDP_TIMEOUT: 'CDP 命令在超时时间内没有响应',
})

/** 只在出现意料之外错误时使用的内部码（不属于 SPEC v2 对外错误码）。 */
export const INTERNAL_ERROR_CODE = 'QODER_INTERNAL_ERROR'

/** 每个错误码对应的「下一步」提示（英文，直接给模型读）。 */
export const ERROR_GUIDANCE = {
  QODER_CDP_UNAVAILABLE:
    'Qoder CN is probably running without a CDP debugging port. Call qoder_bridge_enable_cdp with {"confirmed":true} once (it restarts Qoder CN with --remote-debugging-port). Do not retry the write before CDP is available.',
  QODER_NOT_RUNNING:
    'Qoder CN (com.qodercn.app) is not running. Ask the user to start it (or call qoder_bridge_enable_cdp, which launches it with the debugging port), then retry.',
  QODER_COMPOSER_NOT_FOUND:
    'No chat input box was found on the CDP page. Make sure Qoder CN is showing a conversation page with the message composer visible, then retry.',
  QODER_FRONTMOST:
    'Qoder CN is the frontmost app, so the user is actively using it (workspace red line: never touch the app the user is using). Stop here: wait until the user switches away from Qoder CN, then retry. Only pass allowFrontmost:true if the user has explicitly told you in this conversation that you may control Qoder while it is in front (for example said "你来" / "go ahead").',
  QODER_SUBMIT_NOT_CONFIRMED:
    'qoder_input_send / qoder_bridge_enable_cdp require an explicit user confirmation. Ask the user first, then retry with confirmed:true.',
  QODER_BAD_REQUEST:
    'Check the tool arguments (text / mode / allowFrontmost / confirmed) and the DSH_QODER_CDP_PORT environment value, then retry.',
  QODER_EVALUATE_FAILED:
    'The page-side operation failed or could not be verified. Call qoder_input_read to inspect the composer, decide whether to retry, and never claim success without a verified result.',
  QODER_CDP_TIMEOUT:
    'A CDP command did not answer in time. Qoder CN may be busy or the page may be unloading; retry once, then ask the user to check Qoder CN.',
}

/**
 * 插件唯一的错误类型：code 来自 SPEC v2，message 是模型/用户可读说明。
 */
export class QoderError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {Record<string, unknown>} [details]
   */
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'QoderError'
    this.code = code
    this.details = details
  }
}

/** 判断是否插件自己的错误（用于错误映射分支）。 */
export function isQoderError(error) {
  return error instanceof QoderError || (error != null && typeof error === 'object' && error.name === 'QoderError' && typeof error.code === 'string')
}

/** 把任意错误格式化成「CODE: message + Next step」文本。 */
export function describeQoderError(error) {
  const code = error && typeof error.code === 'string' && error.code !== '' ? error.code : INTERNAL_ERROR_CODE
  const message = error instanceof Error ? error.message : String(error)
  const hint = ERROR_GUIDANCE[code]
  return hint ? `${code}: ${message}\nNext step: ${hint}` : `${code}: ${message}`
}

/**
 * 工具 execute 的最终错误出口：保留 code 供测试/宿主识别，绝不把原始异常直接抛给 Host。
 * @param {unknown} error
 * @returns {Error}
 */
export function toToolError(error) {
  const wrapped = new Error(describeQoderError(error))
  wrapped.name = 'QoderInputError'
  if (isQoderError(error)) {
    wrapped.code = error.code
    if (error.details && typeof error.details === 'object') wrapped.details = error.details
  } else if (error && typeof error === 'object' && typeof error.code === 'string') {
    wrapped.code = error.code
  } else {
    wrapped.code = INTERNAL_ERROR_CODE
  }
  return wrapped
}
