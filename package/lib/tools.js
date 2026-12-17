/**
 * dsh-qoder-input v2 · 6 个模型可见工具的定义（不依赖 cordis / dsh-tools，便于注入式自测）。
 *
 * lib/index.js 只负责把这些纯对象用 defineTool 包一层并注册；真正的依赖
 * （CDP session、launcher、App 运行探测）通过 buildToolSpecs({...}) 注入，
 * scripts/selftest.mjs 用 stub 覆盖它们，覆盖参数校验、错误映射与 6 个工具注册。
 */
import { cdpEndpoint, resolveCdpPort, withCdpSession } from './cdp.js'
import { clearComposer, probePage, readComposer, submitComposer, typeIntoComposer } from './composer.js'
import { QoderError, toToolError } from './errors.js'
import { enableCdp, isQoderRunning } from './launcher.js'
import {
  normalizeClearArgs,
  normalizeEnableCdpArgs,
  normalizeReadArgs,
  normalizeSendArgs,
  normalizeStatusArgs,
  normalizeTypeArgs,
} from './validate.js'

/** 6 个工具名（顺序即注册顺序）。 */
export const TOOL_NAMES = Object.freeze([
  'qoder_input_status',
  'qoder_input_type',
  'qoder_input_read',
  'qoder_input_clear',
  'qoder_input_send',
  'qoder_bridge_enable_cdp',
])

const JSON_VALUE = { type: 'object', additionalProperties: true }
const renderJson = (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }]

/** 生产环境默认依赖；自测时用 buildToolSpecs(overrides) 整体替换。 */
function defaultDeps() {
  return {
    resolvePort: () => resolveCdpPort(),
    session: (options, action) => withCdpSession(options, action),
    enableCdp: (options) => enableCdp(options),
    isAppRunning: () => isQoderRunning(),
  }
}

function wrap(handler) {
  return async (args) => {
    try {
      return await handler(args)
    } catch (error) {
      throw toToolError(error)
    }
  }
}

function safeTarget(client) {
  const target = client && client.target
  if (!target || typeof target !== 'object') return null
  return {
    id: target.id ?? null,
    type: target.type ?? null,
    title: target.title ?? null,
    url: target.url ?? null,
  }
}

function portOf(deps) {
  return deps.resolvePort()
}

async function statusExecute(deps, args) {
  normalizeStatusArgs(args)
  const port = portOf(deps)
  const endpoint = cdpEndpoint(port)
  try {
    return await deps.session({ port }, async (client) => {
      const probe = await probePage(client)
      const composer = probe.composer && probe.composer.found !== false ? probe.composer : { found: false }
      const value = typeof composer.value === 'string' ? composer.value : ''
      return {
        port,
        endpoint,
        target: safeTarget(client),
        appRunning: true,
        frontmost: probe.frontmost === true,
        visibilityState: typeof probe.visibilityState === 'string' ? probe.visibilityState : null,
        documentTitle: typeof probe.title === 'string' ? probe.title : null,
        documentUrl: typeof probe.url === 'string' ? probe.url : null,
        composer,
        composerFound: composer.found !== false,
        strategy: probe.strategy ?? null,
        channel: 'cdp-dom',
        value,
        valueLength: typeof composer.valueLength === 'number' ? composer.valueLength : value.length,
      }
    })
  } catch (error) {
    if (error instanceof QoderError && (error.code === 'QODER_CDP_UNAVAILABLE' || error.code === 'QODER_CDP_TIMEOUT')) {
      let running = null
      try {
        running = await Promise.resolve(deps.isAppRunning())
      } catch {
        running = null
      }
      if (running === false) {
        throw new QoderError(
          'QODER_NOT_RUNNING',
          `Qoder CN (com.qodercn.app) is not running, and no CDP endpoint is available at ${endpoint}. Start Qoder CN, then call qoder_bridge_enable_cdp with confirmed:true to relaunch it with the debugging port.`,
        )
      }
      const suffix =
        running === true
          ? ` Qoder CN is running but CDP is not enabled: call qoder_bridge_enable_cdp with confirmed:true once (it restarts Qoder CN with --remote-debugging-port=${port}).`
          : ' Qoder CN process state is unknown (process probe failed).'
      throw new QoderError(error.code, `${error.message}${suffix}`, error.details)
    }
    throw error
  }
}

