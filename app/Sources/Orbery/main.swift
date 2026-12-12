import Cocoa
import WebKit

/// Orbery のネイティブ側。
/// - ~/.orbery/app.pid に自分の PID を書く（フックはこれを見て「アプリ起動中」と判断する）
/// - ~/.orbery/spool/ に置かれたフック入力(JSON)を読み、要点だけを WebView に渡して削除する
/// - 「要対応」の件数を Dock アイコンのバッジに出す
/// - 新しいバージョンが出ていればアップデートする（Updater.swift）
final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKScriptMessageHandler {
    private var window: NSWindow!
    private var webView: WKWebView!
    private var pageReady = false
    private var pending: [[String: Any]] = []
    private var timer: Timer?
    private var registryTimer: Timer?
    private let registry = SessionRegistry()
    private let transcript = TranscriptWatcher()
    private let updater = Updater()
    private var transcriptTimer: Timer?
    /// 表示モードのメニュー項目（ページ側で切り替わったらチェックを合わせる）
    private var viewModeItems: [String: NSMenuItem] = [:]
    /// ページの読み込み中に選ばれた表示モード（読み込み後に反映する）
    private var pendingViewMode: String?
    /// 会話パネルで開いているセッション（メインスレッドで管理）
    private var openId: String?
    /// ファイルの読み取り（会話ログは数十 MB になることがある）はメインスレッドを止めないようにこちらで行う。
    /// registry と transcript はこのキューからだけ触る。
    private let io = DispatchQueue(label: "local.orbery.io")
    private var registryBusy = false
    /// ページの読み込み前に届いたイベントの上限（一覧は最新の 1 件だけ残す）
    private let pendingLimit = 2_000

    private let baseDir: URL = {
        if let dir = ProcessInfo.processInfo.environment["ORBERY_DIR"], !dir.isEmpty {
            return URL(fileURLWithPath: dir, isDirectory: true)
        }
        return FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".orbery", isDirectory: true)
    }()
    private var spoolDir: URL { baseDir.appendingPathComponent("spool", isDirectory: true) }
    private var pidFile: URL { baseDir.appendingPathComponent("app.pid") }

    // MARK: - 起動・終了

    func applicationDidFinishLaunching(_ notification: Notification) {
        let fm = FileManager.default
        try? fm.createDirectory(at: spoolDir, withIntermediateDirectories: true)
        // 前回の残り（アプリ終了直前に届いたもの）は捨てる
        for url in (try? fm.contentsOfDirectory(at: spoolDir, includingPropertiesForKeys: nil)) ?? [] {
            try? fm.removeItem(at: url)
        }
        try? String(ProcessInfo.processInfo.processIdentifier).write(to: pidFile, atomically: true, encoding: .utf8)

        setupMenu()
        setupWindow()
        updater.window = { [weak self] in self?.window }
        updater.start()

        // 起動時点で動いているセッションを読み込み、その後も 2 秒ごとに確認する
        pollRegistry()
        registryTimer = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in
            self?.pollRegistry()
        }
        timer = Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { [weak self] _ in
            self?.pollSpool()
        }
        NSApp.activate(ignoringOtherApps: true)
    }

    func applicationWillTerminate(_ notification: Notification) {
        // 自分の PID が書かれているときだけ消す（別インスタンスのものは残す）
        if let text = try? String(contentsOf: pidFile, encoding: .utf8),
           text.trimmingCharacters(in: .whitespacesAndNewlines) == String(ProcessInfo.processInfo.processIdentifier) {
            try? FileManager.default.removeItem(at: pidFile)
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    // MARK: - ウィンドウ

    private func setupWindow() {
        let config = WKWebViewConfiguration()
        config.userContentController.add(self, name: "orbery")
        webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        webView.setValue(false, forKey: "drawsBackground")
        if #available(macOS 13.3, *) { webView.isInspectable = true }

        window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1200, height: 760),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.title = "Orbery"
        window.titlebarAppearsTransparent = true
        window.backgroundColor = NSColor(red: 0.043, green: 0.055, blue: 0.078, alpha: 1)
        window.minSize = NSSize(width: 720, height: 480)
        window.contentView = webView
        window.center()
        window.setFrameAutosaveName("OrberyMain")
        window.makeKeyAndOrderFront(nil)

        let webDir = resolveWebDir()
        webView.loadFileURL(webDir.appendingPathComponent("index.html"), allowingReadAccessTo: webDir)
    }

    /// .app 内の Resources/web を使う。開発時は ORBERY_WEB で web/dist を指定できる。
    private func resolveWebDir() -> URL {
        if let dir = ProcessInfo.processInfo.environment["ORBERY_WEB"], !dir.isEmpty {
            return URL(fileURLWithPath: dir, isDirectory: true)
        }
        if let res = Bundle.main.resourceURL?.appendingPathComponent("web", isDirectory: true),
           FileManager.default.fileExists(atPath: res.appendingPathComponent("index.html").path) {
            return res
        }
        return URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
            .appendingPathComponent("../web/dist", isDirectory: true).standardized
    }

    private func setupMenu() {
        let main = NSMenu()

        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "Orbery について", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        let update = NSMenuItem(title: "アップデートを確認…", action: #selector(Updater.checkForUpdates(_:)), keyEquivalent: "")
        update.target = updater
        appMenu.addItem(update)
        appMenu.addItem(.separator())
        let onTop = NSMenuItem(title: "常に手前に表示", action: #selector(toggleOnTop(_:)), keyEquivalent: "t")
        onTop.target = self
        appMenu.addItem(onTop)
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Orbery を隠す", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: "Orbery を終了", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        main.addItem(appItem)

        let viewItem = NSMenuItem()
        let viewMenu = NSMenu(title: "表示")
        let reload = NSMenuItem(title: "再読み込み", action: #selector(reloadPage(_:)), keyEquivalent: "r")
        reload.target = self
        viewMenu.addItem(reload)
        viewMenu.addItem(.separator())
        for (mode, title, key) in [("space", "宇宙", "1"), ("piazza", "広場", "2")] {
            let item = NSMenuItem(title: title, action: #selector(selectViewMode(_:)), keyEquivalent: key)
            item.target = self
            item.representedObject = mode
            viewMenu.addItem(item)
            viewModeItems[mode] = item
        }
        viewMenu.addItem(.separator())
        viewMenu.addItem(withTitle: "フルスクリーン", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
            .keyEquivalentModifierMask = [.command, .control]
        viewItem.submenu = viewMenu
        main.addItem(viewItem)

        let windowItem = NSMenuItem()
        let windowMenu = NSMenu(title: "ウインドウ")
        windowMenu.addItem(withTitle: "しまう", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windowMenu.addItem(withTitle: "閉じる", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windowItem.submenu = windowMenu
        main.addItem(windowItem)
        NSApp.windowsMenu = windowMenu

        NSApp.mainMenu = main
    }

    @objc private func toggleOnTop(_ sender: NSMenuItem) {
        let on = window.level != .floating
        window.level = on ? .floating : .normal
        sender.state = on ? .on : .off
    }

    @objc private func selectViewMode(_ sender: NSMenuItem) {
        guard let mode = sender.representedObject as? String else { return }
        guard pageReady else {
            pendingViewMode = mode
            return
        }
        applyViewMode(mode)
    }

    private func applyViewMode(_ mode: String) {
        webView.evaluateJavaScript("window.orbery && window.orbery.setViewMode('\(mode)')")
    }

    @objc private func reloadPage(_ sender: Any?) {
        pageReady = false
        closeTranscript()  // 読み込み直したページでは会話パネルは閉じている
        webView.reload()
    }

    // MARK: - 起動中セッションの一覧

    private func pollRegistry() {
        guard !registryBusy else { return }
        registryBusy = true
        io.async { [weak self] in
            guard let self else { return }
            let list = self.registry.snapshot()
            DispatchQueue.main.async {
                self.registryBusy = false
                self.deliver([["event": "Snapshot", "sessions": list, "ts": Date().timeIntervalSince1970 * 1000]])
            }
        }
    }

    // MARK: - スプールの読み取り

    private func pollSpool() {
        let fm = FileManager.default
        guard let urls = try? fm.contentsOfDirectory(
            at: spoolDir,
            includingPropertiesForKeys: [.contentModificationDateKey],
            options: [.skipsHiddenFiles]
        ), !urls.isEmpty else { return }

        // 書き込まれた順に処理する（同じ秒内の順序は更新日時のナノ秒で決まる）
        struct SpoolFile {
            let url: URL
            let date: Date
        }
        var files: [SpoolFile] = []
        for url in urls where url.pathExtension == "json" {
            let values = try? url.resourceValues(forKeys: [.contentModificationDateKey])
            files.append(SpoolFile(url: url, date: values?.contentModificationDate ?? .distantPast))
        }
        files.sort { a, b in
            if a.date != b.date { return a.date < b.date }
            return a.url.lastPathComponent < b.url.lastPathComponent
        }

        var events: [[String: Any]] = []
        for file in files {
            defer { try? fm.removeItem(at: file.url) }
            guard let data = try? Data(contentsOf: file.url),
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { continue }
            events.append(summarize(obj, at: file.date))
        }
        deliver(events)
    }

    /// フック入力から表示に必要な項目だけを取り出す（ファイル内容などの大きな値は渡さない）
    private func summarize(_ obj: [String: Any], at date: Date) -> [String: Any] {
        func text(_ value: Any?, max: Int) -> String? {
            guard let s = value as? String, !s.isEmpty else { return nil }
            return SessionRegistry.clip(s, max)
        }
        var e: [String: Any] = ["ts": date.timeIntervalSince1970 * 1000]
        e["event"] = obj["hook_event_name"] as? String
        e["session_id"] = obj["session_id"] as? String
        e["cwd"] = obj["cwd"] as? String
        e["tool_name"] = obj["tool_name"] as? String
        if let input = obj["tool_input"] as? [String: Any] {
            e["target"] = SessionRegistry.target(of: input)
        }
        e["message"] = text(obj["message"], max: 160)
        e["notification_type"] = obj["notification_type"] as? String
        e["prompt"] = text(obj["prompt"], max: 160)
        return e
    }

    private func deliver(_ events: [[String: Any]]) {
        guard !events.isEmpty else { return }
        guard pageReady else {
            // 一覧（Snapshot）は最新のものだけあればよい
            if events.contains(where: { $0["event"] as? String == "Snapshot" }) {
                pending.removeAll { $0["event"] as? String == "Snapshot" }
            }
            pending.append(contentsOf: events)
            if pending.count > pendingLimit { pending.removeFirst(pending.count - pendingLimit) }
            return
        }
        guard let data = try? JSONSerialization.data(withJSONObject: events),
              let json = String(data: data, encoding: .utf8) else { return }
        webView.evaluateJavaScript("window.orbery && window.orbery.push(\(json))")
    }

    // MARK: - WebView

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        pageReady = true
        let queued = pending
        pending.removeAll()
        deliver(queued)
        if let mode = pendingViewMode {
            pendingViewMode = nil
            applyViewMode(mode)
        }
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any] else { return }
        if let n = body["attention"] as? Int {
            NSApp.dockTile.badgeLabel = n > 0 ? String(n) : nil
        }
        // セッション ID はファイル名に使うので、英数字とハイフン・下線だけを受け付ける（../ などでほかのファイルを読ませない）
        if let id = body["open"] as? String, Self.isSafeSessionId(id) {
            openTranscript(id: id, cwd: body["cwd"] as? String)
        }
        if body["close"] != nil {
            closeTranscript()
        }
        if let mode = body["viewMode"] as? String {
            for (key, item) in viewModeItems { item.state = key == mode ? .on : .off }
        }
    }

    static func isSafeSessionId(_ id: String) -> Bool {
        !id.isEmpty && id.count <= 128 && id.unicodeScalars.allSatisfy {
            ("a"..."z").contains($0) || ("A"..."Z").contains($0) || ("0"..."9").contains($0) || $0 == "-" || $0 == "_"
        }
    }

    /// リンクは WebView の中ではなく、既定のブラウザで開く
    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url, !url.isFileURL else {
            decisionHandler(.allow)
            return
        }
        if ["http", "https"].contains(url.scheme?.lowercased() ?? "") {
            NSWorkspace.shared.open(url)
        }
        decisionHandler(.cancel)
    }

    // MARK: - 会話の表示

    private func openTranscript(id: String, cwd: String?) {
        openId = id
        transcriptTimer?.invalidate()
        transcriptTimer = nil
        io.async { [weak self] in
            guard let self else { return }
            let url = self.registry.transcriptURL(sessionId: id, cwd: cwd)
            let items = self.transcript.open(sessionId: id, url: url)
            DispatchQueue.main.async {
                guard self.openId == id else { return }  // 読んでいるあいだに別のセッションに切り替わった
                self.sendTranscript(id: id, items: items ?? [], reset: true, missing: items == nil)
                self.startTranscriptTimer()
            }
        }
    }

    private func startTranscriptTimer() {
        transcriptTimer?.invalidate()
        transcriptTimer = Timer.scheduledTimer(withTimeInterval: 0.7, repeats: true) { [weak self] _ in
            self?.pollTranscript()
        }
    }

    private func closeTranscript() {
        openId = nil
        transcriptTimer?.invalidate()
        transcriptTimer = nil
        io.async { [weak self] in self?.transcript.close() }
    }

    private func pollTranscript() {
        guard let id = openId else { return }
        io.async { [weak self] in
            guard let self, self.transcript.sessionId == id else { return }
            let update = self.transcript.poll()
            DispatchQueue.main.async {
                guard self.openId == id else { return }
                switch update {
                case .append(let items):
                    self.sendTranscript(id: id, items: items, reset: false, missing: false)
                case .reset:
                    self.openTranscript(id: id, cwd: nil)
                case nil:
                    break
                }
            }
        }
    }

    private func sendTranscript(id: String, items: [[String: Any]], reset: Bool, missing: Bool) {
        let payload: [String: Any] = ["id": id, "items": items, "reset": reset, "missing": missing]
        guard pageReady,
              let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8) else { return }
        webView.evaluateJavaScript("window.orbery && window.orbery.transcript(\(json))")
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
