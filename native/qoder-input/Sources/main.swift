// qoder-input · macOS Accessibility helper for Qoder CN
//
// 单行 JSON 请求走 stdin，单行 JSON 响应走 stdout。
// 命令：health / status / candidates / dump / focus / type / read / clear / submit
// 设计红线：
//   * 绝不激活目标 App、绝不 AXRaise、绝不移动系统光标、绝不抢焦点；
//   * 目标 App 是系统前台 App 时默认拒绝（QODER_FRONTMOST），除非请求显式 allowFrontmost=true；
//   * submit 属于敏感动作，必须 confirmed=true。
//
// 协议见仓库 qoder-bridge/SPEC.md 第 1 节。

import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

private let HELPER_VERSION = "1.0.0"
private let QODER_BUNDLE_ID = "com.qodercn.app"
private let QODER_NAME_HINTS = ["Qoder"]
private let MAX_NODES = 6000
private let MAX_DEPTH = 60

// Carbon 虚拟键码（避免为几个常量链接 HIToolbox）。
private let keyCodeA: CGKeyCode = 0x00
private let keyCodeReturn: CGKeyCode = 0x24
private let keyCodeDelete: CGKeyCode = 0x33

private struct QError: Error {
    let code: String
    let message: String
}

private func qe(_ code: String, _ message: String) -> QError {
    QError(code: code, message: message)
}

private func emit(_ payload: [String: Any], exitCode: Int32) -> Never {
    let data = (try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]))
        ?? Data(#"{"ok":false,"error":{"code":"QODER_BAD_REQUEST","message":"response serialization failed"}}"#.utf8)
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data("\n".utf8))
    exit(exitCode)
}

private func ok(_ value: Any) -> Never {
    emit(["ok": true, "value": value], exitCode: 0)
}

private func fail(_ error: QError) -> Never {
    emit(["ok": false, "error": ["code": error.code, "message": error.message]], exitCode: 2)
}

// MARK: - Accessibility primitives

private func copyAttr(_ element: AXUIElement, _ name: String) -> AnyObject? {
    var value: AnyObject?
    guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
    return value
}

private func attrString(_ element: AXUIElement, _ name: String) -> String {
    if let value = copyAttr(element, name) as? String { return value }
    return ""
}

private func attrBool(_ element: AXUIElement, _ name: String) -> Bool? {
    (copyAttr(element, name) as? NSNumber)?.boolValue
}

private func isSettable(_ element: AXUIElement, _ name: String) -> Bool {
    var settable = DarwinBoolean(false)
    let result = AXUIElementIsAttributeSettable(element, name as CFString, &settable)
    return result == .success && settable.boolValue
}

private func elementFrame(_ element: AXUIElement) -> CGRect? {
    var point = CGPoint.zero
    var size = CGSize.zero
    guard let positionValue = copyAttr(element, "AXPosition") as! AXValue? else { return nil }
    guard AXValueGetValue(positionValue, .cgPoint, &point) else { return nil }
    guard let sizeValue = copyAttr(element, "AXSize") as! AXValue? else { return nil }
    guard AXValueGetValue(sizeValue, .cgSize, &size) else { return nil }
    return CGRect(origin: point, size: size)
}

private func frameJSON(_ rect: CGRect) -> [String: Any] {
    [
        "x": Int(rect.origin.x.rounded()),
        "y": Int(rect.origin.y.rounded()),
        "width": Int(rect.size.width.rounded()),
        "height": Int(rect.size.height.rounded()),
    ]
}

private func actions(_ element: AXUIElement) -> [String] {
    var names: CFArray?
    guard AXUIElementCopyActionNames(element, &names) == .success,
          let list = names as? [String] else { return [] }
    return list
}

private func setAXValue(_ element: AXUIElement, _ name: String, _ value: Any) -> Bool {
    AXUIElementSetAttributeValue(element, name as CFString, value as CFTypeRef) == .success
}

private func focusedElement(_ appElement: AXUIElement) -> AXUIElement? {
    guard let value = copyAttr(appElement, kAXFocusedUIElementAttribute) else { return nil }
    // kAXFocusedUIElementAttribute always yields an AXUIElement when present.
    return (value as! AXUIElement)
}

// MARK: - App resolution