async function typeExecute(deps, args) {
  const params = normalizeTypeArgs(args)
  const port = portOf(deps)
  return deps.session({ port }, async (client) => {
    const result = await typeIntoComposer(client, params)
    return { port, endpoint: cdpEndpoint(port), target: safeTarget(client), ...result }
  })
}

async function readExecute(deps, args) {
  normalizeReadArgs(args)
  const port = portOf(deps)
  return deps.session({ port }, async (client) => {
    const result = await readComposer(client)
    return { port, endpoint: cdpEndpoint(port), target: safeTarget(client), ...result }
  })
}

async function clearExecute(deps, args) {
  const params = normalizeClearArgs(args)
  const port = portOf(deps)
  return deps.session({ port }, async (client) => {
    const result = await clearComposer(client, params)
    return { port, endpoint: cdpEndpoint(port), target: safeTarget(client), ...result }
  })
}

async function sendExecute(deps, args) {
  const params = normalizeSendArgs(args)
  const port = portOf(deps)
  return deps.session({ port }, async (client) => {
    const result = await submitComposer(client, params)
    return { port, endpoint: cdpEndpoint(port), target: safeTarget(client), ...result }
  })
}

async function enableCdpExecute(deps, args) {
  const params = normalizeEnableCdpArgs(args)
  const result = await deps.enableCdp(params)
  return result
}

/**
 * 构建 6 个工具定义。
 * @param {{ resolvePort?: () => number, session?: (options: { port: number }, action: (client: any) => Promise<any>) => Promise<any>, enableCdp?: (options: { confirmed: true }) => Promise<any>, isAppRunning?: () => Promise<boolean | null> }} [overrides]
 */
