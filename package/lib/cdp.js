/**
 * dsh-qoder-input v2 · Electron CDP 客户端（纯 Node，无原生依赖）。
 *
 * 流程：GET http://127.0.0.1:<port>/json/list → 找 type=page 且 url 含 qoder 的 target
 *      → 用 Node 22 内置全局 WebSocket 连 webSocketDebuggerUrl → Runtime.evaluate。
 *
 * 端口：环境变量 DSH_QODER_CDP_PORT，默认 9222（SPEC v2）。
 * 本模块不做任何页面语义，只负责发现/连接/收发/超时/关闭；页面脚本见 composer.js。
 */
import { QoderError } from './errors.js'

/** SPEC v2 默认端口。 */
export const DEFAULT_CDP_PORT = 9222
/** 覆盖端口的 DSH 环境变量名。 */
export const CDP_PORT_ENV = 'DSH_QODER_CDP_PORT'
/** HTTP 发现请求超时。 */
export const DEFAULT_HTTP_TIMEOUT_MS = 5_000
/** WebSocket 建连超时。 */
export const DEFAULT_WS_TIMEOUT_MS = 5_000
/** 单条 CDP 命令默认超时。 */
export const DEFAULT_RPC_TIMEOUT_MS = 10_000

/** 从环境变量解析 CDP 端口（非法值直接报 QODER_BAD_REQUEST）。 */
export function resolveCdpPort(env = process.env) {
  const raw = env ? env[CDP_PORT_ENV] : undefined
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_CDP_PORT
  const port = Number(String(raw).trim())
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new QoderError(
      'QODER_BAD_REQUEST',
      `${CDP_PORT_ENV} must be an integer between 1 and 65535, got ${JSON.stringify(raw)}.`,
    )
  }
  return port
}

/** CDP HTTP 端点，例如 http://127.0.0.1:9222。 */
export function cdpEndpoint(port = DEFAULT_CDP_PORT) {
  return `http://127.0.0.1:${port}`
}

function compactTargets(targets) {
  const list = (Array.isArray(targets) ? targets : []).filter((item) => item && typeof item === 'object')
  if (list.length === 0) return '<no targets>'
  return list
    .slice(0, 6)
    .map((item) => `${item.type ?? 'unknown'}:${String(item.url ?? item.title ?? '').slice(0, 120)}`)
    .join(' | ')
}

async function requestJson(url, { fetchImpl, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS, what } = {}) {
  const fetchFn = fetchImpl ?? globalThis.fetch
  if (typeof fetchFn !== 'function') {
    throw new QoderError('QODER_CDP_UNAVAILABLE', 'Global fetch is not available in this Node runtime, so the CDP endpoint cannot be reached.')
  }
  let response
  try {
    response = await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs) })
  } catch (error) {
    throw new QoderError(
      'QODER_CDP_UNAVAILABLE',
      `Cannot reach the Qoder CN CDP endpoint (${url}): ${error instanceof Error ? error.message : String(error)}. Qoder CN is most likely running without --remote-debugging-port; call qoder_bridge_enable_cdp with confirmed:true (or restart Qoder CN manually with the flag).`,
    )
  }
  if (!response || typeof response !== 'object') {
    throw new QoderError('QODER_CDP_UNAVAILABLE', `CDP endpoint ${url} returned an invalid response object.`)
  }
  if (response.ok === false || (typeof response.status === 'number' && response.status >= 400)) {
    throw new QoderError('QODER_CDP_UNAVAILABLE', `${what ?? 'CDP request'} ${url} returned HTTP ${response.status ?? 'error'}.`)
  }
  try {
    return await response.json()
  } catch (error) {
    throw new QoderError(
      'QODER_CDP_UNAVAILABLE',
      `${what ?? 'CDP request'} ${url} did not return valid JSON: ${error instanceof Error ? error.message : String(error)}.`,
    )
  }
}

/**
 * GET /json/list，返回 CDP target 数组。
 * @param {{ port?: number, fetchImpl?: typeof fetch, timeoutMs?: number }} [options]
 * @returns {Promise<Array<Record<string, unknown>>>}
 */
export async function discoverTargets(options = {}) {
  const port = options.port ?? DEFAULT_CDP_PORT
  const url = `${cdpEndpoint(port)}/json/list`
  const data = await requestJson(url, { fetchImpl: options.fetchImpl, timeoutMs: options.timeoutMs, what: 'CDP target list' })
  if (!Array.isArray(data)) {
    throw new QoderError('QODER_CDP_UNAVAILABLE', `CDP target list ${url} did not return a JSON array (got ${typeof data}).`)
  }
  return data
}

/**
 * SPEC v2 发现规则：type=page 且 url 含 qoder（大小写不敏感）。
 * @param {Array<Record<string, unknown>>} targets
 * @returns {Record<string, unknown> | null}
 */
export function findQoderTarget(targets) {
  const pages = (Array.isArray(targets) ? targets : []).filter((item) => item && item.type === 'page')
  return pages.find((item) => typeof item.url === 'string' && /qoder/i.test(item.url)) ?? null
}