private struct AppHandle {
    let running: NSRunningApplication
    var pid: Int32 { running.processIdentifier }
    var isFrontmost: Bool {
        NSWorkspace.shared.frontmostApplication?.processIdentifier == running.processIdentifier
    }
    var frontmostName: String {
        NSWorkspace.shared.frontmostApplication?.localizedName ?? "unknown"
    }
}

private func resolveQoder() throws -> AppHandle {
    let candidates = NSRunningApplication.runningApplications(withBundleIdentifier: QODER_BUNDLE_ID)
    if let app = candidates.first(where: { !$0.isTerminated }) {
        return AppHandle(running: app)
    }
    if let app = NSWorkspace.shared.runningApplications.first(where: {
        !$0.isTerminated && ($0.bundleIdentifier ?? "").localizedCaseInsensitiveContains("qodercn")
    }) {
        return AppHandle(running: app)
    }
    throw qe("QODER_NOT_RUNNING", "Qoder CN (\(QODER_BUNDLE_ID)) is not running")
}

private func appElement(_ app: AppHandle) -> AXUIElement {
    let element = AXUIElementCreateApplication(app.pid)
    // Chromium/Electron only expose their DOM tree to AX clients that announce
    // themselves; both attributes are best-effort and harmless when unsupported.
    _ = setAXValue(element, "AXManualAccessibility", kCFBooleanTrue)
    _ = setAXValue(element, "AXEnhancedUserInterface", kCFBooleanTrue)
    AXUIElementSetMessagingTimeout(element, 2.0)
    return element
}

// MARK: - Tree walking

private struct Node {
    let element: AXUIElement
    let role: String
    let subrole: String
    let title: String
    let desc: String
    let placeholder: String
    let value: String
    let frame: CGRect?
    let path: String
    let enabled: Bool
}

private func isEnabled(_ element: AXUIElement) -> Bool {
    attrBool(element, "AXEnabled") ?? true
}

private func describe(_ element: AXUIElement, path: String) -> Node {
    Node(
        element: element,
        role: attrString(element, "AXRole"),
        subrole: attrString(element, "AXSubrole"),
        title: attrString(element, "AXTitle"),
        desc: attrString(element, "AXDescription"),
        placeholder: attrString(element, "AXPlaceholderValue"),
        value: attrString(element, "AXValue"),
        frame: elementFrame(element),
        path: path,
        enabled: isEnabled(element)
    )
}

private func walk(_ element: AXUIElement, depth: Int, path: String, into nodes: inout [Node]) {
    if depth > MAX_DEPTH || nodes.count >= MAX_NODES { return }
    nodes.append(describe(element, path: path))
    guard let children = copyAttr(element, kAXChildrenAttribute) as? [AXUIElement] else { return }
    for (index, child) in children.enumerated() {
        if nodes.count >= MAX_NODES { return }
        walk(child, depth: depth + 1, path: "\(path)/\(index)", into: &nodes)
    }
}

private struct WindowInfo {
    let element: AXUIElement
    let index: Int
    let title: String
    let frame: CGRect?
    let nodes: [Node]
}

private func collectWindows(_ app: AppHandle) -> [WindowInfo] {
    let axApp = appElement(app)
    guard let windows = copyAttr(axApp, kAXWindowsAttribute) as? [AXUIElement] else { return [] }
    return windows.enumerated().map { index, window in
        var nodes: [Node] = []
        walk(window, depth: 0, path: "W\(index)", into: &nodes)
        return WindowInfo(
            element: window,
            index: index,
            title: attrString(window, "AXTitle"),
            frame: elementFrame(window),
            nodes: nodes
        )
    }
}

// MARK: - Chat input detection

private struct InputCandidate {
    let node: Node
    let score: Int
    let valueSettable: Bool
    let selectedTextSettable: Bool
    let reason: [String]
}

private let inputHintWords = [
    "输入", "提问", "消息", "对话", "继续", "说点", "发送", "任务",
    "ask", "message", "prompt", "chat", "reply", "input",
]
private let searchHintWords = ["搜索", "search", "筛选", "filter"]

private func containsAny(_ haystack: String, _ needles: [String]) -> Bool {
    let lowered = haystack.lowercased()
    return needles.contains { lowered.contains($0.lowercased()) }
}

private func isTextish(_ node: Node) -> Bool {
    if ["AXTextArea", "AXTextField", "AXComboBox"].contains(node.role) { return true }
    // contenteditable regions surface as editable groups in some Chromium builds
    if node.role == "AXGroup" || node.role == "AXWebArea" { return false }
    return false
}

