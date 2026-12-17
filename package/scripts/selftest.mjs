#!/usr/bin/env node
/**
 * selftest.mjs —— dsh-qoder-input v2 自测（依赖注入式，不需要 DSH Host / 真实 Qoder / 真实 CDP）。
 *
 * 覆盖：
 *   - lib/cdp.js：端口解析、target 发现、WebSocket 连接、Runtime.evaluate、
 *     CDP 错误/超时/关闭、withCdpSession
 *   - lib/composer.js：页面脚本关键点（execCommand insertText / hasFocus 守卫）、
 *     读/写/清空/发送的 host 侧结果校验与 SPEC 错误码
 *   - lib/launcher.js：quit → launch(--remote-debugging-port) → 等 /json/version、
 *     ELECTRON_RUN_AS_NODE 清理、已启用快速路径、超时/退出失败
 *   - lib/validate.js：6 个工具参数校验与默认值
 *   - lib/tools.js：6 个工具注册、参数校验、错误映射（用 stub cdp client / stub launcher）
 *   - 静态检查：package.json v2 字段、index.js 入口约定、v1 helper/native 已删除
 *
 * 运行：node scripts/selftest.mjs
 * 通过时输出：SELFTEST_OK n/n
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  CdpClient,
  DEFAULT_CDP_PORT,
  CDP_PORT_ENV,
  cdpEndpoint,
  discoverTargets,
  findQoderTarget,
  probeCdpVersion,
  resolveCdpPort,
  withCdpSession,
} from '../lib/cdp.js'
import {
  clearComposer,
  clearScript,
  locateComposer,
  pageExpression,
  probePage,
  readComposer,
  submitComposer,
  submitScript,
  typeIntoComposer,
  typeScript,
} from '../lib/composer.js'
import { QoderError, describeQoderError, toToolError } from '../lib/errors.js'
import {
  APP_BUNDLE_ID,
  enableCdp,
  isQoderRunning,
  launchQoder,
  quitQoder,
  sanitizeLaunchEnv,
  waitForCdpReady,
} from '../lib/launcher.js'
import { buildToolSpecs, TOOL_NAMES } from '../lib/tools.js'
import {
  normalizeClearArgs,
  normalizeEnableCdpArgs,
  normalizeReadArgs,
  normalizeSendArgs,
  normalizeStatusArgs,
  normalizeTypeArgs,
} from '../lib/validate.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const PACKAGE_ROOT = dirname(HERE)

let passed = 0
let failed = 0
const failures = []

function indent(text) {
  return String(text)
    .split('\n')
    .map((line) => `    ${line}`)
    .join('\n')
}

async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`ok ${passed} - ${name}`)
  } catch (error) {
    failed += 1
    failures.push({ name, error })
    console.error(`not ok ${passed + failed} - ${name}`)
    console.error(indent(error && error.stack ? error.stack : String(error)))
  }
}

/** 把 promise 收敛成 { ok, value } / { ok:false, error }，避免断言自身被 catch 吞掉。 */
async function settlePromise(promise) {
  try {
    return { ok: true, value: await promise }
  } catch (error) {
    return { ok: false, error }
  }
}

/** 断言 promise 以指定 QoderError.code 拒绝，并返回该错误。 */
async function expectQoderError(promise, expectedCode) {
  const outcome = await settlePromise(promise)
  assert.equal(outcome.ok, false, `expected QoderError ${expectedCode}, but the call resolved: ${JSON.stringify(outcome.value)}`)
  const error = outcome.error
  assert.ok(error instanceof QoderError, `expected QoderError, got ${error && error.name}: ${error && error.message}`)
  assert.equal(error.code, expectedCode, `expected code ${expectedCode}, got ${error.code}: ${error.message}`)
  return error
}

/** 工具层 execute 用 toToolError 包装成普通 Error（带 code 字段），单独断言。 */
async function expectToolError(promise, expectedCode) {
  const outcome = await settlePromise(promise)
  assert.equal(outcome.ok, false, `expected tool error ${expectedCode}, but the call resolved: ${JSON.stringify(outcome.value)}`)
  const error = outcome.error
  assert.ok(error instanceof Error, `expected Error, got ${String(error)}`)
  assert.equal(error.code, expectedCode, `expected code ${expectedCode}, got ${error.code}: ${error.message}`)
  return error
}

/** 断言同步函数抛出指定 code 的 QoderError。 */
function expectThrownQoderError(fn, expectedCode) {
  try {
    fn()
  } catch (error) {
    assert.ok(error instanceof QoderError, `expected QoderError, got ${error && error.name}: ${error && error.message}`)
    assert.equal(error.code, expectedCode, `expected code ${expectedCode}, got ${error.code}: ${error.message}`)
    return error
  }
  assert.fail(`expected QoderError ${expectedCode}, but the call returned normally`)
}

function jsonResponse(body, status = 200) {
  return { ok: status < 400, status, json: async () => body }
}

function messageEvent(data) {
  if (typeof MessageEvent === 'function') return new MessageEvent('message', { data })
  const event = new Event('message')
  event.data = data
  return event
}

// ─────────────────────────── CDP 假客户端 / 假 WebSocket ───────────────────────────

/** 造一个「页面 stub client」：按表达式里的 qoder-cdp:<kind> 标记返回预置结果。 */
function createPageStubClient(responses) {
  const calls = []
  return {
    port: DEFAULT_CDP_PORT,
    target: { id: 'page-1', type: 'page', title: 'Qoder CN', url: 'qoder-cn-app://chat' },
    calls,
    async evaluate(expression) {
      const match = /\/\* qoder-cdp:([a-z-]+) \*\//.exec(expression)
      const kind = match ? match[1] : 'unknown'
      calls.push({ kind, expression })
      const handler = responses[kind]
      if (handler === undefined) throw new Error(`page stub: no canned response for kind ${kind}`)
      return typeof handler === 'function' ? handler(expression) : handler
    },
  }
}

const COMPOSER_INFO = {
  found: true,
  tagName: 'TEXTAREA',
  role: '',
  placeholder: '输入消息',
  contentEditable: false,
  readOnly: false,
  disabled: false,
  valueKind: 'value',
  rect: { x: 580, y: 900, width: 900, height: 96 },
  value: '已有文字',
  valueLength: 4,
}

function pageState(overrides = {}) {
  return {
    frontmost: false,
    visibilityState: 'visible',
    title: 'Qoder CN',
    url: 'qoder-cn-app://chat',
    found: true,
    strategy: 'placeholder',
    composer: { ...COMPOSER_INFO },
    activeTag: 'TEXTAREA',
    ...overrides,
  }
}

