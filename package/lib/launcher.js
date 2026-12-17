/**
 * dsh-qoder-input v2 · 一次性启用 CDP 的启动器（quit → launch → 等端口就绪）。
 *
 * 为什么需要它（SPEC v2 实测坑）：
 *   1. Qoder CN 单实例：已有实例在跑时，带 --remote-debugging-port 的新实例会自己退出，
 *      所以必须先退出旧实例再带 flag 启动。
 *   2. DSH 宿主进程环境里有 ELECTRON_RUN_AS_NODE=1。**`open -a` 也会把它传给被启动的 App**
 *      （2026-11-23 实测：直接 open 导致 Qoder 以 Node 模式跑、报 bad option 后立即退出，
 *      表现就是「退出成功但没起来」）。所以 open 和 direct-exec 两条路径都必须先删掉这个变量。
 *
 * 所有系统调用都通过 deps 注入，selftest 用 stub 覆盖（不真正杀 App / 不占端口）。
 */
import { execFile, spawn as nodeSpawn } from 'node:child_process'

import { cdpEndpoint, discoverTargets, probeCdpVersion, resolveCdpPort } from './cdp.js'
import { QoderError } from './errors.js'

/** 会破坏 Electron 启动的环境变量（宿主继承来的）。 */
const HOSTILE_ENV_KEYS = ['ELECTRON_RUN_AS_NODE']

/**
 * 复制一份内核环境并删掉宿主 Electrons 变量。
 * @returns {{ env: Record<string, string | undefined>, removedEnv: string[] }}
 */
export function sanitizeLaunchEnv(source) {
  const env = { ...(source ?? process.env) }
  const removedEnv = []
  for (const key of HOSTILE_ENV_KEYS) {
    if (Object.prototype.hasOwnProperty.call(env, key)) {
      delete env[key]
      removedEnv.push(key)
    }
  }
  return { env, removedEnv }
}

/** Qoder CN 的 bundleId（macOS）。 */
export const APP_BUNDLE_ID = 'com.qodercn.app'
/** Qoder CN 的显示名 / App 名。 */
export const APP_NAME = 'Qoder CN'
/** 等 CDP 端口就绪的最长时间（SPEC v2：30s）。 */
export const READY_TIMEOUT_MS = 30_000
/** 等端口就绪的轮询间隔。 */
export const READY_POLL_INTERVAL_MS = 300
/** 等 Qoder 进程退出的最长时间。 */
export const QUIT_TIMEOUT_MS = 12_000
/** 等进程退出的轮询间隔。 */
export const QUIT_POLL_INTERVAL_MS = 300
/** 退出后到重新启动之间的稳定等待。 */
export const QUIT_SETTLE_MS = 600

function truncate(text, max = 400) {
  const value = String(text ?? '')
  return value.length <= max ? value : `${value.slice(0, max)}…`
}