private func scoreCandidate(_ node: Node, windowFrame: CGRect?) -> InputCandidate? {
    guard node.enabled else { return nil }
    guard isTextish(node) else { return nil }
    guard let frame = node.frame, frame.width >= 120, frame.height >= 18 else { return nil }
    if node.subrole == "AXSearchField" { return nil }
    let hints = node.placeholder + " " + node.desc + " " + node.title
    if containsAny(hints, searchHintWords) { return nil }

    var score = 0
    var reason: [String] = []
    if node.role == "AXTextArea" { score += 40; reason.append("role=AXTextArea") }
    if node.role == "AXTextField" { score += 15; reason.append("role=AXTextField") }
    if node.role == "AXComboBox" { score += 5; reason.append("role=AXComboBox") }
    if containsAny(hints, inputHintWords) { score += 25; reason.append("hint-word") }
    if let windowFrame, windowFrame.height > 0 {
        let relative = (frame.origin.y + frame.height / 2 - windowFrame.origin.y) / windowFrame.height
        if relative > 0.55 { score += 30; reason.append("bottom-half") }
        else if relative > 0.4 { score += 12; reason.append("lower-part") }
    }
    if frame.width >= 420 { score += 20; reason.append("wide") } else if frame.width >= 240 { score += 8 }
    if frame.height >= 36 { score += 10; reason.append("tall") }
    let valueSettable = isSettable(node.element, kAXValueAttribute)
    let selectedTextSettable = isSettable(node.element, kAXSelectedTextAttribute)
    if selectedTextSettable { score += 8; reason.append("selectedText settable") }
    if isSettable(node.element, "AXFocused") { score += 5 }
    // Editable flag is the strongest single signal for contenteditable regions.
    if attrBool(node.element, "AXEditable") == true { score += 12; reason.append("editable") }
    return InputCandidate(
        node: node,
        score: score,
        valueSettable: valueSettable,
        selectedTextSettable: selectedTextSettable,
        reason: reason
    )
}

private struct InputSearch {
    let candidates: [InputCandidate]
    let windows: [WindowInfo]
    let looksLikeOtherView: Bool
}

private func searchInput(_ app: AppHandle) -> InputSearch {
    let windows = collectWindows(app)
    var candidates: [InputCandidate] = []
    for window in windows {
        for node in window.nodes {
            if let candidate = scoreCandidate(node, windowFrame: window.frame) {
                candidates.append(candidate)
            }
        }
    }
    candidates.sort { lhs, rhs in
        if lhs.score != rhs.score { return lhs.score > rhs.score }
        return (lhs.node.frame?.width ?? 0) > (rhs.node.frame?.width ?? 0)
    }
    // Qoder's settings route removes the composer and offers a "返回应用" back
    // button; use that to explain why no input was found instead of guessing.
    let looksLikeOtherView = windows.contains { window in
        window.nodes.contains { node in
            node.role == "AXButton" && ["返回应用", "返回", "Back"].contains(node.title)
        }
    }
    return InputSearch(candidates: candidates, windows: windows, looksLikeOtherView: looksLikeOtherView)
}

// MARK: - Payload builders

private func appJSON(_ app: AppHandle) -> [String: Any] {
    [
        "running": true,
        "pid": Int(app.pid),
        "bundleId": app.running.bundleIdentifier ?? QODER_BUNDLE_ID,
        "name": app.running.localizedName ?? "Qoder CN",
        "frontmost": app.isFrontmost,
        "frontmostApp": app.frontmostName,
        "active": app.running.isActive,
    ]
}

private func inputJSON(_ candidate: InputCandidate?) -> [String: Any] {
    guard let candidate else { return ["found": false] }
    var json: [String: Any] = [
        "found": true,
        "role": candidate.node.role,
        "subrole": candidate.node.subrole,
        "placeholder": candidate.node.placeholder,
        "value": candidate.node.value,
        "valueLength": candidate.node.value.count,
        "path": candidate.node.path,
        "score": candidate.score,
        "reasons": candidate.reason,
        "valueSettable": candidate.valueSettable,
        "selectedTextSettable": candidate.selectedTextSettable,
        "enabled": candidate.node.enabled,
    ]
    if let frame = candidate.node.frame { json["frame"] = frameJSON(frame) }
    return json
}