/**
 * 轮询用：GET /json/version，可达返回 {available:true,version}，不可达返回 {available:false}（不抛错）。
 * @param {{ port?: number, fetchImpl?: typeof fetch, timeoutMs?: number }} [options]
 */
export async function probeCdpVersion(options = {}) {
  const port = options.port ?? DEFAULT_CDP_PORT
  const url = `${cdpEndpoint(port)}/json/version`
  try {
    const version = await requestJson(url, { fetchImpl: options.fetchImpl, timeoutMs: options.timeoutMs, what: 'CDP version probe' })
    return { available: true, version }
  } catch {
    return { available: false, version: null }
  }
}

/** 等待 WebSocket 进入 open 状态；失败/超时统一报 QODER_CDP_UNAVAILABLE。 */
function waitForWebSocketOpen(ws, timeoutMs, endpoint) {
  return new Promise((resolve, reject) => {
    let settled = false
    let timer = null
    const cleanup = () => {
      if (settled) return true
      settled = true
      if (timer !== null) clearTimeout(timer)
      ws.removeEventListener('open', onOpen)
      ws.removeEventListener('error', onError)
      ws.removeEventListener('close', onClose)
      return false
    }
    const fail = (message) => {
      if (cleanup()) return
      try {
        ws.close()
      } catch {
        // 已关闭/无法关闭都忽略。
      }
      reject(new QoderError('QODER_CDP_UNAVAILABLE', message))
    }
    const onOpen = () => {
      if (cleanup()) return
      resolve()
    }
    const onError = () => fail(`CDP WebSocket failed to open (${endpoint}). The Qoder page target may have gone away; retry or call qoder_bridge_enable_cdp again.`)
    const onClose = () => fail(`CDP WebSocket closed before it opened (${endpoint}). The Qoder page may be reloading; retry once.`)
    ws.addEventListener('open', onOpen)
    ws.addEventListener('error', onError)
    ws.addEventListener('close', onClose)
    timer = setTimeout(() => fail(`CDP WebSocket did not open within ${timeoutMs} ms (${endpoint}).`), timeoutMs)
  })
}

/**
 * 一个已连接的 CDP 会话。生命周期由调用方负责（withCdpSession 会自动 close）。
 */
export class CdpClient {
  /**
   * @param {WebSocket} ws
   * @param {{ target: Record<string, unknown>, port: number }} options
   */
  constructor(ws, { target, port }) {
    this.ws = ws
    this.target = target
    this.port = port
    this.endpoint = cdpEndpoint(port)
    this.nextId = 1
    /** @type {Map<number, { resolve: (value: unknown) => void, reject: (error: Error) => void, timer: ReturnType<typeof setTimeout>, method: string }>} */
    this.pending = new Map()
    this.closed = false
    this.onMessage = (event) => this.handleMessage(event && event.data)
    this.onClose = () => this.handleClose()
    this.onError = () => {}
  }

  /** 连一个 Qoder 页面 target（每次工具调用新建，用完 close）。 */
  static async connect(options = {}) {
    const port = options.port ?? DEFAULT_CDP_PORT
    const endpoint = cdpEndpoint(port)
    const targets = options.targets ?? (await discoverTargets({ port, fetchImpl: options.fetchImpl, timeoutMs: options.httpTimeoutMs }))
    const target = findQoderTarget(targets)
    if (!target) {
      throw new QoderError(
        'QODER_CDP_UNAVAILABLE',
        `CDP is reachable at ${endpoint}, but no Qoder page target was found (need type=page with "qoder" in its url). Available targets: ${compactTargets(targets)}. If Qoder CN was just started, wait a moment and retry; otherwise call qoder_bridge_enable_cdp with confirmed:true.`,
      )
    }
    const wsUrl = target.webSocketDebuggerUrl
    if (typeof wsUrl !== 'string' || wsUrl === '') {
      throw new QoderError('QODER_CDP_UNAVAILABLE', `Qoder page target ${String(target.id)} does not expose webSocketDebuggerUrl; cannot attach CDP.`)
    }
    const WebSocketImpl = options.WebSocketImpl ?? globalThis.WebSocket
    if (typeof WebSocketImpl !== 'function') {
      throw new QoderError('QODER_CDP_UNAVAILABLE', 'Global WebSocket is not available in this Node runtime (Node >= 22.19 is required).')
    }
    let ws
    try {
      ws = new WebSocketImpl(wsUrl)
    } catch (error) {
      throw new QoderError('QODER_CDP_UNAVAILABLE', `Failed to create a CDP WebSocket for ${wsUrl}: ${error instanceof Error ? error.message : String(error)}`)
    }
    await waitForWebSocketOpen(ws, options.wsTimeoutMs ?? DEFAULT_WS_TIMEOUT_MS, endpoint)
    const client = new CdpClient(ws, { target, port })
    client.attach()
    return client
  }

  attach() {
    this.ws.addEventListener('message', this.onMessage)
    this.ws.addEventListener('close', this.onClose)
    this.ws.addEventListener('error', this.onError)
  }

