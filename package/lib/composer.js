/**
 * dsh-qoder-input v2 · Qoder CN 聊天输入框的页面内操作（DOM 级，经 CDP Runtime.evaluate）。
 *
 * 设计要点（SPEC v2）：
 *   - 输入框识别启发式：placeholder 命中 → 宽 textarea → [contenteditable]/role=textbox/ProseMirror
 *     → 视口下半部最宽可编辑元素。
 *   - 写文字必须用 document.execCommand('insertText', false, text)，真实触发 beforeinput/input，
 *     React 受控组件才会更新；禁止直接 el.value = text。
 *   - 前台红线：页面里用 document.hasFocus() 判定用户是否正在用 Qoder；命中且未显式
 *     allowFrontmost=true 时返回 QODER_FRONTMOST。绝不 Page.bringToFront、绝不激活 App。
 *
 * 页面脚本以字符串形式下发；本模块的 host 侧函数只负责组织脚本、校验结果、抛 SPEC 错误码。
 */
import { QoderError } from './errors.js'

/** 页面里注入的辅助库（纯 DOM，无外部依赖）。 */
export const PAGE_LIB = String.raw`
const __qoderTag = (el) => String((el && el.tagName) || '').toUpperCase();
const __qoderRect = (el) => {
  const rect = el.getBoundingClientRect();
  return { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) };
};
const __qoderVisible = (el) => {
  if (!el || !el.isConnected) return false;
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const style = window.getComputedStyle(el);
  if (!style) return false;
  if (style.visibility === 'hidden' || style.display === 'none') return false;
  if (style.opacity !== '' && Number(style.opacity) === 0) return false;
  return true;
};
const __qoderIsTextControl = (el) => {
  const tag = __qoderTag(el);
  return tag === 'TEXTAREA' || tag === 'INPUT';
};
const __qoderEditable = (el) => {
  if (!el) return false;
  if (__qoderIsTextControl(el)) return el.disabled !== true && el.readOnly !== true;
  return el.isContentEditable === true;
};
const __qoderPlaceholder = (el) => String((el && (el.getAttribute('placeholder') || el.getAttribute('aria-placeholder') || el.getAttribute('data-placeholder'))) || '');
const __qoderReadValue = (el) => {
  if (!el) return '';
  if (__qoderIsTextControl(el)) return String(el.value == null ? '' : el.value);
  return String(el.innerText == null ? (el.textContent || '') : el.innerText);
};
const __qoderComposerInfo = (el) => {
  if (!el) return { found: false };
  const value = __qoderReadValue(el);
  return {
    found: true,
    tagName: __qoderTag(el),
    role: String(el.getAttribute('role') || ''),
    placeholder: __qoderPlaceholder(el),
    contentEditable: el.isContentEditable === true,
    readOnly: el.readOnly === true || el.getAttribute('aria-readonly') === 'true',
    disabled: el.disabled === true || el.getAttribute('aria-disabled') === 'true',
    valueKind: __qoderIsTextControl(el) ? 'value' : 'innerText',
    rect: __qoderRect(el),
    value: value,
    valueLength: value.length
  };
};
const __qoderCandidates = () => {
  const selector = 'textarea, input[type="text"], [contenteditable="true"], [role="textbox"], .ProseMirror';
  return Array.from(document.querySelectorAll(selector)).filter((el) => __qoderVisible(el) && __qoderEditable(el));
};
const __qoderInViewport = (el) => {
  const rect = __qoderRect(el);
  if (!rect || rect.width <= 0 || rect.height <= 0) return false;
  const viewportHeight = window.innerHeight || 0;
  return rect.y + rect.height > 0 && rect.y < viewportHeight;
};
const __qoderFindComposer = () => {
  const all = __qoderCandidates();
  const visible = all.filter(__qoderInViewport);
  const candidates = visible.length > 0 ? visible : all;
  const byPlaceholder = candidates.find((el) => /输入|发送|消息|询问|提问|input|message|ask|send/i.test(__qoderPlaceholder(el)));
  if (byPlaceholder) return { el: byPlaceholder, strategy: 'placeholder' };
  const wideTextareas = candidates.filter((el) => __qoderTag(el) === 'TEXTAREA' && __qoderRect(el).width > 300);
  wideTextareas.sort((a, b) => __qoderRect(b).width - __qoderRect(a).width);
  if (wideTextareas[0]) return { el: wideTextareas[0], strategy: 'wide-textarea' };
  const viewportMiddle = (window.innerHeight || 0) / 2;
  const bottomHalf = candidates.filter((el) => {
    const rect = __qoderRect(el);
    return rect && rect.y + rect.height > viewportMiddle;
  });
  const pool = bottomHalf.length > 0 ? bottomHalf : candidates;
  const semantic = pool.find((el) => el.getAttribute('role') === 'textbox' || String(el.className || '').indexOf('ProseMirror') >= 0);
  if (semantic) return { el: semantic, strategy: 'contenteditable' };
  pool.sort((a, b) => __qoderRect(b).width - __qoderRect(a).width);
  if (pool[0]) return { el: pool[0], strategy: 'bottom-half-widest' };
  return null;
};
const __qoderPageState = () => ({
  frontmost: document.hasFocus() === true,
  visibilityState: String(document.visibilityState || ''),
  title: String(document.title || ''),
  url: String(location.href || '')
});
const __qoderGuardFrontmost = (allowFrontmost) => {
  if (allowFrontmost !== true && document.hasFocus() === true) {
    return { refused: 'QODER_FRONTMOST', frontmost: true, visibilityState: String(document.visibilityState || '') };
  }
  return null;
};
const __qoderFocus = (el) => {
  try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (error) {}
  try { el.focus({ preventScroll: true }); } catch (error) {
    try { el.focus(); } catch (error2) {}
  }
  return document.activeElement === el;
};
const __qoderSelectAll = (el) => {
  if (__qoderIsTextControl(el)) {
    try { el.focus(); el.select(); return true; } catch (error) { return false; }
  }
  const selection = window.getSelection();
  if (!selection) return false;
  const range = document.createRange();
  range.selectNodeContents(el);
  selection.removeAllRanges();
  selection.addRange(range);
  return true;
};
const __qoderType = (el, text, mode) => {
  __qoderFocus(el);
  if (mode === 'replace') __qoderSelectAll(el);
  let inserted = false;
  try { inserted = document.execCommand('insertText', false, text) === true; } catch (error) { inserted = false; }
  const value = __qoderReadValue(el);
  return {
    found: true,
    focused: document.activeElement === el,
    channel: 'cdp-insertText',
    strategy: 'execCommand-insertText',
    mode: mode,
    inserted: inserted,
    value: value,
    valueLength: value.length,
    verified: value.indexOf(text) >= 0
  };
};
const __qoderClear = (el) => {
  __qoderFocus(el);
  __qoderSelectAll(el);
  let strategy = 'none';
  try { if (document.execCommand('delete') === true) strategy = 'execCommand-delete'; } catch (error) {}
  let value = __qoderReadValue(el);
  if (value.length > 0) {
    try {
      if (__qoderIsTextControl(el)) {
        if (typeof el.setRangeText === 'function') el.setRangeText('', 0, String(el.value || '').length, 'end');
        else el.value = '';
      } else {
        el.textContent = '';
      }
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward', data: null }));
      strategy = 'value-reset-fallback';
    } catch (error) {}
    value = __qoderReadValue(el);
  }
  return {
    found: true,
    focused: document.activeElement === el,
    strategy: strategy,
    channel: 'cdp-' + strategy,
    value: value,
    valueLength: value.length,
    cleared: value.length === 0
  };
};
const __qoderButtonText = (el) => {
  const parts = [el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid'), el.innerText, el.textContent];
  return parts.filter((part) => typeof part === 'string' && part !== '').join(' ').replace(/\s+/g, ' ').trim();
};
const __qoderClickable = (el) => __qoderVisible(el) && el.disabled !== true && el.getAttribute('aria-disabled') !== 'true';
const __qoderDescribeButton = (el) => ({
  tagName: __qoderTag(el),
  role: String(el.getAttribute('role') || ''),
  ariaLabel: String(el.getAttribute('aria-label') || ''),
  testId: String(el.getAttribute('data-testid') || ''),
  text: String(el.innerText || el.textContent || '').trim().slice(0, 60),
  rect: __qoderRect(el)
});
const __qoderSendNegative = /停止|中止|取消|stop|cancel|编辑|重新|重发|再发|edit|resend|regenerate|retry/i;
const __qoderSendPositive = /发送|提交|send|submit/i;
const __qoderIsSendCandidate = (el) => {
  const label = String(el.getAttribute('aria-label') || '');
  const testId = String(el.getAttribute('data-testid') || '');
  const text = __qoderButtonText(el);
  if (__qoderSendNegative.test(label + ' ' + testId + ' ' + text)) return false;
  if (__qoderSendPositive.test(label)) return true;
  if (/send|submit/i.test(testId)) return true;
  return __qoderSendPositive.test(text);
};
const __qoderFindSendButton = (composer) => {
  const all = Array.from(document.querySelectorAll('button, [role="button"], [data-testid]')).filter(__qoderClickable);
  const candidates = all.filter(__qoderIsSendCandidate);
  if (composer) {
    let container = composer;
    for (let depth = 0; depth < 6 && container && container.parentElement; depth += 1) {
      container = container.parentElement;
      if (container.tagName === 'FORM' || /composer|input|chat|prompt/i.test(String(container.className || ''))) break;
    }
    if (container) {
      const local = Array.from(container.querySelectorAll('button, [role="button"], [data-testid]')).filter(__qoderClickable).filter(__qoderIsSendCandidate);
      if (local.length > 0) return { el: local[0], info: __qoderDescribeButton(local[0]) };
    }
    if (candidates.length > 0) {
      const box = __qoderRect(composer);
      if (box) {
        const cx = box.x + box.width / 2;
        const cy = box.y + box.height / 2;
        const dist = (el) => {
          const r = __qoderRect(el);
          return r ? Math.hypot(r.x + r.width / 2 - cx, r.y + r.height / 2 - cy) : Number.POSITIVE_INFINITY;
        };
        candidates.sort((a, b) => dist(a) - dist(b));
        if (dist(candidates[0]) <= 420) return { el: candidates[0], info: __qoderDescribeButton(candidates[0]) };
      }
    }
  }
  return candidates.length > 0 ? { el: candidates[0], info: __qoderDescribeButton(candidates[0]) } : null;
};
const __qoderSettle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
`