private func candidatesJSON(_ candidates: [InputCandidate]) -> [[String: Any]] {
    candidates.prefix(12).map { candidate in
        var json: [String: Any] = [
            "role": candidate.node.role,
            "subrole": candidate.node.subrole,
            "placeholder": candidate.node.placeholder.prefix(80).description,
            "directory": candidate.node.desc.prefix(60).description,
            "title": candidate.node.title.prefix(60).description,
            "valueLength": candidate.node.value.count,
            "valueSettable": candidate.valueSettable,
            "selectedTextSettable": candidate.selectedTextSettable,
            "path": candidate.node.path,
            "score": candidate.score,
            "reasons": candidate.reason,
        ]
        if let frame = candidate.node.frame { json["frame"] = frameJSON(frame) }
        return json
    }
}

// MARK: - Frontmost policy

private func requireNotFrontmost(_ app: AppHandle, allowFrontmost: Bool) throws {
    guard app.isFrontmost && !allowFrontmost else { return }
    throw qe(
        "QODER_FRONTMOST",
        "Qoder CN is the user's frontmost app right now (\(app.frontmostName)). Workspace policy forbids typing into the app the user is actively using. Wait until the user switches away, or only after the user explicitly says to go ahead, retry with allowFrontmost=true."
    )
}

private func requireInput(_ app: AppHandle) throws -> (InputSearch, InputCandidate) {
    let search = searchInput(app)
    guard let best = search.candidates.first else {
        if search.windows.isEmpty {
            throw qe("QODER_NO_WINDOW", "Qoder CN is running but exposes no main window")
        }
        if search.looksLikeOtherView {
            throw qe("QODER_INPUT_NOT_FOUND", "Qoder CN is showing a settings/other route (has a back-to-app button), not the chat composer. Ask the user to return to the conversation view.")
        }
        throw qe("QODER_INPUT_NOT_FOUND", "no chat composer matched the Accessibility tree (checked \(search.windows.count) window(s))")
    }
    return (search, best)
}

// MARK: - Text writing strategies

private func readInputValue(_ element: AXUIElement) -> String {
    attrString(element, kAXValueAttribute)
}

private func waitForUI(_ milliseconds: UInt32 = 60) {
    usleep(milliseconds * 1000)
}

private func focusElement(_ element: AXUIElement) -> Bool {
    if attrBool(element, "AXFocused") == true { return true }
    guard isSettable(element, "AXFocused") else { return false }
    _ = setAXValue(element, "AXFocused", kCFBooleanTrue)
    waitForUI(40)
    return attrBool(element, "AXFocused") ?? false
}

private func selectAllInElement(_ element: AXUIElement) -> Bool {
    let length = readInputValue(element).utf16.count
    guard length > 0 else { return true }
    var range = CFRange(location: 0, length: length)
    guard let value = AXValueCreate(.cfRange, &range) else { return false }
    guard isSettable(element, kAXSelectedTextRangeAttribute) else { return false }
    return setAXValue(element, kAXSelectedTextRangeAttribute, value)
}

private func moveCaretToEnd(_ element: AXUIElement) -> Bool {
    let length = readInputValue(element).utf16.count
    var range = CFRange(location: length, length: 0)
    guard let value = AXValueCreate(.cfRange, &range) else { return false }
    guard isSettable(element, kAXSelectedTextRangeAttribute) else { return false }
    return setAXValue(element, kAXSelectedTextRangeAttribute, value)
}

private func typeWithKeyboard(_ text: String, app: AppHandle) {
    for character in text {
        let units = Array(String(character).utf16)
        guard let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
              let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false) else { return }
        down.flags = []
        up.flags = []
        units.withUnsafeBufferPointer { buffer in
            down.keyboardSetUnicodeString(stringLength: units.count, unicodeString: buffer.baseAddress!)
            up.keyboardSetUnicodeString(stringLength: units.count, unicodeString: buffer.baseAddress!)
        }
        down.postToPid(app.pid)
        usleep(4_000)
        up.postToPid(app.pid)
        usleep(18_000)
    }
    usleep(120_000)
}

private func pressKey(_ keyCode: CGKeyCode, flags: CGEventFlags, app: AppHandle) {
    guard let down = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: true),
          let up = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: false) else { return }
    down.flags = flags
    up.flags = flags
    down.postToPid(app.pid)
    usleep(12_000)
    up.postToPid(app.pid)
    usleep(60_000)
}

private struct WriteOutcome {
    let channel: String
    let value: String
    let verified: Bool
    let axReadbackOnly: Bool
    let note: String?
}

