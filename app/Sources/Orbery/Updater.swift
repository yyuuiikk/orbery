import Cocoa
import CryptoKit

/// GitHub Releases の最新版を確認し、新しければ Orbery.zip をダウンロードして自分と入れ替え、再起動する。
/// - 起動の少しあとと 6 時間ごとに自動で確認する（メニューの「アップデートを確認…」でも確認できる）
/// - 入れ替えられないとき（書き込めないフォルダや App Translocation）は Releases のページを開く
/// - 環境変数 ORBERY_NO_UPDATE を付けて起動すると自動確認をしない
@MainActor
final class Updater: NSObject {
    nonisolated static let repo = "yyuuiikk/orbery"
    nonisolated static let assetName = "Orbery.zip"
    private let checkInterval: TimeInterval = 6 * 60 * 60
    private let skipKey = "UpdaterSkippedVersion"

    /// シートを出すウィンドウ（なければ単独のダイアログにする）
    var window: () -> NSWindow? = { nil }

    private var timer: Timer?
    /// 確認中・ダウンロード中
    private var busy = false
    /// 確認中にメニューから確認したとき、結果を必ず見せるための印
    private var userWaiting = false
    /// ダイアログを出している（同じダイアログを重ねて出さない）
    private var alertOpen = false
    /// 「あとで」を選んだバージョン（この起動中は自動では聞き直さない）
    private var postponed: String?
    private var progressPanel: NSPanel?

    struct Release {
        let version: String
        let notes: String
        let pageURL: URL
        let assetURL: URL?
        /// GitHub が付ける "sha256:..."（古いリリースにはない）
        let digest: String?
    }

    enum UpdateError: LocalizedError {
        case message(String)
        var errorDescription: String? {
            switch self { case .message(let m): return m }
        }
    }