/**
 * 组装一个页面内自执行表达式。kind 会以注释形式写入源码，便于自测用 stub client 区分操作。
 * @param {string} kind
 * @param {string} body
 */
export function pageExpression(kind, body) {
  return '(async function () {\n' + PAGE_LIB + '\n/* qoder-cdp:' + kind + ' */\n' + body + '\n})()'
}

const PROBE_BODY = String.raw`
const found = __qoderFindComposer();
const state = __qoderPageState();
return Object.assign({}, state, {
  found: found !== null,
  strategy: found ? found.strategy : null,
  composer: found ? __qoderComposerInfo(found.el) : { found: false },
  activeTag: __qoderTag(document.activeElement)
});
`

/**
 * @param {{ text: string, mode: 'append' | 'replace', allowFrontmost: boolean }} options
 */
export function typeScript(options) {
  const allow = options.allowFrontmost === true ? 'true' : 'false'
  const body = [
    'const found = __qoderFindComposer();',
    'const state = __qoderPageState();',
    'if (!found) return Object.assign({}, state, { found: false, composer: { found: false } });',
    'const guard = __qoderGuardFrontmost(' + allow + ');',
    'if (guard) return Object.assign({}, state, guard, { found: true });',
    'const typed = __qoderType(found.el, ' + JSON.stringify(options.text) + ', ' + JSON.stringify(options.mode) + ');',
    'return Object.assign({}, state, typed, { composerStrategy: found.strategy, composer: __qoderComposerInfo(found.el) });',
  ].join('\n')
  return pageExpression('type', body)
}

