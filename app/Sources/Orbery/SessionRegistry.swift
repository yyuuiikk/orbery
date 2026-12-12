import Foundation

/// 起動中の Claude Code セッションを ~/.claude/sessions/<pid>.json から読み取る。
/// Claude Code はプロセスごとにこのファイルを置く（セッションID・作業フォルダ・名前・busy/idle などの状態）。
/// 初めて見つけたセッションは、会話ログの末尾から「直近のプロンプト」と「実行中のツール」も補う。
final class SessionRegistry {
    private let claudeDir: URL
    private var sessionsDir: URL { claudeDir.appendingPathComponent("sessions", isDirectory: true) }
    private var projectsDir: URL { claudeDir.appendingPathComponent("projects", isDirectory: true) }
    /// 会話ログから補った内容（セッションIDごとに一度だけ読む）
    private var enriched: [String: [String: Any]] = [:]

    init() {
        if let dir = ProcessInfo.processInfo.environment["CLAUDE_CONFIG_DIR"], !dir.isEmpty {
            claudeDir = URL(fileURLWithPath: dir, isDirectory: true)
        } else {
            claudeDir = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".claude", isDirectory: true)
        }
    }

    /// 表示するセッションの一覧（JS にそのまま渡せる形）
    /// = 起動中の Claude Code プロセス ＋ Claude デスクトップの Code タブにある（アーカイブされていない）セッション
    func snapshot() -> [[String: Any]] {
        var byId: [String: [String: Any]] = [:]
        for entry in liveProcesses() {
            if let id = entry["session_id"] as? String { byId[id] = entry }
        }
        for entry in desktop.sessions() {
            guard let id = entry["session_id"] as? String else { continue }
            byId[id] = (byId[id] ?? [:]).merging(entry) { live, _ in live }
        }
        for (id, entry) in byId {
            if enriched[id] == nil {
                enriched[id] = readTranscriptTail(sessionId: id, cwd: entry["cwd"] as? String)
            }
            byId[id] = entry.merging(enriched[id] ?? [:]) { current, _ in current }
        }
        enriched = enriched.filter { byId[$0.key] != nil }
        return Array(byId.values)
    }

    private let desktop = DesktopSessions()

    /// ~/.claude/sessions/<pid>.json のうち、プロセスが生きているもの
    private func liveProcesses() -> [[String: Any]] {
        let fm = FileManager.default
        guard let urls = try? fm.contentsOfDirectory(at: sessionsDir, includingPropertiesForKeys: nil) else { return [] }
        var result: [[String: Any]] = []
        for url in urls where url.pathExtension == "json" {
            guard let data = try? Data(contentsOf: url),
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let id = obj["sessionId"] as? String,
                  let pid = (obj["pid"] as? NSNumber)?.int32Value,
                  isAlive(pid) else { continue }

            var entry: [String: Any] = ["session_id": id, "pid": Int(pid)]
            entry["cwd"] = obj["cwd"] as? String
            entry["name"] = obj["name"] as? String
            entry["status"] = obj["status"] as? String
            entry["status_ts"] = (obj["statusUpdatedAt"] as? NSNumber)?.doubleValue
                ?? (obj["updatedAt"] as? NSNumber)?.doubleValue
            entry["kind"] = obj["kind"] as? String
            result.append(entry)
        }
        return result
    }

    private func isAlive(_ pid: Int32) -> Bool {
        guard pid > 0 else { return false }
        return kill(pid, 0) == 0 || errno == EPERM
    }

    // MARK: - 会話ログ

    func transcriptURL(sessionId: String, cwd: String?) -> URL? {
        // ID はファイル名の一部になるので、パスの区切りや .. を含むものは扱わない
        guard !sessionId.isEmpty, !sessionId.contains("/"), !sessionId.contains("..") else { return nil }
        let fm = FileManager.default
        let name = "\(sessionId).jsonl"
        if let cwd {
            // Claude Code は作業フォルダのパスの英数字以外を "-" にしたフォルダ名を使う
            let encoded = String(cwd.map { $0.isLetter || $0.isNumber ? $0 : "-" })
            let url = projectsDir.appendingPathComponent(encoded).appendingPathComponent(name)
            if fm.fileExists(atPath: url.path) { return url }
        }
        guard let dirs = try? fm.contentsOfDirectory(at: projectsDir, includingPropertiesForKeys: nil) else { return nil }
        for dir in dirs {
            let url = dir.appendingPathComponent(name)
            if fm.fileExists(atPath: url.path) { return url }
        }
        return nil
    }

    private func readTranscriptTail(sessionId: String, cwd: String?) -> [String: Any] {
        guard let url = transcriptURL(sessionId: sessionId, cwd: cwd),
              let handle = try? FileHandle(forReadingFrom: url) else { return [:] }
        defer { try? handle.close() }

        var info: [String: Any] = [:]
        var decided = false
        Self.forEachLineBackward(handle) { line in
            guard let obj = try? JSONSerialization.jsonObject(with: line) as? [String: Any],
                  let type = obj["type"] as? String, type == "user" || type == "assistant",
                  (obj["isSidechain"] as? Bool) != true else { return true }
            let content = (obj["message"] as? [String: Any])?["content"]

            // いちばん新しい発言が「ツール呼び出し」なら、そのツールが実行中
            if !decided {
                decided = true
                if type == "assistant", let blocks = content as? [[String: Any]],
                   let use = blocks.last(where: { $0["type"] as? String == "tool_use" }) {
                    info["tool_name"] = use["name"] as? String
                    if let input = use["input"] as? [String: Any] {
                        info["target"] = Self.target(of: input)
                    }
                }
            }
            if type == "user", (obj["isMeta"] as? Bool) != true, let prompt = Self.userText(content) {
                info["prompt"] = prompt
                return false
            }
            return true
        }
        return info
    }

    /// ファイルを末尾から 1 行ずつ読む（body が false を返すか、32MB 読んだら止める）。
    /// 長い会話ログでも、最後のプロンプトまでだけ遡ればよいので全体は読まない。
    static func forEachLineBackward(
        _ handle: FileHandle, end: UInt64? = nil, maxBytes: UInt64 = 32_000_000, _ body: (Data) -> Bool
    ) {
        let chunk: UInt64 = 1_000_000
        var offset = end ?? ((try? handle.seekToEnd()) ?? 0)
        var carry = Data()  // 前のチャンクの先頭にあった、行の途中までの部分
        var scanned: UInt64 = 0
        while offset > 0 && scanned < maxBytes {
            let length = min(chunk, offset)
            offset -= length
            scanned += length
            try? handle.seek(toOffset: offset)
            guard let read = try? handle.read(upToCount: Int(length)) else { return }
            var data = read + carry
            if offset > 0 {
                // 先頭の行は前のチャンクに続いているかもしれないので、次の周回に回す
                guard let newline = data.firstIndex(of: 0x0A) else {
                    carry = data
                    continue
                }
                carry = data[data.startIndex..<newline]
                data = data[data.index(after: newline)...]
            } else {
                carry = Data()
            }
            for line in data.split(separator: 0x0A).reversed() where !line.isEmpty {
                if !body(Data(line)) { return }
            }
        }
    }

    static func target(of input: [String: Any]) -> String? {
        let keys = ["file_path", "notebook_path", "command", "pattern", "url", "query", "description", "prompt"]
        for key in keys {
            if let s = input[key] as? String, !s.isEmpty { return clip(s, 120) }
        }
        return nil
    }

    /// ユーザーが打ったプロンプトだけを取り出す（ツール結果やシステムが差し込んだタグは除く）
    private static func userText(_ content: Any?) -> String? {
        var parts: [String] = []
        if let s = content as? String {
            parts = [s]
        } else if let blocks = content as? [[String: Any]] {
            if blocks.contains(where: { $0["type"] as? String == "tool_result" }) { return nil }
            parts = blocks.compactMap { $0["type"] as? String == "text" ? $0["text"] as? String : nil }
        }
        let text = parts
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty && !$0.hasPrefix("<") }
            .joined(separator: " ")
        return text.isEmpty ? nil : clip(text, 160)
    }

    static func clip(_ s: String, _ max: Int) -> String {
        let one = s.replacingOccurrences(of: "\n", with: " ")
        return one.count > max ? String(one.prefix(max)) + "…" : one
    }
}