/// 写值策略说明（来自外部实测证据，必须遵守）：
///
/// Chromium/Electron 的 React 受控输入框存在「AX 写值假成功」问题：
/// `AXUIElementSetAttributeValue(AXValue)` 返回成功、AX 回读也是新值，
/// 但 DOM/React 状态没变，界面仍为空（参考 trycua/cua issue #2081）。
/// 因此真正的写入必须走**真实键盘事件**（CGEventPostToPid + Unicode 字符串），
/// 这也是 DSH 自己 Computer Use helper 在后台向 Electron 键入时用的通道。
///
/// AX 只负责两件可靠的事：定位元素 + 设置焦点/选区。AXSelectedText 插入作为
/// 可选快路径，但它的回读同样可能是假象，所以结果一律标注 `axReadbackOnly`。

private func selectAllForReplace(_ element: AXUIElement, app: AppHandle) -> String {
    if selectAllInElement(element) {
        waitForUI(30)
        return "ax-selected-range"
    }
    // 定向 Cmd+A：只发给 Qoder 进程，不碰系统前台 App。
    pressKey(keyCodeA, flags: .maskCommand, app: app)
    waitForUI(40)
    return "keyboard-cmd-a"
}

private func keyboardReplace(_ app: AppHandle, element: AXUIElement, desired: String) -> WriteOutcome {
    let baseline = readInputValue(element)
    let focusState = focusElement(element) ? "ax-focused" : (baseline == desired ? "already" : "focus-unconfirmed")
    var channel = "keyboard"
    if baseline != desired {
        channel += "+" + selectAllForReplace(element, app: app)
        waitForUI(40)
        typeWithKeyboard(desired, app: app)
    }
    let readBack = readInputValue(element)
    return WriteOutcome(
        channel: channel,
        value: readBack,
        verified: readBack == desired,
        axReadbackOnly: false,
        note: "focus=\(focusState)"
    )
}

/// AXSelectedText 快路径：单次 AX 编辑命令，不产生键盘事件。
/// 结果可能被 Chromium 接受但 React 未同步，故标记 axReadbackOnly。
private func axTextReplace(_ app: AppHandle, element: AXUIElement, desired: String) -> WriteOutcome {
    let baseline = readInputValue(element)
    let focusState = focusElement(element) ? "ax-focused" : "focus-unconfirmed"
    guard baseline != desired else {
        return WriteOutcome(channel: "already-equal", value: baseline, verified: true, axReadbackOnly: false, note: "focus=\(focusState)")
    }
    let channel = "accessibility-selected-text+" + selectAllForReplace(element, app: app)
    guard isSettable(element, kAXSelectedTextAttribute),
          setAXValue(element, kAXSelectedTextAttribute, desired) else {
        return WriteOutcome(channel: "accessibility-selected-text-unavailable", value: readInputValue(element), verified: false, axReadbackOnly: true, note: "AXSelectedText is not settable; focus=\(focusState)")
    }
    waitForUI(90)
    let readBack = readInputValue(element)
    return WriteOutcome(
        channel: channel,
        value: readBack,
        verified: readBack == desired,
        axReadbackOnly: true,
        note: "focus=\(focusState); AX read-back can be a false positive on React inputs, verify visually"
    )
}

private func performType(
    app: AppHandle,
    candidate: InputCandidate,
    desired: String,
    strategy: String
) -> WriteOutcome {
    let element = candidate.node.element
    switch strategy {
    case "ax-text":
        return axTextReplace(app, element: element, desired: desired)
    case "auto":
        let axOutcome = axTextReplace(app, element: element, desired: desired)
        // AX 回读不足以证明 React 已同步；只有键盘通道的回读才算强证据。
        if axOutcome.verified, !desired.isEmpty {
            return axOutcome
        }
        return keyboardReplace(app, element: element, desired: desired)
    default:
        return keyboardReplace(app, element: element, desired: desired)
    }
}

// MARK: - Submit

private let sendHintWords = ["发送", "提交", "send", "submit"]
private let stopHintWords = ["停止", "stop", "中止", "取消"]

