import AppKit
import ApplicationServices

func axAttr(_ el: AXUIElement, _ name: String) -> AnyObject? {
    var value: AnyObject?
    let err = AXUIElementCopyAttributeValue(el, name as CFString, &value)
    if err != .success { return nil }
    return value
}

func axStr(_ el: AXUIElement, _ name: String) -> String {
    if let v = axAttr(el, name) as? String { return v }
    return ""
}

func axPoint(_ el: AXUIElement) -> CGPoint? {
    if let v = axAttr(el, "AXPosition") {
        var p = CGPoint.zero
        if AXValueGetValue(v as! AXValue, .cgPoint, &p) { return p }
    }
    return nil
}

func axSize(_ el: AXUIElement) -> CGSize? {
    if let v = axAttr(el, "AXSize") {
        var s = CGSize.zero
        if AXValueGetValue(v as! AXValue, .cgSize, &s) { return s }
    }
    return nil
}

let trusted = AXIsProcessTrusted()
print("AXIsProcessTrusted=\(trusted)")

let bundleId = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "com.qodercn.app"
guard let app = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId).first else {
    print("NO_APP \(bundleId)"); exit(0)
}
print("pid=\(app.processIdentifier) name=\(app.localizedName ?? "?") active=\(app.isActive)")
let axApp = AXUIElementCreateApplication(app.processIdentifier)
// Chromium/Electron gate: request manual accessibility so DOM is exposed.
let setErr = AXUIElementSetAttributeValue(axApp, "AXManualAccessibility" as CFString, kCFBooleanTrue)
print("setManualAccessibility=\(setErr.rawValue)")
usleep(300_000)

var found: [[String: String]] = []
var count = 0
let maxNodes = 20000
let interestingRoles: Set<String> = ["AXTextArea", "AXTextField", "AXComboBox", "AXSearchField", "AXStaticText", "AXButton", "AXWebArea", "AXScrollArea", "AXGroup"]

func walk(_ el: AXUIElement, depth: Int, path: String) {
    if count > maxNodes || depth > 40 { return }
    count += 1
    let role = axStr(el, "AXRole")
    let subrole = axStr(el, "AXSubrole")
    let desc = axStr(el, "AXDescription")
    let title = axStr(el, "AXTitle")
    let placeholder = axStr(el, "AXPlaceholderValue")
    let value = axStr(el, "AXValue")
    let settable = {
        var s = DarwinBoolean(false)
        return AXUIElementIsAttributeSettable(el, kAXValueAttribute as CFString, &s) == .success && s.boolValue
    }()
    let editable = (axAttr(el, "AXEditable") as? NSNumber)?.boolValue ?? false
    let isInteresting = interestingRoles.contains(role) || editable
    if isInteresting {
        var rec: [String: String] = ["path": path, "role": role]
        if !subrole.isEmpty { rec["subrole"] = subrole }
        if !title.isEmpty { rec["title"] = title.prefix(60).description }
        if !desc.isEmpty { rec["desc"] = desc.prefix(60).description }
        if !placeholder.isEmpty { rec["placeholder"] = placeholder.prefix(80).description }
        if !value.isEmpty { rec["value"] = value.prefix(120).description }
        rec["valueSettable"] = settable ? "1" : "0"
        rec["editable"] = editable ? "1" : "0"
        if let p = axPoint(el), let s = axSize(el) { rec["frame"] = "\(Int(p.x)),\(Int(p.y)),\(Int(s.width)),\(Int(s.height))" }
        if let actions = axAttr(el, "AXActions") as? [String] { rec["actions"] = actions.joined(separator: ",") }
        found.append(rec)
    }
    if let children = axAttr(el, kAXChildrenAttribute) as? [AXUIElement] {
        for (i, child) in children.enumerated() {
            walk(child, depth: depth + 1, path: path + "/\(i)")
        }
    }
}

if let windows = axAttr(axApp, kAXWindowsAttribute) as? [AXUIElement], let win = windows.first {
    walk(win, depth: 0, path: "W")
}
print("visited=\(count) interesting=\(found.count)")
for rec in found {
    if let d = try? JSONSerialization.data(withJSONObject: rec, options: [.sortedKeys]),
       let s = String(data: d, encoding: .utf8) {
        print(s)
    }
}