function typePageResult({ text = 'hello', mode = 'append', frontmost = false, verified = true, value } = {}) {
  const before = '已有文字'
  const next = value ?? (mode === 'replace' ? text : before + text)
  return {
    ...pageState({ frontmost }),
    found: true,
    channel: 'cdp-insertText',
    strategy: 'execCommand-insertText',
    composerStrategy: 'placeholder',
    mode,
    focused: true,
    inserted: true,
    verified,
    value: next,
    valueLength: next.length,
    composer: { ...COMPOSER_INFO, value: next, valueLength: next.length },
  }
}

function clearPageResult({ cleared = true, value = '', strategy = 'execCommand-delete' } = {}) {
  return {
    ...pageState(),
    found: true,
    channel: `cdp-${strategy}`,
    strategy,
    composerStrategy: 'placeholder',
    focused: true,
    cleared,
    value,
    valueLength: value.length,
    composer: { ...COMPOSER_INFO, value, valueLength: value.length },
  }
}

function submitPageResult({ channel = 'cdp-send-button', verified = true, after = '', before = 'hello', button = { tagName: 'BUTTON', ariaLabel: '发送' } } = {}) {
  return {
    ...pageState(),
    found: true,
    composerStrategy: 'placeholder',
    submitted: true,
    channel,
    button,
    before,
    after: { value: after, valueLength: after.length },
    verified,
    composer: { ...COMPOSER_INFO, value: after, valueLength: after.length },
  }
}

/** 造 CdpClient connect 用的假 fetch + 假 WebSocket。 */
function createCdpHarness({ targets, version = { Browser: 'Chrome/140.0', 'Protocol-Version': '1.3' }, onSend } = {}) {
  const sockets = []
  const requests = []
  const fetchImpl = async (url) => {
    const endpoint = String(url)
    requests.push(endpoint)
    if (endpoint.endsWith('/json/list')) return jsonResponse(targets ?? [])
    if (endpoint.endsWith('/json/version')) return jsonResponse(version)
    throw new Error(`unexpected fetch: ${endpoint}`)
  }
  class FakeWebSocket extends EventTarget {
    constructor(url) {
      super()
      this.url = url
      this.sent = []
      this.readyState = 0
      sockets.push(this)
      queueMicrotask(() => {
        if (this.readyState !== 0) return
        this.readyState = 1
        this.dispatchEvent(new Event('open'))
      })
    }

    send(data) {
      const message = JSON.parse(data)
      this.sent.push(message)
      if (typeof onSend === 'function') queueMicrotask(() => onSend(this, message))
    }

    close() {
      if (this.readyState === 3) return
      this.readyState = 3
      queueMicrotask(() => this.dispatchEvent(new Event('close')))
    }

    emit(message) {
      this.dispatchEvent(messageEvent(JSON.stringify(message)))
    }
  }
  return { fetchImpl, WebSocketImpl: FakeWebSocket, sockets, requests }
}

const QODER_TARGET = {
  id: 'page-1',
  type: 'page',
  title: 'Qoder CN',
  url: 'qoder-cn-app://chat',
  webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/page-1',
}

// ─────────────────────────── launcher 假依赖 ───────────────────────────

function createLauncherHarness(options = {}) {
  const state = {
    appRunning: options.appRunning ?? true,
    quitOnOsa: options.quitOnOsa ?? true,
    openFails: options.openFails ?? false,
    versionAfter: options.versionAfter ?? 1, // 第几次 /json/version 起返回就绪
    startAfterOpen: options.startAfterOpen ?? true, // open 之后 App 是否真的起来
    versionCalls: 0,
    listCalls: 0,
  }
  const calls = []
  const clock = { now: 0 }
  const deps = {
    env: options.env ?? {},
    fetchImpl: async (url) => {
      const endpoint = String(url)
      if (endpoint.endsWith('/json/version')) {
        state.versionCalls += 1
        if (state.versionCalls >= state.versionAfter) return jsonResponse({ Browser: 'Chrome/140.0', 'Protocol-Version': '1.3' })
        throw new Error('ECONNREFUSED 127.0.0.1')
      }
      if (endpoint.endsWith('/json/list')) {
        state.listCalls += 1
        return jsonResponse([QODER_TARGET])
      }
      throw new Error(`unexpected fetch: ${endpoint}`)
    },
    run: async (command, args, runOptions) => {
      calls.push({ type: 'run', command, args, options: runOptions })
      switch (command) {
        case '/usr/bin/lsappinfo':
          return {
            stdout: state.appRunning
              ? '150) "Qoder CN" ASN:0x0-0x3455452: \n    bundleID="com.qodercn.app"\n    bundle path="/Applications/Qoder CN.app"\n'
              : '',
            stderr: '',
          }
        case '/usr/bin/osascript':
          if (state.quitOnOsa) state.appRunning = false
          return { stdout: '', stderr: '' }
        case '/usr/bin/killall':
          state.appRunning = false
          return { stdout: '', stderr: '' }
        case '/usr/bin/open':
          if (state.openFails) {
            const error = new Error('open: application not found')
            error.code = 1
            throw error
          }
          if (state.startAfterOpen !== false) state.appRunning = true
          return { stdout: '', stderr: '' }
        case '/usr/bin/mdfind':
          return { stdout: '/Applications/Qoder CN.app\n', stderr: '' }
        case '/usr/bin/plutil':
          return { stdout: 'Qoder CN\n', stderr: '' }
        default:
          throw new Error(`unexpected command: ${command}`)
      }
    },
    spawn: (command, args, spawnOptions) => {
      calls.push({ type: 'spawn', command, args, options: spawnOptions })
      state.appRunning = true
      return { pid: 4242, unref() {} }
    },
    sleep: async (ms) => {
      clock.now += ms
    },
    now: () => clock.now,
  }
  return { deps, calls, state, clock }
}

function launcherCommands(calls) {
  return calls.filter((call) => call.type === 'run' || call.type === 'spawn')
}

// ─────────────────────────── 工具层 stub 依赖 ───────────────────────────