/**
 * @param {{ allowFrontmost: boolean }} options
 */
export function clearScript(options) {
  const allow = options.allowFrontmost === true ? 'true' : 'false'
  const body = [
    'const found = __qoderFindComposer();',
    'const state = __qoderPageState();',
    'if (!found) return Object.assign({}, state, { found: false, composer: { found: false } });',
    'const guard = __qoderGuardFrontmost(' + allow + ');',
    'if (guard) return Object.assign({}, state, guard, { found: true });',
    'const cleared = __qoderClear(found.el);',
    'return Object.assign({}, state, cleared, { composerStrategy: found.strategy, composer: __qoderComposerInfo(found.el) });',
  ].join('\n')
  return pageExpression('clear', body)
}

/**
 * @param {{ allowFrontmost: boolean }} options
 */
export function submitScript(options) {
  const allow = options.allowFrontmost === true ? 'true' : 'false'
  const body = [
    'const found = __qoderFindComposer();',
    'const state = __qoderPageState();',
    'if (!found) return Object.assign({}, state, { found: false, composer: { found: false } });',
    'const guard = __qoderGuardFrontmost(' + allow + ');',
    'if (guard) return Object.assign({}, state, guard, { found: true });',
    'const composerBefore = __qoderComposerInfo(found.el);',
    'const before = __qoderReadValue(found.el);',
    'const target = __qoderFindSendButton(found.el);',
    'let channel = null;',
    'let button = null;',
    'let warning = null;',
    'const pressEnter = () => {',
    '  __qoderFocus(found.el);',
    '  const init = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true };',
    '  found.el.dispatchEvent(new KeyboardEvent("keydown", init));',
    '  found.el.dispatchEvent(new KeyboardEvent("keypress", init));',
    '  found.el.dispatchEvent(new KeyboardEvent("keyup", init));',
    '  document.dispatchEvent(new KeyboardEvent("keydown", init));',
    '};',
    'if (target) {',
    '  button = target.info;',
    '  try { target.el.click(); channel = "cdp-send-button"; } catch (error) { channel = null; }',
    '}',
    'if (!channel) {',
    '  pressEnter();',
    '  channel = "cdp-enter-key";',
    '}',
    'await __qoderSettle(220);',
    'const clearOf = (value) => String(value).replace(/\u200b/g, "").trim() === "";',
    'let afterFound = __qoderFindComposer();',
    'let afterValue = afterFound ? __qoderReadValue(afterFound.el) : "";',
    'if (!clearOf(afterValue) && channel === "cdp-send-button") {',
    '  if (afterValue === before) {',
    '    pressEnter();',
    '    channel = "cdp-send-button+enter-key";',
    '    await __qoderSettle(220);',
    '    afterFound = __qoderFindComposer();',
    '    afterValue = afterFound ? __qoderReadValue(afterFound.el) : "";',
    '  } else {',
    '    warning = "The send button changed the composer content without submitting. Aborted before pressing Enter to avoid submitting the wrong text.";',
    '  }',
    '}',
    'const verified = clearOf(afterValue);',
    'return Object.assign({}, state, {',
    '  found: true,',
    '  composerStrategy: found.strategy,',
    '  submitted: verified,',
    '  channel: channel,',
    '  button: button,',
    '  warning: warning,',
    '  before: before,',
    '  after: { value: afterValue, valueLength: afterValue.length },',
    '  verified: verified,',
    '  composer: afterFound ? __qoderComposerInfo(afterFound.el) : composerBefore',
    '});',
  ].join('\n')
  return pageExpression('submit', body)
}

