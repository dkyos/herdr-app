// The editor in WebKit, the engine Herdr shows it in, with real key events and composed Korean:
//   swiftc webkit.swift -o /tmp/vault-webkit && /tmp/vault-webkit ../mods/vault/live.html
// The window is off screen and nothing else on the Mac is touched. Ends by itself.
import AppKit
import WebKit

setbuf(stdout, nil)
var sent: [String] = []
class Mod: NSObject, WKScriptMessageHandler {
  func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) { sent.append("\(m.body)") }
}
class Window: NSWindow { override var canBecomeKey: Bool { true }; override var isKeyWindow: Bool { true } }
_ = NSApplication.shared.setActivationPolicy(.accessory)
let window = Window(contentRect: NSRect(x: -4000, y: -4000, width: 800, height: 600), styleMask: [.titled], backing: .buffered, defer: false)
let page = URL(fileURLWithPath: CommandLine.arguments[1])
var view: WKWebView!
func spin(_ s: Double) { RunLoop.main.run(until: Date().addingTimeInterval(s)) }
func js(_ code: String) -> String {
  var out: String?
  view.evaluateJavaScript(code) { r, e in out = r.map { "\($0)" } ?? "error: \(String(describing: e))" }
  let end = Date().addingTimeInterval(3)
  while out == nil && Date() < end { spin(0.01) }
  return out ?? "HUNG"
}
// A page of its own for each test: one that hangs doesn't take the others along.
func open(_ text: String, at: Int) {
  let config = WKWebViewConfiguration()
  config.userContentController.add(Mod(), name: "herdr")
  view?.removeFromSuperview()
  view = WKWebView(frame: NSRect(x: 0, y: 0, width: 800, height: 600), configuration: config)
  window.contentView!.addSubview(view)
  sent = []
  view.loadFileURL(page, allowingReadAccessTo: page)
  window.orderBack(nil)
  let end = Date().addingTimeInterval(5)
  while !sent.contains(where: { $0.contains("\"ready\"") }) && Date() < end { spin(0.02) }
  let message = try! JSONSerialization.data(withJSONObject: ["t": "open", "id": "1", "title": "T", "text": text, "focus": true, "at": at])
  _ = js("herdrReceive(\(String(data: message, encoding: .utf8)!));1")
  window.makeFirstResponder(view)
  spin(0.15)
}
func text() -> String {
  if js("herdrReceive({t:'flush',n:1});1") == "HUNG" { return "HUNG" }
  spin(0.05)
  for m in sent.reversed() {
    if let o = try? JSONSerialization.jsonObject(with: Data(m.utf8)) as? [String: Any], o["t"] as? String == "change" { return o["text"] as! String }
  }
  return "unchanged"
}
func key(_ code: UInt16, _ chars: String, _ mods: NSEvent.ModifierFlags = []) {
  for type in [NSEvent.EventType.keyDown, .keyUp] {
    let e = NSEvent.keyEvent(with: type, location: .zero, modifierFlags: mods, timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
      context: nil, characters: chars, charactersIgnoringModifiers: chars, isARepeat: false, keyCode: code)!
    if type == .keyDown && mods.contains(.command) && window.performKeyEquivalent(with: e) { continue }
    window.sendEvent(e)
  }
  spin(0.06)
}
let none = NSRange(location: NSNotFound, length: 0)
func compose(_ parts: String...) {
  for p in parts { (view as! NSTextInputClient).setMarkedText(p, selectedRange: NSRange(location: p.utf16.count, length: 0), replacementRange: none); spin(0.05) }
}
func insert(_ s: String) { (view as! NSTextInputClient).insertText(s, replacementRange: none); spin(0.1) }
let up = "\u{F700}", left = "\u{F702}", arrow: NSEvent.ModifierFlags = [.function, .numericPad]

var failed = 0
func check(_ name: String, _ got: String, _ want: String) {
  if got == want { print("ok  ", name) } else { failed += 1; print("FAIL", name, "\n  got ", got.debugDescription, "\n  want", want.debugDescription) }
}

let table = "| a | b |\n|---|---|\n| 1 | 2 |\n"
open("글\n\n" + table, at: 2); key(7, "x")
check("typing right above a table", text(), "글\nx\n" + table)
open("글\n\n" + table, at: 2); compose("ㅎ", "한"); insert("한")
check("Korean right above a table", text(), "글\n한\n" + table)
open("글\n\n---\n\n![[그림.png]]\n", at: 2); key(7, "x"); key(51, "\u{7F}"); key(16, "y")
check("typing above a rule", text(), "글\ny\n---\n\n![[그림.png]]\n")
open("하나\n- 둘\n- 셋\n", at: 10); insert("\u{1E}"); insert("!")
check("an up arrow that arrives as text moves up", text().filter { $0 != "!" } == "하나\n- 둘\n- 셋\n" ? String(text().split(separator: "\n")[1].contains("!")) : text(), "true")
open("하나\n- 둘\n- 셋\n", at: 10); compose("ㅎ", "한"); insert("한\u{1E}")
check("… and one that comes with composed text", text(), "하나\n- 둘\n- 셋한\n")
open("하나\n- 둘\n- 셋\n", at: 10); compose("ㅎ", "한"); key(126, up, arrow); insert("!")
check("an arrow while composing", String(text().split(separator: "\n")[1].contains("!")), "true")
open("하나 둘", at: 5); compose("ㅎ", "한"); key(123, left, [.command, .function, .numericPad]); key(7, "x")
check("line start while composing", text(), "x하나 둘한")
open("글\n", at: 2); key(27, "-"); key(49, " "); key(7, "x")
check("a list right under text", text(), "글\n- x")
let cells = "앞\n\n| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n"
open(cells, at: 0); _ = js("document.querySelector('td').focus();1"); compose("ㅎ", "한"); key(36, "\r"); insert("한"); key(7, "x")
check("a word composed in a cell, and Enter", text().contains("<br>") ? text() : "no break", "no break")
open(cells, at: 0); _ = js("document.querySelector('td').focus();1"); compose("ㅎ", "한"); key(125, "\u{F701}", arrow); key(7, "x")
check("a down arrow while composing in a cell", String(text().contains("| 3x |") || text().contains("| 한3x |")), "true")
open(cells, at: 0); _ = js("document.querySelector('td').focus();1"); key(7, "x"); key(6, "z", .command); key(7, "y")
check("typing after undo in a cell", String(text().contains("y")), "true")
print(failed == 0 ? "all passed" : "\(failed) failed")
exit(failed == 0 ? 0 : 1)