export function buildToolSpecs(overrides = {}) {
  const deps = { ...defaultDeps(), ...overrides }

  return [
    {
      name: 'qoder_input_status',
      description:
        'Read the Qoder CN CDP bridge state without changing anything: CDP port, page target, whether the chat composer was found, its current text / valueLength, and whether Qoder CN currently has focus (document.hasFocus()). Never activates Qoder CN, never steals focus, never moves the cursor. If CDP is not available, the error tells you whether Qoder CN is running and to call qoder_bridge_enable_cdp with confirmed:true once.',
      parameters: {},
      output: { schema: JSON_VALUE, render: renderJson },
      execute: wrap((args) => statusExecute(deps, args)),
      presentCall: () => ({ card: 'generic', title: 'Qoder CN bridge status', kind: 'read' }),
    },

    {
      name: 'qoder_input_type',
      description:
        "Type text into Qoder CN's chat composer over Electron CDP by injecting a real DOM input event (document.execCommand('insertText'), which fires beforeinput/input so React sees it), so Qoder CN can stay in the background: no activation, no focus stealing, no system cursor movement. mode=append (default) keeps existing text and inserts at the end; mode=replace clears the composer first. The result re-reads the composer and reports verified, channel, frontmost, value and valueLength so success can be checked. If QODER_FRONTMOST is returned, Qoder CN has focus and the user is actively using it: stop and wait until the user switches away, or retry with allowFrontmost:true only after the user explicitly tells you to go ahead (for example says \"你来\"). Never pass allowFrontmost:true on your own initiative.",
      parameters: {
        text: {
          type: 'string',
          required: true,
          description: 'Exact UTF-8 text to write into the Qoder CN composer (Chinese allowed; newlines allowed).',
        },
        mode: {
          type: 'string',
          enum: ['append', 'replace'],
          description:
            'append (default) keeps the existing composer text and inserts at the end; replace clears the composer first.',
        },
        allowFrontmost: {
          type: 'boolean',
          description:
            'Default false. When Qoder CN has focus (document.hasFocus()===true) the bridge refuses with QODER_FRONTMOST (red line: never touch the app the user is using). Set true only when the user has explicitly said you may control Qoder in this conversation.',
        },
      },
      output: { schema: JSON_VALUE, render: renderJson },
      execute: wrap((args) => typeExecute(deps, args)),
      presentCall: () => ({ card: 'generic', title: 'Type into Qoder CN', kind: 'execute' }),
    },

    {
      name: 'qoder_input_read',
      description:
        "Read the current text of Qoder CN's chat composer over CDP. Read-only: does not modify the composer, does not activate Qoder CN, does not steal focus. Returns value, valueLength, composer metadata (tagName/placeholder/rect) and the page's frontmost flag for verification.",
      parameters: {},
      output: { schema: JSON_VALUE, render: renderJson },
      execute: wrap((args) => readExecute(deps, args)),
      presentCall: () => ({ card: 'generic', title: 'Read Qoder CN composer', kind: 'read' }),
    },

    {
      name: 'qoder_input_clear',
      description:
        "Clear Qoder CN's chat composer over CDP (select all + delete, with a DOM fallback that dispatches an input event), without activating Qoder CN or stealing focus. Same red line as qoder_input_type: a QODER_FRONTMOST result means the user is using Qoder CN right now — wait until they switch away, or retry with allowFrontmost:true only after the user explicitly tells you to go ahead. Returns the re-read empty value, verified, channel, strategy and frontmost.",
      parameters: {
        allowFrontmost: {
          type: 'boolean',
          description:
            'Default false. When Qoder CN has focus the bridge refuses with QODER_FRONTMOST. Set true only when the user has explicitly said you may control Qoder in this conversation.',
        },
      },
      output: { schema: JSON_VALUE, render: renderJson },
      execute: wrap((args) => clearExecute(deps, args)),
      presentCall: () => ({ card: 'generic', title: 'Clear Qoder CN composer', kind: 'execute' }),
    },

    {
      name: 'qoder_input_send',
      description:
        "SENSITIVE — submit the current Qoder CN chat composer content over CDP: click the send button if one is found, otherwise dispatch an Enter key event to the composer. confirmed:true must reflect an explicit user request to send/submit this message in this conversation and must never be inferred or set on your own initiative; the bridge rejects unconfirmed submits with QODER_SUBMIT_NOT_CONFIRMED. Returns channel (cdp-send-button | cdp-enter-key), button info, before/after composer text and verified. If verified is false the message may still have been sent: check Qoder CN instead of retrying blindly (duplicate messages). If QODER_FRONTMOST is returned, wait until the user switches away or retry with allowFrontmost:true only after they explicitly tell you to go ahead.",
      parameters: {
        confirmed: {
          type: 'boolean',
          required: true,
          description:
            'Must be true. Set it only when the user explicitly asked you to send / submit this message; unconfirmed submits are rejected with QODER_SUBMIT_NOT_CONFIRMED.',
        },
        allowFrontmost: {
          type: 'boolean',
          description:
            'Default false. When Qoder CN has focus the bridge refuses with QODER_FRONTMOST. Set true only when the user has explicitly said you may control Qoder in this conversation.',
        },
      },
      output: { schema: JSON_VALUE, render: renderJson },
      execute: wrap((args) => sendExecute(deps, args)),
      presentCall: () => ({ card: 'generic', title: 'Send Qoder CN message', kind: 'execute' }),
    },

    {
      name: 'qoder_bridge_enable_cdp',
      description:
        'ONE-TIME SETUP / SENSITIVE: quit Qoder CN and relaunch it with --remote-debugging-port=<port> so the CDP bridge can attach, then wait up to 30 s for the port to become ready (port defaults to 9222, override with DSH_QODER_CDP_PORT). Requires confirmed:true and an explicit user request: it deliberately restarts Qoder CN (unsent composer text may be lost) and macOS may show a one-time Automation permission prompt for quitting the app. If CDP is already enabled it returns alreadyEnabled:true without touching the app. Call this once when qoder_input_* tools report QODER_CDP_UNAVAILABLE.',
      parameters: {
        confirmed: {
          type: 'boolean',
          required: true,
          description:
            'Must be true. Set it only when the user explicitly asks to enable the Qoder CDP bridge (it quits and restarts Qoder CN).',
        },
      },
      output: { schema: JSON_VALUE, render: renderJson },
      execute: wrap((args) => enableCdpExecute(deps, args)),
      presentCall: () => ({ card: 'generic', title: 'Enable Qoder CN CDP bridge', kind: 'execute' }),
    },
  ]
}