function assertClient(client) {
  if (!client || typeof client.evaluate !== 'function') {
    throw new QoderError('QODER_BAD_REQUEST', 'composer: a CDP client with evaluate() is required.')
  }
}

function commonState(result) {
  return {
    frontmost: result.frontmost === true,
    visibilityState: typeof result.visibilityState === 'string' ? result.visibilityState : null,
    documentTitle: typeof result.title === 'string' ? result.title : null,
    documentUrl: typeof result.url === 'string' ? result.url : null,
  }
}

function assertNotRefused(result) {
  if (result && result.refused === 'QODER_FRONTMOST') {
    throw new QoderError(
      'QODER_FRONTMOST',
      'Qoder CN is the current foreground app (document.hasFocus() === true), so the user is actively using it and the workspace red line forbids touching it. Wait until the user switches away, or retry with allowFrontmost:true only after the user explicitly says you may control Qoder (e.g. "你来" / "go ahead").',
    )
  }
}

function assertComposerFound(result, action) {
  if (!result || result.found === false || !result.composer || result.composer.found === false) {
    throw new QoderError(
      'QODER_COMPOSER_NOT_FOUND',
      `Could not find the Qoder CN chat composer while trying to ${action}. Open a Qoder CN conversation page with the message input visible, then retry.`,
    )
  }
}

/**
 * 读页面状态 + 输入框（不会拒绝前台；仅 observation）。
 * @param {{ evaluate: (expression: string) => Promise<any> }} client
 */
export async function probePage(client) {
  assertClient(client)
  const result = await client.evaluate(pageExpression('probe', PROBE_BODY))
  if (!result || typeof result !== 'object') {
    throw new QoderError('QODER_EVALUATE_FAILED', 'The Qoder page returned no state for the status probe.')
  }
  return result
}

/**
 * 定位输入框并返回可核对字段；找不到时返回 { found:false }（status 用）。
 */
export async function locateComposer(client) {
  const result = await probePage(client)
  const composer = result.composer && result.composer.found !== false ? result.composer : { found: false }
  return { ...commonState(result), strategy: result.strategy ?? null, composer }
}

/**
 * 读取输入框当前文字；找不到输入框报 QODER_COMPOSER_NOT_FOUND。
 */
export async function readComposer(client) {
  const result = await probePage(client)
  assertComposerFound(result, 'read the composer')
  const composer = result.composer
  const value = typeof composer.value === 'string' ? composer.value : ''
  return {
    ...commonState(result),
    strategy: result.strategy ?? null,
    channel: 'cdp-dom',
    composer,
    value,
    valueLength: typeof composer.valueLength === 'number' ? composer.valueLength : value.length,
  }
}