private func performSubmit(app: AppHandle, search: InputSearch) -> [String: Any] {
    var stopVisible = false
    for window in search.windows {
        for node in window.nodes {
            guard node.role == "AXButton", node.enabled else { continue }
            let label = node.title + " " + node.desc
            if containsAny(label, stopHintWords) {
                stopVisible = true
                continue
            }
            if containsAny(label, sendHintWords), actions(node.element).contains("AXPress") {
                if AXUIElementPerformAction(node.element, kAXPressAction as CFString) == .success {
                    waitForUI(120)
                    return [
                        "channel": "accessibility-press",
                        "button": ["role": node.role, "title": node.title, "description": node.desc, "path": node.path],
                        "frontmost": app.isFrontmost,
                    ]
                }
            }
        }
    }
    pressKey(keyCodeReturn, flags: [], app: app)
    var value: [String: Any] = [
        "channel": "keyboard-return",
        "button": NSNull(),
        "frontmost": app.isFrontmost,
        "stopButtonVisible": stopVisible,
    ]
    if stopVisible {
        value["warning"] = "a stop button was visible, so the agent may still be running and Return may only add a newline"
    }
    return value
}

// MARK: - Command handling

private func string(_ request: [String: Any], _ key: String) throws -> String {
    guard let value = request[key] as? String else {
        throw qe("QODER_BAD_REQUEST", "missing or invalid string field \(key)")
    }
    return value
}

private func boolish(_ request: [String: Any], _ key: String, default fallback: Bool) -> Bool {
    (request[key] as? NSNumber)?.boolValue ?? fallback
}

