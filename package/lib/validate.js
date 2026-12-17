/**
 * dsh-qoder-input v2 · 6 个工具的参数校验与归一化（纯函数，无 CDP / Host 依赖）。
 *
 * 单独成模块，便于 scripts/selftest.mjs 在无 DSH Host 环境时直接 import 测试。
 */
import { QoderError } from './errors.js'

/** qoder_input_type 允许的写入模式。 */
export const TYPE_MODES = Object.freeze(['append', 'replace'])

function asRecord(args) {
  if (args === undefined || args === null) return {}
  if (typeof args !== 'object' || Array.isArray(args)) {
    throw new QoderError('QODER_BAD_REQUEST', 'Tool arguments must be a JSON object.')
  }
  return args
}

function optionalBoolean(record, field, fallback = false) {
  const value = record[field]
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'boolean') {
    throw new QoderError('QODER_BAD_REQUEST', `"${field}" must be a boolean (true or false), got ${JSON.stringify(value)}.`, {
      field,
    })
  }
  return value
}

/** qoder_input_status：无参数。 */
export function normalizeStatusArgs(args) {
  asRecord(args)
  return {}
}

/**
 * qoder_input_type：text 必填且非空；mode 默认 append；allowFrontmost 默认 false。
 * @returns {{ text: string, mode: 'append' | 'replace', allowFrontmost: boolean }}
 */
export function normalizeTypeArgs(args) {
  const record = asRecord(args)
  const { text } = record
  if (typeof text !== 'string') {
    throw new QoderError('QODER_BAD_REQUEST', '"text" is required and must be a string.', { field: 'text' })
  }
  if (text.length === 0) {
    throw new QoderError(
      'QODER_BAD_REQUEST',
      '"text" must not be empty. Use qoder_input_clear to empty the composer, or pass real text to write.',
      { field: 'text' },
    )
  }
  const mode = record.mode === undefined || record.mode === null ? 'append' : record.mode
  if (!TYPE_MODES.includes(mode)) {
    throw new QoderError('QODER_BAD_REQUEST', `"mode" must be one of: ${TYPE_MODES.join(', ')}; got ${JSON.stringify(mode)}.`, {
      field: 'mode',
    })
  }
  return { text, mode, allowFrontmost: optionalBoolean(record, 'allowFrontmost', false) }
}

/** qoder_input_read：无参数。 */
export function normalizeReadArgs(args) {
  asRecord(args)
  return {}
}

/** qoder_input_clear：allowFrontmost 默认 false。 */
export function normalizeClearArgs(args) {
  return { allowFrontmost: optionalBoolean(asRecord(args), 'allowFrontmost', false) }
}

/**
 * qoder_input_send：confirmed 必须显式为 true（敏感操作，必须用户明确要求发送）。
 * @returns {{ confirmed: true, allowFrontmost: boolean }}
 */
export function normalizeSendArgs(args) {
  const record = asRecord(args)
  if (record.confirmed !== true) {
    throw new QoderError(
      'QODER_SUBMIT_NOT_CONFIRMED',
      'qoder_input_send requires "confirmed": true. Only set it after the user explicitly asks you to send / submit the message in this conversation — never infer it from context.',
      { field: 'confirmed' },
    )
  }
  return { confirmed: true, allowFrontmost: optionalBoolean(record, 'allowFrontmost', false) }
}

/**
 * qoder_bridge_enable_cdp：confirmed 必须显式为 true（会退出并重启 Qoder CN，属于敏感操作）。
 * @returns {{ confirmed: true }}
 */
export function normalizeEnableCdpArgs(args) {
  const record = asRecord(args)
  if (record.confirmed !== true) {
    throw new QoderError(
      'QODER_BAD_REQUEST',
      'qoder_bridge_enable_cdp requires "confirmed": true. It quits and restarts Qoder CN with a CDP debugging port, so only set it after the user explicitly asks to enable the bridge.',
      { field: 'confirmed' },
    )
  }
  return { confirmed: true }
}