/**
 * 向输入框写文字（DOM insertText）；成功返回 verified 结果，失败抛 SPEC 错误。
 * @param {{ evaluate: (expression: string) => Promise<any> }} client
 * @param {{ text: string, mode?: 'append' | 'replace', allowFrontmost?: boolean }} options
 */
export async function typeIntoComposer(client, options = {}) {
  assertClient(client)
  const { text } = options
  const mode = options.mode === 'replace' ? 'replace' : 'append'
  if (typeof text !== 'string' || text.length === 0) {
    throw new QoderError('QODER_BAD_REQUEST', 'composer.typeIntoComposer: text must be a non-empty string.')
  }
  const result = await client.evaluate(typeScript({ text, mode, allowFrontmost: options.allowFrontmost === true }))
  assertNotRefused(result)
  assertComposerFound(result, 'type into the composer')
  const value = typeof result.value === 'string' ? result.value : typeof result.composer.value === 'string' ? result.composer.value : ''
  const verified = result.verified === true
  if (!verified) {
    throw new QoderError(
      'QODER_EVALUATE_FAILED',
      `DOM insertText ran but the read-back composer value does not contain the expected text (current value length ${value.length}). The composer may be read-only or the page may have re-rendered during the write; call qoder_input_read to inspect it.`,
      { mode, valueLength: value.length },
    )
  }
  return {
    ...commonState(result),
    channel: typeof result.channel === 'string' ? result.channel : 'cdp-insertText',
    strategy: result.strategy ?? result.composer?.strategy ?? null,
    mode,
    focused: result.focused === true,
    verified: true,
    composer: result.composer ?? { found: false },
    value,
    valueLength: typeof result.valueLength === 'number' ? result.valueLength : value.length,
  }
}

/**
 * 清空输入框（select all + execCommand delete，失败回退 DOM 重置 + input 事件）。
 * @param {{ evaluate: (expression: string) => Promise<any> }} client
 * @param {{ allowFrontmost?: boolean }} [options]
 */
export async function clearComposer(client, options = {}) {
  assertClient(client)
  const result = await client.evaluate(clearScript({ allowFrontmost: options.allowFrontmost === true }))
  assertNotRefused(result)
  assertComposerFound(result, 'clear the composer')
  const value = typeof result.value === 'string' ? result.value : ''
  const verified = result.cleared === true || value.length === 0
  if (!verified) {
    throw new QoderError(
      'QODER_EVALUATE_FAILED',
      `The composer still contains ${value.length} character(s) after the clear attempt (strategy: ${result.strategy ?? 'unknown'}); call qoder_input_read to inspect it before retrying.`,
      { strategy: result.strategy ?? null, valueLength: value.length },
    )
  }
  return {
    ...commonState(result),
    channel: typeof result.channel === 'string' ? result.channel : 'cdp-clear',
    strategy: result.strategy ?? 'unknown',
    focused: result.focused === true,
    verified: true,
    composer: result.composer ?? { found: false },
    value: '',
    valueLength: 0,
  }
}

/**
 * 提交当前输入框内容（优先点发送按钮，找不到则向 composer/document 派发 Enter）。
 * 注意：verified=false 不代表没发出去（只能说明输入框没清空/没变化），调用方不得盲目重试。
 * @param {{ evaluate: (expression: string) => Promise<any> }} client
 * @param {{ allowFrontmost?: boolean }} [options]
 */
export async function submitComposer(client, options = {}) {
  assertClient(client)
  const result = await client.evaluate(submitScript({ allowFrontmost: options.allowFrontmost === true }))
  assertNotRefused(result)
  assertComposerFound(result, 'submit the composer')
  if (typeof result.channel !== 'string' || result.channel === '') {
    throw new QoderError('QODER_EVALUATE_FAILED', 'Could not press the Qoder CN send button nor dispatch Enter to the composer; nothing was submitted.')
  }
  const verified = result.verified === true
  const after = result.after && typeof result.after === 'object' ? result.after : { value: '', valueLength: 0 }
  return {
    ...commonState(result),
    channel: result.channel,
    button: result.button ?? null,
    submitted: result.submitted !== false,
    verified,
    before: typeof result.before === 'string' ? result.before : '',
    after: { value: typeof after.value === 'string' ? after.value : '', valueLength: typeof after.valueLength === 'number' ? after.valueLength : 0 },
    composer: result.composer ?? { found: false },
    warning: verified
      ? null
      : (typeof result.warning === 'string' && result.warning !== ''
          ? result.warning
          : 'The composer was not observed to clear or change after the submit action, so delivery could not be verified. The message may still have been sent — check Qoder CN before retrying; never retry blindly (duplicate messages).'),
  }
}