/** 真实 execFile 封装（Promise 化，超时 + 大 buffer + 可选自定义 env）。 */
function runCommand(command, args = [], options = {}) {
  return new Promise((resolve, reject) => {
    const execOptions = {
      timeout: options.timeoutMs ?? 15_000,
      maxBuffer: 8 * 1024 * 1024,
      encoding: 'utf8',
    }
    if (options.env !== undefined) execOptions.env = options.env
    execFile(command, args, execOptions, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout
        error.stderr = stderr
        reject(error)
        return
      }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

/**
 * 默认系统依赖（自测时整体替换）。
 */
export function createSystemDeps(overrides = {}) {
  return {
    env: process.env,
    fetchImpl: (url, init) => globalThis.fetch(url, init),
    run: runCommand,
    spawn: (command, args, options) => nodeSpawn(command, args, options),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    ...overrides,
  }
}

/**
 * Qoder CN 是否在运行（true / false / null=未知）。
 * 优先 lsappinfo（不需要 TCC），回退 pgrep。
 */
export async function isQoderRunning(deps = createSystemDeps()) {
  try {
    const { stdout } = await deps.run('/usr/bin/lsappinfo', ['list'], { timeoutMs: 6_000 })
    // 列表里出现该 bundleID 即运行中；poll 到列表为空说明 App 已退出（不能因此回退到 pgrep）。
    return String(stdout ?? '').includes(`bundleID="${APP_BUNDLE_ID}"`)
  } catch {
    // lsappinfo 不可用，走 pgrep 兜底。
  }
  try {
    const { stdout } = await deps.run('/usr/bin/pgrep', ['-f', `${APP_NAME}.app/Contents/MacOS`], { timeoutMs: 5_000 })
    return String(stdout ?? '').trim() !== ''
  } catch (error) {
    if (error && String(error.code) === '1') return false // pgrep: 无匹配进程
    return null
  }
}

async function waitForAppExit(deps, timeoutMs = QUIT_TIMEOUT_MS) {
  const started = deps.now()
  while (deps.now() - started < timeoutMs) {
    const running = await isQoderRunning(deps)
    if (running === false) return true
    await deps.sleep(QUIT_POLL_INTERVAL_MS)
  }
  return (await isQoderRunning(deps)) === false
}

/**
 * 优雅退出 Qoder CN（osascript AppleEvent quit），失败时退回 killall -TERM，然后等进程消失。
 * @returns {Promise<{ wasRunning: boolean, method: 'none' | 'osascript' | 'killall-term', warning: string | null }>}
 */
export async function quitQoder(deps = createSystemDeps()) {
  const running = await isQoderRunning(deps)
  if (running === false) return { wasRunning: false, method: 'none', warning: null }

  const result = { wasRunning: running !== false, method: 'osascript', warning: null }
  try {
    await deps.run('/usr/bin/osascript', ['-e', `tell application id "${APP_BUNDLE_ID}" to quit`], { timeoutMs: 15_000 })
  } catch (error) {
    result.method = 'killall-term'
    result.warning = `Graceful AppleScript quit failed (${truncate(error && error.message ? error.message : error)}); fell back to killall -TERM.`
    try {
      await deps.run('/usr/bin/killall', ['-TERM', APP_NAME], { timeoutMs: 5_000 })
    } catch (killError) {
      throw new QoderError(
        'QODER_CDP_UNAVAILABLE',
        `Could not quit Qoder CN automatically (AppleScript: ${truncate(error && error.message ? error.message : error)}; killall: ${truncate(killError && killError.message ? killError.message : killError)}). Quit Qoder CN manually, then retry qoder_bridge_enable_cdp.`,
      )
    }
  }

  const exited = await waitForAppExit(deps)
  if (!exited) {
    throw new QoderError(
      'QODER_CDP_UNAVAILABLE',
      `Qoder CN is still running ${QUIT_TIMEOUT_MS} ms after the quit request. If macOS blocked Automation, allow DSH Desktop under System Settings → Privacy & Security → Automation; otherwise quit Qoder CN manually and retry qoder_bridge_enable_cdp.`,
    )
  }
  return result
}

/**
 * 定位 Qoder CN 的二进制（仅 direct-exec 兜底路径需要）。
 * @returns {Promise<{ appPath: string, binary: string }>}
 */
export async function resolveQoderAppBinary(deps = createSystemDeps()) {
  const candidates = []
  try {
    const { stdout } = await deps.run('/usr/bin/mdfind', [`kMDItemCFBundleIdentifier == '${APP_BUNDLE_ID}'`], { timeoutMs: 5_000 })
    for (const line of String(stdout ?? '').split('\n')) {
      const candidate = line.trim()
      if (candidate.endsWith('.app')) candidates.push(candidate)
    }
  } catch {
    // mdfind 不可用时只用默认路径。
  }
  if (!candidates.includes(`/Applications/${APP_NAME}.app`)) candidates.push(`/Applications/${APP_NAME}.app`)

  for (const appPath of candidates) {
    try {
      const { stdout } = await deps.run(
        '/usr/bin/plutil',
        ['-extract', 'CFBundleExecutable', 'raw', '-o', '-', `${appPath}/Contents/Info.plist`],
        { timeoutMs: 5_000 },
      )
      const executable = String(stdout ?? '').trim()
      if (executable !== '') return { appPath, binary: `${appPath}/Contents/MacOS/${executable}` }
    } catch {
      // 继续尝试下一个候选 App 路径。
    }
  }
  throw new QoderError(
    'QODER_CDP_UNAVAILABLE',
    `Could not locate the Qoder CN application bundle (bundle id ${APP_BUNDLE_ID}) to launch it directly. Start it manually with: open -a "${APP_NAME}" --args --remote-debugging-port=<port>, then retry.`,
  )
}

/**
 * 带调试端口启动 Qoder CN。
 * 先用「干净 env + `open -a`」把 App 交给 launchd 启动（保留 Dock/启动项体验），
 * 启动后确认进程真的活着；没起来再退回直接 exec 二进制（同样用干净 env）。
 */
export async function launchQoder(port, deps = createSystemDeps()) {
  const flag = `--remote-debugging-port=${port}`
  const openArgs = ['-a', APP_NAME, '--args', flag]
  const { env, removedEnv } = sanitizeLaunchEnv(deps.env ?? process.env)
  let openError = null

  try {
    // 关键：`open` 会把自身 env 交给被启动的 App，所以这里也必须用干净 env。
    await deps.run('/usr/bin/open', openArgs, { timeoutMs: 10_000, env })
    // `open` 退出码 0 不代表 App 起来了（Electron 可能因环境/参数立即退出），必须等进程出现。
    const started = await waitForAppStart(deps, 5_000)
    if (started) {
      return { method: 'open', command: '/usr/bin/open', args: openArgs, envSanitized: removedEnv.length > 0, removedEnv }
    }
    openError = new Error(`open -a "${APP_NAME}" returned success but Qoder CN did not stay running`)
  } catch (error) {
    openError = error
  }

  const { appPath, binary } = await resolveQoderAppBinary(deps)
  let child = null
  try {
    child = deps.spawn(binary, [flag], { env, detached: true, stdio: 'ignore' })
  } catch (error) {
    throw new QoderError(
      'QODER_CDP_UNAVAILABLE',
      `Failed to launch Qoder CN (open: ${truncate(openError && openError.message ? openError.message : openError)}; direct exec ${binary} ${flag}: ${error instanceof Error ? error.message : String(error)}). Start it manually: open -a "${APP_NAME}" --args --remote-debugging-port=${port}`,
    )
  }
  if (child && typeof child.unref === 'function') child.unref()
  const started = await waitForAppStart(deps, 8_000)
  return {
    method: 'direct-exec',
    command: binary,
    args: [flag],
    appPath,
    envSanitized: true,
    removedEnv,
    appStarted: started,
    openError: truncate(openError && openError.message ? openError.message : openError),
  }
}

/** 等 App 进程出现（最多 timeoutMs），返回是否出现。 */
async function waitForAppStart(deps, timeoutMs) {
  const started = deps.now()
  while (deps.now() - started <= timeoutMs) {
    if ((await isQoderRunning(deps)) === true) return true
    await deps.sleep(QUIT_POLL_INTERVAL_MS)
  }
  return (await isQoderRunning(deps)) === true
}

/**
 * 轮询 /json/version 直到 CDP 就绪（最长 30s），返回版本信息与 target 数。
 */
export async function waitForCdpReady(port, deps = createSystemDeps(), options = {}) {
  const timeoutMs = options.timeoutMs ?? READY_TIMEOUT_MS
  const started = deps.now()
  let attempts = 0
  while (deps.now() - started <= timeoutMs) {
    attempts += 1
    const probe = await probeCdpVersion({ port, fetchImpl: deps.fetchImpl, timeoutMs: 1_500 })
    if (probe.available) {
      let targets = []
      try {
        targets = await discoverTargets({ port, fetchImpl: deps.fetchImpl, timeoutMs: 2_000 })
      } catch {
        // target 列表失败不影响「端口就绪」的结论，返回空列表。
      }
      return { version: probe.version, targets, targetCount: targets.length, attempts, waitedMs: deps.now() - started }
    }
    await deps.sleep(READY_POLL_INTERVAL_MS)
  }
  throw new QoderError(
    'QODER_CDP_UNAVAILABLE',
    `CDP did not become ready on ${cdpEndpoint(port)} within ${timeoutMs} ms (${attempts} probes). Qoder CN may have failed to start with the debugging flag. Check that Qoder CN is running, or start it manually: open -a "${APP_NAME}" --args --remote-debugging-port=${port}; then retry.`,
  )
}

function summarizeTargets(targets) {
  return (Array.isArray(targets) ? targets : []).map((item) => ({
    id: item && item.id != null ? item.id : null,
    type: item && item.type != null ? item.type : null,
    title: item && item.title != null ? item.title : null,
    url: item && item.url != null ? item.url : null,
  }))
}

/**
 * 一次性启用 CDP：已就绪则直接返回；否则 quit → launch(--remote-debugging-port) → 等就绪。
 *
 * @param {{ confirmed?: boolean, timeoutMs?: number }} options
 * @param {ReturnType<typeof createSystemDeps>} [deps]
 */
export async function enableCdp(options = {}, deps = createSystemDeps()) {
  if (options.confirmed !== true) {
    throw new QoderError(
      'QODER_BAD_REQUEST',
      'qoder_bridge_enable_cdp requires "confirmed": true. It quits and restarts Qoder CN with a CDP debugging port, so only set it after the user explicitly asks to enable the bridge.',
    )
  }
  const port = resolveCdpPort(deps.env ?? process.env)
  const endpoint = cdpEndpoint(port)
  const steps = []

  const existing = await probeCdpVersion({ port, fetchImpl: deps.fetchImpl, timeoutMs: 1_500 })
  if (existing.available) {
    let targets = []
    try {
      targets = await discoverTargets({ port, fetchImpl: deps.fetchImpl, timeoutMs: 2_000 })
    } catch {
      // 端口已就绪但 target 列表暂时失败，仍然算已启用。
    }
    steps.push('cdp-already-ready')
    return {
      port,
      endpoint,
      alreadyEnabled: true,
      version: existing.version,
      targetCount: targets.length,
      targets: summarizeTargets(targets),
      quit: null,
      launch: null,
      steps,
    }
  }

  const runningBefore = await isQoderRunning(deps)
  let quit = null
  if (runningBefore === false) {
    steps.push('app-not-running')
  } else {
    quit = await quitQoder(deps)
    steps.push(`quit:${quit.method}`)
  }
  await deps.sleep(QUIT_SETTLE_MS)
  const launch = await launchQoder(port, deps)
  steps.push(`launch:${launch.method}`)
  const ready = await waitForCdpReady(port, deps, { timeoutMs: options.timeoutMs ?? READY_TIMEOUT_MS })
  steps.push('cdp-ready')

  return {
    port,
    endpoint,
    alreadyEnabled: false,
    version: ready.version,
    targetCount: ready.targetCount,
    targets: summarizeTargets(ready.targets),
    attempts: ready.attempts,
    waitedMs: ready.waitedMs,
    quit: quit ? { method: quit.method, wasRunning: quit.wasRunning, warning: quit.warning } : { method: 'none', wasRunning: false },
    launch,
    steps,
  }
}