private func handle(_ request: [String: Any]) throws -> Any {
    guard (request["protocolVersion"] as? NSNumber)?.intValue == 1 else {
        throw qe("QODER_BAD_REQUEST", "unsupported protocolVersion (expected 1)")
    }
    let command = try string(request, "command")
    let allowFrontmost = boolish(request, "allowFrontmost", default: false)

    switch command {
    case "health":
        return [
            "helperVersion": HELPER_VERSION,
            "accessibility": AXIsProcessTrusted() ? "granted" : "denied",
            "screenRecording": CGPreflightScreenCaptureAccess() ? "granted" : "denied",
            "darwin": true,
        ]

    case "status":
        guard AXIsProcessTrusted() else {
            throw qe("QODER_ACCESSIBILITY_DENIED", "this helper has no macOS Accessibility grant; launch it from the DSH host process")
        }
        do {
            let app = try resolveQoder()
            let search = searchInput(app)
            var value: [String: Any] = [
                "app": appJSON(app),
                "candidateCount": search.candidates.count,
                "looksLikeOtherView": search.looksLikeOtherView,
                "input": inputJSON(search.candidates.first),
            ]
            if let window = search.windows.first {
                var windowJSON: [String: Any] = ["title": window.title, "index": window.index]
                if let frame = window.frame { windowJSON["frame"] = frameJSON(frame) }
                value["window"] = windowJSON
            }
            if search.candidates.isEmpty && search.looksLikeOtherView {
                value["hint"] = "Qoder CN is not on the conversation view (settings/other route), so there is no composer to type into."
            }
            return value
        } catch let error as QError where error.code == "QODER_NOT_RUNNING" {
            return ["app": ["running": false, "bundleId": QODER_BUNDLE_ID], "input": ["found": false], "candidateCount": 0]
        }

    case "candidates":
        guard AXIsProcessTrusted() else {
            throw qe("QODER_ACCESSIBILITY_DENIED", "this helper has no macOS Accessibility grant")
        }
        let app = try resolveQoder()
        let search = searchInput(app)
        return [
            "app": appJSON(app),
            "candidates": candidatesJSON(search.candidates),
            "looksLikeOtherView": search.looksLikeOtherView,
            "windowCount": search.windows.count,
        ]

    case "dump":
        guard AXIsProcessTrusted() else {
            throw qe("QODER_ACCESSIBILITY_DENIED", "this helper has no macOS Accessibility grant")
        }
        let app = try resolveQoder()
        let windows = collectWindows(app)
        var result: [[String: Any]] = []
        for window in windows {
            let nodes = window.nodes.prefix(400).map { node -> [String: Any] in
                var json: [String: Any] = [
                    "path": node.path,
                    "role": node.role,
                    "subrole": node.subrole,
                    "title": node.title.prefix(60).description,
                    "desc": node.desc.prefix(60).description,
                    "placeholder": node.placeholder.prefix(80).description,
                    "valueLength": node.value.count,
                    "enabled": node.enabled,
                ]
                if let frame = node.frame { json["frame"] = frameJSON(frame) }
                return json
            }
            result.append(["title": window.title, "nodes": Array(nodes)])
        }
        return ["windows": result]

    case "read":
        guard AXIsProcessTrusted() else {
            throw qe("QODER_ACCESSIBILITY_DENIED", "this helper has no macOS Accessibility grant")
        }
        let app = try resolveQoder()
        let (_, candidate) = try requireInput(app)
        return ["input": inputJSON(candidate), "app": appJSON(app)]

    case "focus":
        guard AXIsProcessTrusted() else {
            throw qe("QODER_ACCESSIBILITY_DENIED", "this helper has no macOS Accessibility grant")
        }
        let app = try resolveQoder()
        try requireNotFrontmost(app, allowFrontmost: allowFrontmost)
        let (_, candidate) = try requireInput(app)
        let focused = focusElement(candidate.node.element)
        return [
            "focused": focused,
            "input": inputJSON(candidate),
            "app": appJSON(app),
        ]

    case "type", "clear":
        guard AXIsProcessTrusted() else {
            throw qe("QODER_ACCESSIBILITY_DENIED", "this helper has no macOS Accessibility grant")
        }
        let app = try resolveQoder()
        try requireNotFrontmost(app, allowFrontmost: allowFrontmost)
        let (search, candidate) = try requireInput(app)
        let text = command == "clear" ? "" : try string(request, "text")
        let mode = command == "clear" ? "replace" : (request["mode"] as? String ?? "append")
        guard ["append", "replace"].contains(mode) else {
            throw qe("QODER_BAD_REQUEST", "mode must be append or replace")
        }
        let strategy = request["strategy"] as? String ?? "keyboard"
        guard ["keyboard", "ax-text", "auto"].contains(strategy) else {
            throw qe("QODER_BAD_REQUEST", "strategy must be keyboard, ax-text or auto")
        }
        let before = readInputValue(candidate.node.element)
        let desired = mode == "replace" ? text : before + text
        let started = Date()
        let outcome = performType(app: app, candidate: candidate, desired: desired, strategy: strategy)
        let refreshedSearch = searchInput(app)
        let refreshed = refreshedSearch.candidates.first ?? candidate
        var value: [String: Any] = [
            "channel": outcome.channel,
            "strategy": strategy,
            "mode": mode,
            "verified": outcome.verified,
            "axReadbackOnly": outcome.axReadbackOnly,
            "note": outcome.note ?? "",
            "requestedTextLength": text.count,
            "desiredValueLength": desired.count,
            "previousValueLength": before.count,
            "input": inputJSON(refreshed),
            "frontmost": app.isFrontmost,
            "frontmostApp": app.frontmostName,
            "elapsedMs": Int(Date().timeIntervalSince(started) * 1000),
            "candidateCount": search.candidates.count,
            "valueLength": readInputValue(candidate.node.element).count,
        ]
        if !outcome.verified {
            value["warning"] = "read-back did not match the expected composer value; the UI may not have applied the text"
        }
        return value

    case "submit":
        guard AXIsProcessTrusted() else {
            throw qe("QODER_ACCESSIBILITY_DENIED", "this helper has no macOS Accessibility grant")
        }
        guard boolish(request, "confirmed", default: false) else {
            throw qe("QODER_SUBMIT_NOT_CONFIRMED", "submitting a prompt is a sensitive action; the caller must pass confirmed=true after the user explicitly asked for it")
        }
        let app = try resolveQoder()
        try requireNotFrontmost(app, allowFrontmost: allowFrontmost)
        let (search, candidate) = try requireInput(app)
        let value = readInputValue(candidate.node.element)
        if value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            throw qe("QODER_ACTION_BLOCKED", "the composer is empty, refusing to submit nothing")
        }
        var result = performSubmit(app: app, search: search)
        result["sentTextLength"] = value.count
        return result

    default:
        throw qe("QODER_BAD_REQUEST", "unknown command \(command)")
    }
}

// MARK: - Entry point

private func main() {
    let standardInput = FileHandle.standardInput
    let data = standardInput.readDataToEndOfFile()
    guard !data.isEmpty else {
        fail(qe("QODER_BAD_REQUEST", "stdin must contain one JSON request line"))
    }
    guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        fail(qe("QODER_BAD_REQUEST", "stdin is not a JSON object"))
    }
    do {
        let value = try handle(object)
        ok(value)
    } catch let error as QError {
        fail(error)
    } catch {
        fail(qe("QODER_ACTION_BLOCKED", String(describing: error)))
    }
}

main()