  detach() {
    try {
      this.ws.removeEventListener('message', this.onMessage)
      this.ws.removeEventListener('close', this.onClose)
      this.ws.removeEventListener('error', this.onError)
    } catch {
      // Fake/已关闭的 WebSocket 可能不支持 removeEventListener，忽略。
    }
  }

  handleMessage(raw) {
    if (typeof raw !== 'string' && !(raw instanceof Buffer)) return
    let message
    try {
      message = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'))
    } catch {
      return
    }
    if (!message || typeof message !== 'object') return
    const id = message.id
    if (typeof id !== 'number' || !this.pending.has(id)) return // 事件（无 id）直接忽略
    const entry = this.pending.get(id)
    this.pending.delete(id)
    clearTimeout(entry.timer)
    if (message.error) {
      const errorMessage = message.error.message ?? 'unknown CDP error'
      const code = message.error.code ?? 'error'
      entry.reject(new QoderError('QODER_EVALUATE_FAILED', `CDP ${entry.method} failed: ${errorMessage} (code ${code}).`))
      return
    }
    entry.resolve(message.result)
  }

  handleClose() {
    const error = new QoderError('QODER_CDP_UNAVAILABLE', 'CDP connection to Qoder CN closed before the command finished (the page may have reloaded or Qoder CN quit). Retry once.')
    this.markClosed(error)
  }

  markClosed(error) {
    if (this.closed) return
    this.closed = true
    this.detach()
    for (const [id, entry] of this.pending) {
      this.pending.delete(id)
      clearTimeout(entry.timer)
      entry.reject(error)
    }
  }

  /**
   * 发送一条 CDP 命令。
   * @param {string} method
   * @param {Record<string, unknown>} [params]
   * @param {{ timeoutMs?: number }} [options]
   * @returns {Promise<any>}
   */
  send(method, params = {}, options = {}) {
    if (this.closed) {
      return Promise.reject(new QoderError('QODER_CDP_UNAVAILABLE', 'CDP session is already closed.'))
    }
    if (typeof method !== 'string' || method === '') {
      return Promise.reject(new QoderError('QODER_BAD_REQUEST', 'CDP method must be a non-empty string.'))
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return
        this.pending.delete(id)
        reject(
          new QoderError(
            'QODER_CDP_TIMEOUT',
            `CDP ${method} did not answer within ${timeoutMs} ms. Qoder CN may be busy or the page may be unresponsive; retry once.`,
          ),
        )
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer, method })
      try {
        this.ws.send(JSON.stringify({ id, method, params }))
      } catch (error) {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(
          new QoderError(
            'QODER_CDP_UNAVAILABLE',
            `Failed to send CDP command ${method}: ${error instanceof Error ? error.message : String(error)}`,
          ),
        )
      }
    })
  }

  /**
   * Runtime.evaluate 封装：returnByValue + awaitPromise，返回页面里的值。
   * @param {string} expression
   * @param {{ timeoutMs?: number, awaitPromise?: boolean }} [options]
   */
  async evaluate(expression, options = {}) {
    if (typeof expression !== 'string' || expression === '') {
      throw new QoderError('QODER_BAD_REQUEST', 'Runtime.evaluate expression must be a non-empty string.')
    }
    const result = await this.send(
      'Runtime.evaluate',
      {
        expression,
        returnByValue: true,
        awaitPromise: options.awaitPromise !== false,
        userGesture: false,
      },
      { timeoutMs: options.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS },
    )
    if (result && result.exceptionDetails) {
      const details = result.exceptionDetails
      const description = details.exception && (details.exception.description || details.exception.value)
      const text = typeof description === 'string' && description !== '' ? description : details.text || 'unknown page exception'
      throw new QoderError('QODER_EVALUATE_FAILED', `Runtime.evaluate threw inside the Qoder page: ${String(text).split('\n')[0]}`)
    }
    const remote = result && result.result
    if (!remote || remote.type === 'undefined') return undefined
    return remote.value
  }

  /** 关闭会话；未完成的命令统一以 QODER_CDP_UNAVAILABLE 拒绝。 */
  close() {
    if (this.closed) return
    // 先 markClosed（置位 + 拒绝未完成命令 + 解绑监听），再真正关闭 socket，
    // 避免 ws.close() 同步触发 close 事件时 pending 没人拒绝。
    this.markClosed(new QoderError('QODER_CDP_UNAVAILABLE', 'CDP session closed.'))
    try {
      this.ws.close()
    } catch {
      // 忽略。
    }
  }
}

/**
 * 开一个 CDP 会话 → 执行 action(client) → 必然关闭。
 * @template T
 * @param {ConstructorParameters<typeof CdpClient.connect>[0]} options
 * @param {(client: CdpClient) => Promise<T>} action
 * @returns {Promise<T>}
 */
export async function withCdpSession(options, action) {
  const client = await CdpClient.connect(options)
  try {
    return await action(client)
  } finally {
    client.close()
  }
}