    nonisolated static var currentVersion: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"
    }

    nonisolated static var releasesPage: URL { URL(string: "https://github.com/\(repo)/releases/latest")! }

    // MARK: - 確認

    func start() {
        // .app として起動していない（swift run など）ときは自動確認しない
        guard Bundle.main.bundleURL.pathExtension == "app",
              ProcessInfo.processInfo.environment["ORBERY_NO_UPDATE"] == nil else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 5) { [weak self] in
            self?.check(userInitiated: false)
        }
        timer = Timer.scheduledTimer(withTimeInterval: checkInterval, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.check(userInitiated: false) }
        }
    }

    @objc func checkForUpdates(_ sender: Any?) {
        check(userInitiated: true)
    }

    private func check(userInitiated: Bool) {
        guard !busy, !alertOpen else {
            // 確認中・ダイアログ表示中・ダウンロード中は、手前に出して今の状態を見せる
            if userInitiated {
                userWaiting = busy && progressPanel == nil
                NSApp.activate(ignoringOtherApps: true)
            }
            return
        }
        busy = true
        Task {
            do {
                let release = try await Self.fetchLatest()
                busy = false
                let byUser = userInitiated || userWaiting
                userWaiting = false
                handle(release, userInitiated: byUser)
            } catch {
                busy = false
                let byUser = userInitiated || userWaiting
                userWaiting = false
                if byUser {
                    showAlert("アップデートを確認できませんでした", error.localizedDescription)
                }
            }
        }
    }

    private func handle(_ release: Release, userInitiated: Bool) {
        let current = Self.currentVersion
        guard Self.isNewer(release.version, than: current) else {
            if userInitiated {
                showAlert("Orbery は最新です", "今のバージョン（\(current)）が最新です。")
            }
            return
        }
        if !userInitiated {
            if UserDefaults.standard.string(forKey: skipKey) == release.version { return }
            if postponed == release.version { return }
            // しまっている・隠しているときは単独のダイアログになり、答えるまで一覧の更新が止まるので次の確認まで待つ
            guard let window = window(), window.isVisible, window.attachedSheet == nil else { return }
        }

        let alert = NSAlert()
        alert.messageText = "Orbery \(release.version) が公開されています"
        var info = "今のバージョンは \(current) です。"
        let notes = Self.plainNotes(release.notes)
        if !notes.isEmpty {
            info += "\n\n" + (notes.count > 800 ? String(notes.prefix(800)) + "…" : notes)
        }
        alert.informativeText = info
        let canInstall = release.assetURL != nil && Self.installBlocker(Bundle.main.bundleURL) == nil
        alert.addButton(withTitle: canInstall ? "アップデートして再起動" : "ダウンロードページを開く")
        alert.addButton(withTitle: "あとで")
        if !userInitiated { alert.addButton(withTitle: "このバージョンをスキップ") }

        // 自動確認では前面に出さない（ほかのアプリで入力中の Return で「アップデートして再起動」が押されないように）
        present(alert, activate: userInitiated) { [weak self] response in
            guard let self else { return }
            switch response {
            case .alertFirstButtonReturn:
                if canInstall {
                    self.install(release)
                } else {
                    self.explainManualUpdate(release)
                }
            case .alertThirdButtonReturn:
                UserDefaults.standard.set(release.version, forKey: self.skipKey)
            default:
                self.postponed = release.version
            }
        }
    }

    /// 自動で入れ替えられない理由を伝えてから Releases のページを開く
    private func explainManualUpdate(_ release: Release) {
        if let reason = Self.installBlocker(Bundle.main.bundleURL) {
            let alert = NSAlert()
            alert.messageText = "自動ではアップデートできません"
            alert.informativeText = reason + "\n\nダウンロードページを開くので、新しい Orbery.app に置き換えてください。"
            alert.addButton(withTitle: "ダウンロードページを開く")
            present(alert) { _ in NSWorkspace.shared.open(release.pageURL) }
        } else {
            NSWorkspace.shared.open(release.pageURL)
        }
    }

    nonisolated static func fetchLatest() async throws -> Release {
        var req = URLRequest(url: URL(string: "https://api.github.com/repos/\(repo)/releases/latest")!)
        req.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
        req.setValue("Orbery-Updater", forHTTPHeaderField: "User-Agent")
        req.timeoutInterval = 20
        let (data, response) = try await URLSession.shared.data(for: req)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard status == 200 else {
            throw UpdateError.message(status == 404 ? "公開されているリリースがありません。" : "GitHub から応答がありませんでした（\(status)）。")
        }
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let tag = obj["tag_name"] as? String else {
            throw UpdateError.message("リリースの情報を読めませんでした。")
        }
        let asset = (obj["assets"] as? [[String: Any]])?.first { $0["name"] as? String == assetName }
        return Release(
            version: tag.hasPrefix("v") ? String(tag.dropFirst()) : tag,
            notes: obj["body"] as? String ?? "",
            pageURL: (obj["html_url"] as? String).flatMap(URL.init(string:)) ?? releasesPage,
            assetURL: (asset?["browser_download_url"] as? String).flatMap(URL.init(string:)),
            digest: asset?["digest"] as? String
        )
    }

    /// GitHub が作るリリースノート（Markdown）をダイアログ向けの素のテキストにする
    nonisolated static func plainNotes(_ markdown: String) -> String {
        var lines: [String] = []
        for raw in markdown.components(separatedBy: .newlines) {
            var line = raw.trimmingCharacters(in: .whitespaces)
            if line.hasPrefix("**Full Changelog**") { continue }
            while line.hasPrefix("#") { line.removeFirst() }
            line = line.trimmingCharacters(in: .whitespaces)
            if line.hasPrefix("* ") || line.hasPrefix("- ") { line = "・" + line.dropFirst(2) }
            line = line.replacingOccurrences(of: "**", with: "")
            // "… by @user in https://github.com/…/pull/1" の後ろは長いので省く
            if let r = line.range(of: " in https://github.com/") { line = String(line[..<r.lowerBound]) }
            if line.isEmpty, lines.last?.isEmpty ?? true { continue }
            lines.append(line)
        }
        return lines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// "0.10.0" > "0.9.3" のように数字ごとに比べる（"-beta" などの後ろは無視）
    nonisolated static func isNewer(_ a: String, than b: String) -> Bool {
        func parts(_ v: String) -> [Int] {
            let s = v.hasPrefix("v") ? String(v.dropFirst()) : v
            return s.split(separator: ".").map { Int($0.prefix(while: \.isNumber)) ?? 0 }
        }
        let pa = parts(a), pb = parts(b)
        for i in 0..<max(pa.count, pb.count) {
            let x = i < pa.count ? pa[i] : 0
            let y = i < pb.count ? pb[i] : 0
            if x != y { return x > y }
        }
        return false
    }

    /// 今の場所の .app を入れ替えられないときは、その理由を返す
    nonisolated static func installBlocker(_ appURL: URL) -> String? {
        guard appURL.pathExtension == "app" else {
            return "Orbery が .app として起動されていません。"
        }
        if appURL.path.contains("/AppTranslocation/") {
            return "Orbery が macOS の一時的な場所から起動されています（ダウンロードしたままの状態）。「アプリケーション」フォルダに入れて開き直すと、次からは自動でアップデートできます。"
        }
        let fm = FileManager.default
        if !fm.isWritableFile(atPath: appURL.deletingLastPathComponent().path) || !fm.isWritableFile(atPath: appURL.path) {
            return "Orbery があるフォルダ（\(appURL.deletingLastPathComponent().path)）に書き込めません。"
        }
        return nil
    }

    // MARK: - ダウンロードと入れ替え

    private func install(_ release: Release) {
        guard let assetURL = release.assetURL, !busy else { return }
        busy = true
        let appURL = Bundle.main.bundleURL
        showProgress("Orbery \(release.version) をダウンロードしています…")
        Task {
            do {
                let (tmp, response) = try await URLSession.shared.download(from: assetURL)
                guard (response as? HTTPURLResponse)?.statusCode == 200 else {
                    throw UpdateError.message("ダウンロードに失敗しました。")
                }
                let bundleId = Bundle.main.bundleIdentifier ?? ""
                let current = Self.currentVersion
                // zip の展開や検証は時間がかかるのでメインスレッドの外で行う
                try await Task.detached {
                    let fm = FileManager.default
                    // 入れ替え先と同じボリュームに作業用フォルダを作る（入れ替えをファイル名の変更だけで済ませるため）
                    let work = try fm.url(for: .itemReplacementDirectory, in: .userDomainMask, appropriateFor: appURL, create: true)
                    defer { try? fm.removeItem(at: work) }
                    let newApp = try Self.prepare(
                        zip: tmp, digest: release.digest, in: work, bundleId: bundleId, newerThan: current
                    )
                    _ = try fm.replaceItemAt(appURL, withItemAt: newApp)
                }.value
                relaunch(appURL)
            } catch {
                busy = false
                hideProgress()
                let alert = NSAlert()
                alert.messageText = "アップデートできませんでした"
                alert.informativeText = error.localizedDescription + "\n\nダウンロードページから手動で入れ替えることもできます。"
                alert.addButton(withTitle: "ダウンロードページを開く")
                alert.addButton(withTitle: "閉じる")
                present(alert) { response in
                    if response == .alertFirstButtonReturn { NSWorkspace.shared.open(release.pageURL) }
                }
            }
        }
    }

    /// zip を確かめて work の中に展開し、入れ替えに使える Orbery.app の場所を返す（work の後始末は呼び出し側）
    nonisolated static func prepare(
        zip downloaded: URL, digest: String?, in work: URL, bundleId: String, newerThan current: String
    ) throws -> URL {
        let fm = FileManager.default
        let zip = work.appendingPathComponent(assetName)
        try fm.moveItem(at: downloaded, to: zip)

        if let digest, digest.hasPrefix("sha256:") {
            let expected = digest.dropFirst("sha256:".count).lowercased()
            let actual = SHA256.hash(data: try Data(contentsOf: zip)).map { String(format: "%02x", $0) }.joined()
            guard actual == expected else {
                throw UpdateError.message("ダウンロードしたファイルが壊れています（チェックサムが一致しません）。")
            }
        }

        let unpacked = work.appendingPathComponent("unpacked", isDirectory: true)
        try run("/usr/bin/ditto", ["-x", "-k", zip.path, unpacked.path], failure: "ダウンロードしたファイルを展開できませんでした。")
        let newApp = unpacked.appendingPathComponent("Orbery.app", isDirectory: true)
        guard let bundle = Bundle(url: newApp), bundle.bundleIdentifier == bundleId else {
            throw UpdateError.message("ダウンロードしたファイルに Orbery.app が入っていません。")
        }
        // タグと中身のバージョンが食い違っていると、入れ替えても更新の案内が繰り返し出るので止める
        let version = bundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"
        guard isNewer(version, than: current) else {
            throw UpdateError.message("ダウンロードした Orbery.app のバージョン（\(version)）が今のバージョン（\(current)）より新しくありません。")
        }
        try run("/usr/bin/codesign", ["--verify", "--deep", "--strict", newApp.path], failure: "ダウンロードした Orbery.app の署名を確認できませんでした。")
        // 念のため隔離属性を外す（付いていると開くときに止められる）
        try? run("/usr/bin/xattr", ["-dr", "com.apple.quarantine", newApp.path], failure: "")
        return newApp
    }

    nonisolated private static func run(_ path: String, _ args: [String], failure: String) throws {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: path)
        p.arguments = args
        p.standardOutput = FileHandle.nullDevice
        p.standardError = FileHandle.nullDevice
        try p.run()
        p.waitUntilExit()
        guard p.terminationStatus == 0 else { throw UpdateError.message(failure) }
    }

    /// このプロセスが終わるのを待って新しい Orbery.app を開く小さなシェルを残し、終了する
    private func relaunch(_ appURL: URL) {
        let pid = ProcessInfo.processInfo.processIdentifier
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/sh")
        p.arguments = ["-c", "while /bin/kill -0 \(pid) 2>/dev/null; do /bin/sleep 0.2; done; /usr/bin/open \"$0\"", appURL.path]
        do {
            try p.run()
        } catch {
            hideProgress()
            showAlert("アップデートしました", "Orbery を開き直すと新しいバージョンになります。")
            busy = false
            return
        }
        NSApp.terminate(nil)
    }

    // MARK: - 表示

    /// activate が false のときは前面に出さず、Dock のアイコンで知らせるだけにする
    private func present(
        _ alert: NSAlert, activate: Bool = true, then completion: @escaping (NSApplication.ModalResponse) -> Void
    ) {
        alertOpen = true
        let done: (NSApplication.ModalResponse) -> Void = { [weak self] response in
            self?.alertOpen = false
            completion(response)
        }
        if activate {
            NSApp.activate(ignoringOtherApps: true)
        } else if !NSApp.isActive {
            NSApp.requestUserAttention(.informationalRequest)
        }
        if let window = window(), window.isVisible, window.attachedSheet == nil {
            alert.beginSheetModal(for: window, completionHandler: done)
        } else {
            done(alert.runModal())
        }
    }

    private func showAlert(_ title: String, _ text: String) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = text
        present(alert) { _ in }
    }

    private func showProgress(_ text: String) {
        let panel = NSPanel(
            contentRect: NSRect(x: 0, y: 0, width: 340, height: 72),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        panel.title = "Orbery のアップデート"
        let spinner = NSProgressIndicator(frame: NSRect(x: 20, y: 26, width: 20, height: 20))
        spinner.style = .spinning
        spinner.controlSize = .small
        spinner.startAnimation(nil)
        let label = NSTextField(labelWithString: text)
        label.frame = NSRect(x: 50, y: 26, width: 270, height: 20)
        panel.contentView?.addSubview(spinner)
        panel.contentView?.addSubview(label)
        panel.center()
        panel.makeKeyAndOrderFront(nil)
        progressPanel = panel
    }

    private func hideProgress() {
        progressPanel?.close()
        progressPanel = nil
    }
}