function createToolHarness(overrides = {}) {
  const responses = {
    probe: pageState(),
    type: typePageResult(),
    clear: clearPageResult(),
    submit: submitPageResult(),
    ...overrides.pageResults,
  }
  const client = createPageStubClient(responses)
  const calls = { enableCdp: [], isAppRunning: 0 }
  const deps = {
    resolvePort: () => DEFAULT_CDP_PORT,
    session: overrides.session ?? (async (_options, action) => action(client)),
    enableCdp: async (params) => {
      calls.enableCdp.push(params)
      return { port: DEFAULT_CDP_PORT, endpoint: cdpEndpoint(DEFAULT_CDP_PORT), alreadyEnabled: true, steps: ['cdp-already-ready'], confirmed: params.confirmed, targetCount: 1 }
    },
    isAppRunning: async () => {
      calls.isAppRunning += 1
      return overrides.appRunning === undefined ? true : overrides.appRunning
    },
    ...overrides.deps,
  }
  const specs = buildToolSpecs(deps)
  const byName = new Map(specs.map((spec) => [spec.name, spec]))
  return { specs, byName, client, calls }
}

async function main() {
  // ───────────────────────────── errors / validate ─────────────────────────────
  await test('errors: describeQoderError keeps code and adds Next step guidance', () => {
    const text = describeQoderError(new QoderError('QODER_FRONTMOST', 'frontmost now'))
    assert.match(text, /^QODER_FRONTMOST: frontmost now/)
    assert.match(text, /Next step:/)
    assert.match(text, /allowFrontmost:true/)
  })

  await test('errors: toToolError preserves code for QoderError and wraps generic errors', () => {
    const qoder = toToolError(new QoderError('QODER_CDP_TIMEOUT', 'slow'))
    assert.equal(qoder.code, 'QODER_CDP_TIMEOUT')
    assert.match(qoder.message, /QODER_CDP_TIMEOUT: slow/)
    const generic = toToolError(new Error('kaboom'))
    assert.match(generic.message, /QODER_INTERNAL_ERROR: kaboom/)
  })

  await test(`cdp: resolveCdpPort defaults to ${DEFAULT_CDP_PORT}`, () => {
    assert.equal(resolveCdpPort({}), DEFAULT_CDP_PORT)
    assert.equal(resolveCdpPort({ [CDP_PORT_ENV]: '  9333  ' }), 9333)
    assert.equal(cdpEndpoint(9333), 'http://127.0.0.1:9333')
  })

  await test(`cdp: resolveCdpPort rejects invalid ${CDP_PORT_ENV}`, () => {
    expectThrownQoderError(() => resolveCdpPort({ [CDP_PORT_ENV]: 'abc' }), 'QODER_BAD_REQUEST')
    expectThrownQoderError(() => resolveCdpPort({ [CDP_PORT_ENV]: '70000' }), 'QODER_BAD_REQUEST')
  })

  // ───────────────────────────── cdp: discovery ─────────────────────────────
  await test('cdp: findQoderTarget matches type=page with qoder in url (case-insensitive)', () => {
    const targets = [
      { id: 'a', type: 'service_worker', url: 'qoder-cn-app://sw' },
      { id: 'b', type: 'page', url: 'https://other.example/' },
      { id: 'c', type: 'page', url: 'qoder-cn-app://chat' },
    ]
    assert.equal(findQoderTarget(targets).id, 'c')
    assert.equal(findQoderTarget([]), null)
    assert.equal(findQoderTarget(null), null)
  })

  await test('cdp: discoverTargets fetches /json/list and rejects non-array payloads', async () => {
    const harness = createCdpHarness({ targets: [QODER_TARGET] })
    const targets = await discoverTargets({ port: DEFAULT_CDP_PORT, fetchImpl: harness.fetchImpl })
    assert.equal(targets.length, 1)
    assert.equal(targets[0].id, 'page-1')
    assert.ok(harness.requests[0].endsWith('/json/list'))

    await expectQoderError(
      discoverTargets({ port: DEFAULT_CDP_PORT, fetchImpl: async () => jsonResponse({ nope: true }) }),
      'QODER_CDP_UNAVAILABLE',
    )
  })

  await test('cdp: unreachable endpoint reports QODER_CDP_UNAVAILABLE with enable hint', async () => {
    const error = await expectQoderError(
      discoverTargets({
        port: DEFAULT_CDP_PORT,
        fetchImpl: async () => {
          throw new Error('ECONNREFUSED')
        },
      }),
      'QODER_CDP_UNAVAILABLE',
    )
    assert.match(error.message, /qoder_bridge_enable_cdp/)
  })

  await test('cdp: probeCdpVersion returns available flags without throwing', async () => {
    const ok = await probeCdpVersion({ fetchImpl: async () => jsonResponse({ Browser: 'Chrome/140.0' }) })
    assert.equal(ok.available, true)
    assert.equal(ok.version.Browser, 'Chrome/140.0')
    const bad = await probeCdpVersion({
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED')
      },
    })
    assert.equal(bad.available, false)
    assert.equal(bad.version, null)
  })

  // ───────────────────────────── cdp: client ─────────────────────────────
  await test('cdp: CdpClient.connect attaches to the Qoder page target', async () => {
    const harness = createCdpHarness({ targets: [QODER_TARGET] })
    const client = await CdpClient.connect({ port: DEFAULT_CDP_PORT, ...harness })
    try {
      assert.equal(client.target.url, 'qoder-cn-app://chat')
      assert.equal(client.port, DEFAULT_CDP_PORT)
      assert.equal(harness.sockets.length, 1)
      assert.equal(harness.sockets[0].url, QODER_TARGET.webSocketDebuggerUrl)
    } finally {
      client.close()
    }
  })

  await test('cdp: CdpClient.connect reports no Qoder target with target list + enable hint', async () => {
    const harness = createCdpHarness({ targets: [{ id: 'x', type: 'page', url: 'https://other.example/' }] })
    const error = await expectQoderError(
      CdpClient.connect({ port: DEFAULT_CDP_PORT, ...harness }),
      'QODER_CDP_UNAVAILABLE',
    )
    assert.match(error.message, /no Qoder page target/)
    assert.match(error.message, /qoder_bridge_enable_cdp/)
    assert.match(error.message, /https:\/\/other\.example/)
  })

  await test('cdp: evaluate sends Runtime.evaluate with returnByValue/awaitPromise and returns the value', async () => {
    const harness = createCdpHarness({
      targets: [QODER_TARGET],
      onSend(ws, message) {
        ws.emit({ id: message.id, result: { result: { type: 'string', value: 'pong' } } })
      },
    })
    const client = await CdpClient.connect({ port: DEFAULT_CDP_PORT, ...harness })
    try {
      const value = await client.evaluate('1 + 1')
      assert.equal(value, 'pong')
      const sent = harness.sockets[0].sent[0]
      assert.equal(sent.method, 'Runtime.evaluate')
      assert.equal(sent.params.expression, '1 + 1')
      assert.equal(sent.params.returnByValue, true)
      assert.equal(sent.params.awaitPromise, true)
    } finally {
      client.close()
    }
  })

  await test('cdp: protocol error response becomes QODER_EVALUATE_FAILED', async () => {
    const harness = createCdpHarness({
      targets: [QODER_TARGET],
      onSend(ws, message) {
        ws.emit({ id: message.id, error: { code: -32000, message: 'Cannot find context' } })
      },
    })
    const client = await CdpClient.connect({ port: DEFAULT_CDP_PORT, ...harness })
    try {
      const error = await expectQoderError(client.evaluate('1'), 'QODER_EVALUATE_FAILED')
      assert.match(error.message, /Cannot find context/)
    } finally {
      client.close()
    }
  })

  await test('cdp: page exceptionDetails becomes QODER_EVALUATE_FAILED', async () => {
    const harness = createCdpHarness({
      targets: [QODER_TARGET],
      onSend(ws, message) {
        ws.emit({
          id: message.id,
          result: { exceptionDetails: { text: 'Uncaught', exception: { description: 'Error: boom\n    at x' } } },
        })
      },
    })
    const client = await CdpClient.connect({ port: DEFAULT_CDP_PORT, ...harness })
    try {
      const error = await expectQoderError(client.evaluate('boom()'), 'QODER_EVALUATE_FAILED')
      assert.match(error.message, /Error: boom/)
    } finally {
      client.close()
    }
  })

  await test('cdp: unanswered command rejects with QODER_CDP_TIMEOUT', async () => {
    const harness = createCdpHarness({ targets: [QODER_TARGET], onSend() {} })
    const client = await CdpClient.connect({ port: DEFAULT_CDP_PORT, ...harness })
    try {
      await expectQoderError(client.evaluate('never', { timeoutMs: 60 }), 'QODER_CDP_TIMEOUT')
    } finally {
      client.close()
    }
  })

  await test('cdp: close rejects pending commands with QODER_CDP_UNAVAILABLE', async () => {
    const harness = createCdpHarness({ targets: [QODER_TARGET], onSend() {} })
    const client = await CdpClient.connect({ port: DEFAULT_CDP_PORT, ...harness })
    const pending = client.evaluate('pending', { timeoutMs: 5_000 })
    client.close()
    await expectQoderError(pending, 'QODER_CDP_UNAVAILABLE')
  })

  await test('cdp: withCdpSession always closes the client', async () => {
    const harness = createCdpHarness({
      targets: [QODER_TARGET],
      onSend(ws, message) {
        ws.emit({ id: message.id, result: { result: { type: 'number', value: 42 } } })
      },
    })
    const result = await withCdpSession({ port: DEFAULT_CDP_PORT, ...harness }, async (client) => client.evaluate('42'))
    assert.equal(result, 42)
    assert.equal(harness.sockets[0].readyState, 3)
  })

  // ───────────────────────────── composer: 页面脚本 ─────────────────────────────
  await test('composer: expression carries the injection primitives and page guard', () => {
    const probeExpression = pageExpression('probe', 'return {};')
    assert.match(probeExpression, /qoder-cdp:probe/)
    assert.match(probeExpression, /document\.hasFocus\(\)/)
    const typeExpression = typeScript({ text: '你好 Qoder', mode: 'replace', allowFrontmost: false })
    assert.match(typeExpression, /execCommand\('insertText'/)
    assert.match(typeExpression, /你好 Qoder/)
    assert.match(typeExpression, /"replace"/)
    assert.match(typeExpression, /__qoderGuardFrontmost\(false\)/)
    const submitExpression = submitScript({ allowFrontmost: true })
    assert.match(submitExpression, /__qoderGuardFrontmost\(true\)/)
    assert.match(submitExpression, /cdp-send-button/)
    assert.match(submitExpression, /Enter/)
    const clearExpression = clearScript({ allowFrontmost: false })
    assert.match(clearExpression, /execCommand\('delete'\)/)
    // v2 硬性要求：注入文本不能走 el.value = text。
    assert.doesNotMatch(typeExpression, /\.value\s*=\s*[^=]*'你好/)
  })

  await test('composer: probePage / locateComposer / readComposer return page state', async () => {
    const client = createPageStubClient({ probe: pageState() })
    const probe = await probePage(client)
    assert.equal(probe.frontmost, false)
    assert.equal(probe.visibilityState, 'visible')
    const located = await locateComposer(client)
    assert.equal(located.composer.placeholder, '输入消息')
    assert.equal(located.strategy, 'placeholder')
    const read = await readComposer(client)
    assert.equal(read.value, '已有文字')
    assert.equal(read.valueLength, 4)
    assert.equal(read.channel, 'cdp-dom')
  })

  await test('composer: readComposer reports QODER_COMPOSER_NOT_FOUND when composer is missing', async () => {
    const client = createPageStubClient({ probe: { ...pageState(), found: false, strategy: null, composer: { found: false } } })
    await expectQoderError(readComposer(client), 'QODER_COMPOSER_NOT_FOUND')
  })

  await test('composer: typeIntoComposer verifies DOM insertText result', async () => {
    const client = createPageStubClient({ type: typePageResult({ text: '你好' }) })
    const result = await typeIntoComposer(client, { text: '你好', mode: 'append' })
    assert.equal(result.verified, true)
    assert.equal(result.channel, 'cdp-insertText')
    assert.equal(result.mode, 'append')
    assert.equal(result.frontmost, false)
    assert.equal(result.valueLength, 6)
    assert.equal(client.calls[0].kind, 'type')
    assert.match(client.calls[0].expression, /你好/)
  })

  await test('composer: typeIntoComposer maps document.hasFocus to QODER_FRONTMOST', async () => {
    const client = createPageStubClient({
      type: { ...pageState({ frontmost: true }), found: true, refused: 'QODER_FRONTMOST' },
    })
    const error = await expectQoderError(typeIntoComposer(client, { text: 'x' }), 'QODER_FRONTMOST')
    assert.match(error.message, /allowFrontmost:true/)
  })

  await test('composer: typeIntoComposer reports QODER_EVALUATE_FAILED when read-back does not verify', async () => {
    const client = createPageStubClient({ type: typePageResult({ verified: false, value: '已有文字' }) })
    const error = await expectQoderError(typeIntoComposer(client, { text: 'hello' }), 'QODER_EVALUATE_FAILED')
    assert.match(error.message, /insertText/)
  })

  await test('composer: clearComposer returns verified empty composer', async () => {
    const client = createPageStubClient({ clear: clearPageResult() })
    const result = await clearComposer(client, {})
    assert.equal(result.verified, true)
    assert.equal(result.value, '')
    assert.equal(result.valueLength, 0)
    assert.equal(result.channel, 'cdp-execCommand-delete')
  })

  await test('composer: clearComposer refuses on QODER_FRONTMOST and reports failed clears', async () => {
    const refused = createPageStubClient({
      clear: { ...pageState({ frontmost: true }), found: true, refused: 'QODER_FRONTMOST' },
    })
    await expectQoderError(clearComposer(refused, {}), 'QODER_FRONTMOST')
    const failed = createPageStubClient({ clear: clearPageResult({ cleared: false, value: '还留着', strategy: 'none' }) })
    await expectQoderError(clearComposer(failed, {}), 'QODER_EVALUATE_FAILED')
  })

  await test('composer: submitComposer reports button channel and verified state', async () => {
    const client = createPageStubClient({ submit: submitPageResult() })
    const result = await submitComposer(client, {})
    assert.equal(result.channel, 'cdp-send-button')
    assert.equal(result.verified, true)
    assert.equal(result.button.ariaLabel, '发送')
    assert.equal(result.after.valueLength, 0)
    assert.equal(result.warning, null)
  })

  await test('composer: submitComposer supports Enter fallback and warns when unverified', async () => {
    const enter = createPageStubClient({ submit: submitPageResult({ channel: 'cdp-enter-key', button: null }) })
    const result = await submitComposer(enter, {})
    assert.equal(result.channel, 'cdp-enter-key')
    assert.equal(result.button, null)

    const unverified = createPageStubClient({ submit: submitPageResult({ verified: false, after: 'hello', before: 'hello' }) })
    const warned = await submitComposer(unverified, {})
    assert.equal(warned.verified, false)
    assert.match(warned.warning, /do not retry blindly|never retry blindly|duplicate/i)
  })

  await test('composer: submitComposer maps frontmost refusal to QODER_FRONTMOST', async () => {
    const client = createPageStubClient({
      submit: { ...pageState({ frontmost: true }), found: true, refused: 'QODER_FRONTMOST' },
    })
    await expectQoderError(submitComposer(client, {}), 'QODER_FRONTMOST')
  })

  // ───────────────────────────── validate（6 个工具）─────────────────────────────
  await test('validate: status/read accept missing arguments', () => {
    assert.deepEqual(normalizeStatusArgs(undefined), {})
    assert.deepEqual(normalizeReadArgs(null), {})
    expectThrownQoderError(() => normalizeStatusArgs('nope'), 'QODER_BAD_REQUEST')
  })

  await test('validate: type requires non-empty text, defaults append / allowFrontmost=false', () => {
    assert.deepEqual(normalizeTypeArgs({ text: 'hi' }), { text: 'hi', mode: 'append', allowFrontmost: false })
    assert.deepEqual(normalizeTypeArgs({ text: 'hi', mode: 'replace', allowFrontmost: true }), {
      text: 'hi',
      mode: 'replace',
      allowFrontmost: true,
    })
    expectThrownQoderError(() => normalizeTypeArgs({}), 'QODER_BAD_REQUEST')
    expectThrownQoderError(() => normalizeTypeArgs({ text: 123 }), 'QODER_BAD_REQUEST')
    expectThrownQoderError(() => normalizeTypeArgs({ text: '' }), 'QODER_BAD_REQUEST')
    expectThrownQoderError(() => normalizeTypeArgs({ text: 'hi', mode: 'prepend' }), 'QODER_BAD_REQUEST')
    expectThrownQoderError(() => normalizeTypeArgs({ text: 'hi', allowFrontmost: 'yes' }), 'QODER_BAD_REQUEST')
  })

  await test('validate: clear defaults allowFrontmost=false', () => {
    assert.deepEqual(normalizeClearArgs({}), { allowFrontmost: false })
    assert.deepEqual(normalizeClearArgs({ allowFrontmost: true }), { allowFrontmost: true })
    expectThrownQoderError(() => normalizeClearArgs({ allowFrontmost: 1 }), 'QODER_BAD_REQUEST')
  })

  await test('validate: send requires confirmed:true (QODER_SUBMIT_NOT_CONFIRMED)', () => {
    expectThrownQoderError(() => normalizeSendArgs({}), 'QODER_SUBMIT_NOT_CONFIRMED')
    expectThrownQoderError(() => normalizeSendArgs({ confirmed: false }), 'QODER_SUBMIT_NOT_CONFIRMED')
    expectThrownQoderError(() => normalizeSendArgs({ confirmed: 'true' }), 'QODER_SUBMIT_NOT_CONFIRMED')
    assert.deepEqual(normalizeSendArgs({ confirmed: true }), { confirmed: true, allowFrontmost: false })
    assert.deepEqual(normalizeSendArgs({ confirmed: true, allowFrontmost: true }), { confirmed: true, allowFrontmost: true })
  })

  await test('validate: enable_cdp requires confirmed:true (QODER_BAD_REQUEST)', () => {
    expectThrownQoderError(() => normalizeEnableCdpArgs({}), 'QODER_BAD_REQUEST')
    expectThrownQoderError(() => normalizeEnableCdpArgs({ confirmed: false }), 'QODER_BAD_REQUEST')
    assert.deepEqual(normalizeEnableCdpArgs({ confirmed: true }), { confirmed: true })
  })

  // ───────────────────────────── launcher ─────────────────────────────
  await test('launcher: isQoderRunning uses lsappinfo bundle id, then pgrep fallback', async () => {
    const running = createLauncherHarness({ appRunning: true })
    assert.equal(await isQoderRunning(running.deps), true)
    const stopped = createLauncherHarness({ appRunning: false })
    assert.equal(await isQoderRunning(stopped.deps), false)

    const pgrepDeps = {
      run: async (command) => {
        if (command === '/usr/bin/lsappinfo') throw new Error('lsappinfo unavailable')
        return { stdout: '1618 /Applications/Qoder CN.app/Contents/MacOS/Qoder CN\n', stderr: '' }
      },
    }
    assert.equal(await isQoderRunning(pgrepDeps), true)

    const pgrepEmpty = {
      run: async (command) => {
        if (command === '/usr/bin/lsappinfo') throw new Error('lsappinfo unavailable')
        const error = new Error('no matches')
        error.code = 1
        throw error
      },
    }
    assert.equal(await isQoderRunning(pgrepEmpty), false)
  })

  await test('launcher: quitQoder quits via osascript and waits for the process to disappear', async () => {
    const harness = createLauncherHarness({ appRunning: true })
    const result = await quitQoder(harness.deps)
    assert.equal(result.method, 'osascript')
    assert.equal(result.wasRunning, true)
    assert.equal(harness.state.appRunning, false)
    const osa = launcherCommands(harness.calls).find((call) => call.command === '/usr/bin/osascript')
    assert.ok(osa, 'osascript quit should be invoked')
    assert.deepEqual(osa.args, ['-e', `tell application id "${APP_BUNDLE_ID}" to quit`])
  })

  await test('launcher: quitQoder falls back to killall -TERM when AppleScript fails', async () => {
    const harness = createLauncherHarness({ appRunning: true })
    const originalRun = harness.deps.run
    harness.deps.run = async (command, args) => {
      if (command === '/usr/bin/osascript') throw new Error('Not authorized to send Apple events (-1743)')
      return originalRun(command, args)
    }
    const result = await quitQoder(harness.deps)
    assert.equal(result.method, 'killall-term')
    assert.match(result.warning, /AppleScript/)
    const kill = launcherCommands(harness.calls).find((call) => call.command === '/usr/bin/killall')
    assert.ok(kill, 'killall -TERM should be invoked')
    assert.deepEqual(kill.args, ['-TERM', 'Qoder CN'])
  })

  await test('launcher: quitQoder fails clearly when the app never exits', async () => {
    const harness = createLauncherHarness({ appRunning: true, quitOnOsa: false })
    const error = await expectQoderError(quitQoder(harness.deps), 'QODER_CDP_UNAVAILABLE')
    assert.match(error.message, /still running/)
  })

  await test('launcher: launchQoder prefers `open -a` with the debugging port flag', async () => {
    const harness = createLauncherHarness()
    const result = await launchQoder(9333, harness.deps)
    assert.equal(result.method, 'open')
    assert.deepEqual(result.args, ['-a', 'Qoder CN', '--args', '--remote-debugging-port=9333'])
    assert.equal(result.envSanitized, false)
  })

  await test('launcher: direct-exec fallback removes ELECTRON_RUN_AS_NODE from the child env', async () => {
    const harness = createLauncherHarness({ openFails: true, env: { ELECTRON_RUN_AS_NODE: '1', DSH_QODER_CDP_PORT: '9222' } })
    const result = await launchQoder(9222, harness.deps)
    assert.equal(result.method, 'direct-exec')
    assert.deepEqual(result.removedEnv, ['ELECTRON_RUN_AS_NODE'])
    assert.equal(result.command, '/Applications/Qoder CN.app/Contents/MacOS/Qoder CN')
    const spawnCall = launcherCommands(harness.calls).find((call) => call.type === 'spawn')
    assert.ok(spawnCall, 'direct exec should spawn the app binary')
    assert.equal('ELECTRON_RUN_AS_NODE' in spawnCall.options.env, false, 'child env must not contain ELECTRON_RUN_AS_NODE')
    assert.deepEqual(spawnCall.args, ['--remote-debugging-port=9222'])
    assert.equal(spawnCall.options.detached, true)
  })

  await test('launcher: waitForCdpReady polls /json/version and returns target count', async () => {
    const harness = createLauncherHarness({ versionAfter: 2 })
    const ready = await waitForCdpReady(9222, harness.deps, { timeoutMs: 5_000 })
    assert.equal(ready.attempts, 2)
    assert.equal(ready.targets.length, 1)
    assert.equal(ready.version.Browser, 'Chrome/140.0')
    assert.ok(ready.waitedMs >= 300)
  })

  await test('launcher: waitForCdpReady times out with QODER_CDP_UNAVAILABLE', async () => {
    const harness = createLauncherHarness({ versionAfter: Number.POSITIVE_INFINITY })
    const error = await expectQoderError(waitForCdpReady(9222, harness.deps, { timeoutMs: 1_200 }), 'QODER_CDP_UNAVAILABLE')
    assert.match(error.message, /did not become ready/)
  })

  await test('launcher: enableCdp returns alreadyEnabled without restarting when CDP is up', async () => {
    const harness = createLauncherHarness({ versionAfter: 1 })
    const result = await enableCdp({ confirmed: true }, harness.deps)
    assert.equal(result.alreadyEnabled, true)
    assert.equal(result.port, DEFAULT_CDP_PORT)
    assert.equal(result.targetCount, 1)
    assert.equal(launcherCommands(harness.calls).length, 0, 'no quit/launch commands for already-enabled CDP')
  })

  await test('launcher: enableCdp full flow quits, relaunches with the port flag, waits for CDP', async () => {
    const harness = createLauncherHarness({ appRunning: true, versionAfter: 3 })
    const result = await enableCdp({ confirmed: true }, harness.deps)
    assert.equal(result.alreadyEnabled, false)
    assert.equal(result.port, DEFAULT_CDP_PORT)
    assert.equal(result.endpoint, 'http://127.0.0.1:9222')
    assert.equal(result.quit.method, 'osascript')
    assert.equal(result.launch.method, 'open')
    assert.equal(result.targetCount, 1)
    assert.deepEqual(result.steps, ['quit:osascript', 'launch:open', 'cdp-ready'])
    const commands = launcherCommands(harness.calls)
    const osaIndex = commands.findIndex((call) => call.command === '/usr/bin/osascript')
    const openIndex = commands.findIndex((call) => call.command === '/usr/bin/open')
    assert.ok(osaIndex >= 0 && openIndex > osaIndex, 'osascript quit must run before open launch')
    const openCall = commands[openIndex]
    assert.ok(openCall.args.includes('--remote-debugging-port=9222'))
    assert.ok(result.waitedMs >= 300)
  })

  await test('launcher: sanitizeLaunchEnv removes ELECTRON_RUN_AS_NODE and keeps everything else', () => {
    const { env, removedEnv } = sanitizeLaunchEnv({ PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '1', HOME: '/tmp/h' })
    assert.deepEqual(removedEnv, ['ELECTRON_RUN_AS_NODE'])
    assert.equal(Object.prototype.hasOwnProperty.call(env, 'ELECTRON_RUN_AS_NODE'), false)
    assert.equal(env.PATH, '/usr/bin')
    assert.equal(env.HOME, '/tmp/h')
  })

  await test('launcher: open launch runs with a sanitized env (ELECTRON_RUN_AS_NODE removed)', async () => {
    const harness = createLauncherHarness({ appRunning: false, env: { PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '1' } })
    const result = await launchQoder(9222, harness.deps)
    assert.equal(result.method, 'open')
    assert.equal(result.envSanitized, true)
    assert.deepEqual(result.removedEnv, ['ELECTRON_RUN_AS_NODE'])
    const openCall = launcherCommands(harness.calls).find((call) => call.command === '/usr/bin/open')
    assert.ok(openCall, 'open must be called')
    assert.ok(openCall.options && openCall.options.env, 'open must receive an explicit env')
    assert.equal(Object.prototype.hasOwnProperty.call(openCall.options.env, 'ELECTRON_RUN_AS_NODE'), false)
    assert.equal(openCall.options.env.PATH, '/usr/bin')
  })

  await test('launcher: falls back to direct exec when open succeeds but the app never starts', async () => {
    const harness = createLauncherHarness({ appRunning: false, startAfterOpen: false })
    const result = await launchQoder(9223, harness.deps)
    assert.equal(result.method, 'direct-exec')
    assert.ok(result.openError && result.openError.length > 0)
    const spawnCall = harness.calls.find((call) => call.type === 'spawn')
    assert.ok(spawnCall, 'direct exec fallback must spawn the binary')
    assert.ok(spawnCall.args.includes('--remote-debugging-port=9223'))
    assert.equal(Object.prototype.hasOwnProperty.call(spawnCall.options.env, 'ELECTRON_RUN_AS_NODE'), false)
  })

  await test('launcher: enableCdp requires confirmed:true', async () => {
    const harness = createLauncherHarness()
    await expectQoderError(enableCdp({}, harness.deps), 'QODER_BAD_REQUEST')
    await expectQoderError(enableCdp({ confirmed: false }, harness.deps), 'QODER_BAD_REQUEST')
    assert.equal(launcherCommands(harness.calls).length, 0)
  })

  // ───────────────────────────── tools（6 个）─────────────────────────────
  await test('tools: registers exactly the 6 v2 tools with descriptions, schemas and presentCall', () => {
    const harness = createToolHarness()
    assert.deepEqual(harness.specs.map((spec) => spec.name), [...TOOL_NAMES])
    for (const spec of harness.specs) {
      assert.equal(typeof spec.description, 'string')
      assert.ok(spec.description.length > 40, `${spec.name} needs a substantive description`)
      assert.equal(typeof spec.parameters, 'object')
      assert.equal(spec.output.schema.type, 'object')
      assert.equal(typeof spec.output.render, 'function')
      assert.equal(typeof spec.execute, 'function')
      const presentation = spec.presentCall()
      assert.equal(presentation.card, 'generic')
      assert.equal(typeof presentation.title, 'string')
      assert.ok(['read', 'execute'].includes(presentation.kind))
    }
    const expectedKinds = {
      qoder_input_status: 'read',
      qoder_input_type: 'execute',
      qoder_input_read: 'read',
      qoder_input_clear: 'execute',
      qoder_input_send: 'execute',
      qoder_bridge_enable_cdp: 'execute',
    }
    for (const spec of harness.specs) assert.equal(spec.presentCall().kind, expectedKinds[spec.name])
    const send = harness.byName.get('qoder_input_send')
    assert.equal(send.parameters.confirmed.required, true)
    const type = harness.byName.get('qoder_input_type')
    assert.deepEqual(type.parameters.mode.enum, ['append', 'replace'])
    assert.equal(type.parameters.text.required, true)
  })

  await test('tools: status returns port/target/composer/value/frontmost', async () => {
    const harness = createToolHarness({ pageResults: { probe: pageState({ frontmost: true }) } })
    const value = await harness.byName.get('qoder_input_status').execute({})
    assert.equal(value.port, DEFAULT_CDP_PORT)
    assert.equal(value.endpoint, cdpEndpoint(DEFAULT_CDP_PORT))
    assert.equal(value.target.id, 'page-1')
    assert.equal(value.appRunning, true)
    assert.equal(value.frontmost, true)
    assert.equal(value.composerFound, true)
    assert.equal(value.value, '已有文字')
    assert.equal(value.valueLength, 4)
    assert.equal(value.channel, 'cdp-dom')
  })

  await test('tools: status maps missing CDP to NOT_RUNNING / CDP_UNAVAILABLE', async () => {
    const cdpDown = async () => {
      throw new QoderError('QODER_CDP_UNAVAILABLE', 'CDP endpoint down')
    }
    const notRunning = createToolHarness({ session: cdpDown, appRunning: false })
    const error = await expectToolError(notRunning.byName.get('qoder_input_status').execute({}), 'QODER_NOT_RUNNING')
    assert.match(error.message, /qoder_bridge_enable_cdp/)

    const running = createToolHarness({ session: cdpDown, appRunning: true })
    const cdpError = await expectToolError(running.byName.get('qoder_input_status').execute({}), 'QODER_CDP_UNAVAILABLE')
    assert.match(cdpError.message, /qoder_bridge_enable_cdp/)
    assert.match(cdpError.message, /--remote-debugging-port=9222/)
  })

  await test('tools: type writes via composer stub and returns verified fields', async () => {
    const harness = createToolHarness({ pageResults: { type: typePageResult({ text: '你好' }) } })
    const value = await harness.byName.get('qoder_input_type').execute({ text: '你好' })
    assert.equal(value.verified, true)
    assert.equal(value.channel, 'cdp-insertText')
    assert.equal(value.mode, 'append')
    assert.equal(value.frontmost, false)
    assert.equal(value.port, DEFAULT_CDP_PORT)
    assert.equal(value.target.url, 'qoder-cn-app://chat')
    assert.ok(value.value.includes('你好'))
  })

  await test('tools: type validates args and maps QODER_FRONTMOST', async () => {
    const harness = createToolHarness({
      pageResults: { type: { ...pageState({ frontmost: true }), found: true, refused: 'QODER_FRONTMOST' } },
    })
    const spec = harness.byName.get('qoder_input_type')
    const badArgs = await expectToolError(spec.execute({}), 'QODER_BAD_REQUEST')
    assert.match(badArgs.message, /Next step/)
    const frontmost = await expectToolError(spec.execute({ text: 'x' }), 'QODER_FRONTMOST')
    assert.match(frontmost.message, /allowFrontmost:true/)
  })

  await test('tools: read returns composer text over CDP', async () => {
    const harness = createToolHarness({ pageResults: { probe: pageState() } })
    const value = await harness.byName.get('qoder_input_read').execute({})
    assert.equal(value.value, '已有文字')
    assert.equal(value.valueLength, 4)
    assert.equal(value.frontmost, false)
    assert.equal(value.channel, 'cdp-dom')
  })

  await test('tools: clear returns verified empty composer', async () => {
    const harness = createToolHarness({ pageResults: { clear: clearPageResult() } })
    const value = await harness.byName.get('qoder_input_clear').execute({})
    assert.equal(value.verified, true)
    assert.equal(value.value, '')
    assert.equal(value.valueLength, 0)
    assert.equal(value.channel, 'cdp-execCommand-delete')
  })

  await test('tools: send requires confirmed:true and returns send channel', async () => {
    const harness = createToolHarness({ pageResults: { submit: submitPageResult() } })
    const spec = harness.byName.get('qoder_input_send')
    await expectToolError(spec.execute({}), 'QODER_SUBMIT_NOT_CONFIRMED')
    const value = await spec.execute({ confirmed: true })
    assert.equal(value.channel, 'cdp-send-button')
    assert.equal(value.verified, true)
    assert.equal(value.button.ariaLabel, '发送')
    assert.equal(value.frontmost, false)
  })

  await test('tools: enable_cdp requires confirmed:true and delegates to the launcher', async () => {
    const harness = createToolHarness()
    const spec = harness.byName.get('qoder_bridge_enable_cdp')
    await expectToolError(spec.execute({}), 'QODER_BAD_REQUEST')
    const value = await spec.execute({ confirmed: true })
    assert.equal(value.alreadyEnabled, true)
    assert.equal(harness.calls.enableCdp.length, 1)
    assert.deepEqual(harness.calls.enableCdp[0], { confirmed: true })
  })

  await test('tools: unexpected exceptions are wrapped with QODER_INTERNAL_ERROR', async () => {
    const harness = createToolHarness({
      session: async () => {
        throw new Error('socket exploded')
      },
    })
    const error = await expectToolError(harness.byName.get('qoder_input_read').execute({}), 'QODER_INTERNAL_ERROR')
    assert.match(error.message, /socket exploded/)
  })

  // ───────────────────────────── 静态检查（文档/打包验收）─────────────────────────────
  await test('static: package.json is the v2 shape (no native files, bundle patch kept)', () => {
    const pkg = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8'))
    assert.equal(pkg.name, 'dsh-qoder-input')
    assert.equal(pkg.type, 'module')
    assert.deepEqual(pkg.files, ['lib/', 'cordis.patch.yml', 'README.md'])
    assert.deepEqual(pkg.dsh.bundle, { patch: './cordis.patch.yml' })
    assert.equal(pkg.dsh.client, undefined)
    assert.equal(pkg.exports['./cordis.patch.yml'], './cordis.patch.yml')
    assert.equal(pkg.exports['.'], './lib/index.js')
    assert.equal(pkg.peerDependencies['@deepseek-ai/cordis'], '^4.0.4')
    assert.equal(pkg.peerDependencies['@deepseek-ai/dsh-tools'], '>=0.2.0-rc.2 <0.3.0-0')
    assert.equal(pkg.engines.node, '>=22.19.0')
  })

  await test('static: send button selection excludes edit/resend controls and verifies composer clear', () => {
    const source = readFileSync(join(PACKAGE_ROOT, 'lib', 'composer.js'), 'utf8')
    assert.match(source, /__qoderSendNegative = \/停止\|中止\|取消\|stop\|cancel\|编辑\|重新\|重发/)
    assert.match(source, /__qoderIsSendCandidate/)
    assert.match(source, /编辑\|重新\|重发\|再发\|edit\|resend/)
    assert.match(source, /cdp-send-button\+enter-key/)
    const submit = submitScript({ allowFrontmost: true })
    assert.match(submit, /__qoderFindSendButton/)
    assert.match(submit, /clearOf/)
    assert.match(submit, /submitted: verified/)
  })

  await test('static: composer finder prefers the on-screen composer over off-screen edit boxes', () => {
    const source = readFileSync(join(PACKAGE_ROOT, 'lib', 'composer.js'), 'utf8')
    assert.match(source, /__qoderInViewport/)
    assert.match(source, /const visible = all\.filter\(__qoderInViewport\)/)
    assert.match(source, /const candidates = visible\.length > 0 \? visible : all/)
  })

  await test('static: cordis.patch.yml inserts the qoder-input plugin row', () => {
    const yaml = readFileSync(join(PACKAGE_ROOT, 'cordis.patch.yml'), 'utf8')
    assert.match(yaml, /- insert:/)
    assert.match(yaml, /id: qoder-input/)
    assert.match(yaml, /name: dsh-qoder-input/)
  })

  await test('static: lib/index.js keeps the cordis entry conventions and registers via ctx.tools', () => {
    const source = readFileSync(join(PACKAGE_ROOT, 'lib', 'index.js'), 'utf8')
    assert.match(source, /export const name = 'dsh-qoder-input'/)
    assert.match(source, /export const inject = \['connection'\]/)
    assert.match(source, /export function apply\(ctx\)/)
    assert.match(source, /tools\.register\(defineTool\(spec\)\)/)
    assert.match(source, /ctx\.inject\(\['tools'\],/)
    assert.match(source, /import \{ defineTool \} from '@deepseek-ai\/dsh-tools'/)
  })

  await test('static: v1 helper / native / fake-helper artifacts are gone', () => {
    assert.equal(existsSync(join(PACKAGE_ROOT, 'lib', 'helper.js')), false)
    assert.equal(existsSync(join(PACKAGE_ROOT, 'native')), false)
    assert.equal(existsSync(join(HERE, 'fake-helper.mjs')), false)
    assert.equal(existsSync(join(PACKAGE_ROOT, 'dist')), false)
  })

  // ───────────────────────────────── summary ────────────────────────────────
  const total = passed + failed
  if (failed > 0) {
    console.error(`\nSELFTEST_FAILED ${failed}/${total} failed`)
    for (const item of failures) {
      console.error(`- ${item.name}: ${item.error && item.error.message ? item.error.message : item.error}`)
    }
    process.exitCode = 1
    return
  }
  console.log(`\nSELFTEST_OK ${passed}/${total}`)
}

process.on('unhandledRejection', (reason) => {
  console.error('unhandled rejection during selftest:', reason)
  process.exitCode = 1
})

await main()
