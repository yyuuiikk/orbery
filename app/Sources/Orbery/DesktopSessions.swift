import Foundation

/// Claude デスクトップアプリの Code タブにあるセッションを読み取る。
/// デスクトップアプリは開いていないセッションのプロセスを止めるため、~/.claude/sessions には載らない。
/// そこで ~/Library/Application Support/Claude/claude-code-sessions/<アカウント>/<組織>/local_*.json を読む。
/// （デスクトップアプリ内部のファイルなので、アプリの更新で形式が変わる可能性がある）
final class DesktopSessions {
    private let root: URL
    /// ファイルごとの読み取り結果（更新日時が変わったときだけ読み直す）
    private var cache: [URL: (date: Date, entry: [String: Any]?)] = [:]

    init() {
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support")
        root = support.appendingPathComponent("Claude/claude-code-sessions", isDirectory: true)
    }

    func sessions() -> [[String: Any]] {
        let fm = FileManager.default
        var result: [[String: Any]] = []
        var seen = Set<URL>()
        for dir in subdirectories(of: root).flatMap({ subdirectories(of: $0) }) {
            let waiting = waitingMarkers(in: dir)
            guard let files = try? fm.contentsOfDirectory(
                at: dir, includingPropertiesForKeys: [.contentModificationDateKey], options: [.skipsHiddenFiles]
            ) else { continue }
            for url in files where url.lastPathComponent.hasPrefix("local_") && url.pathExtension == "json" {
                seen.insert(url)
                let date = (try? url.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
                if cache[url]?.date != date {
                    cache[url] = (date, parse(url))
                }
                guard var entry = cache[url]?.entry else { continue }
                let ids = [entry["desktop_id"] as? String, entry["session_id"] as? String].compactMap { $0 }
                entry["waiting"] = waiting.contains { name in ids.contains { name.contains($0) } }
                result.append(entry)
            }
        }
        cache = cache.filter { seen.contains($0.key) }
        return result
    }

    private func subdirectories(of url: URL) -> [URL] {
        let urls = (try? FileManager.default.contentsOfDirectory(
            at: url, includingPropertiesForKeys: [.isDirectoryKey], options: [.skipsHiddenFiles]
        )) ?? []
        return urls.filter { (try? $0.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true }
    }

    /// waiting-input/ に置かれるファイル名（入力待ち・許可待ちのセッション）
    private func waitingMarkers(in dir: URL) -> [String] {
        let url = dir.appendingPathComponent("waiting-input", isDirectory: true)
        return ((try? FileManager.default.contentsOfDirectory(atPath: url.path)) ?? []).filter { !$0.hasPrefix(".") }
    }

    private func parse(_ url: URL) -> [String: Any]? {
        guard let data = try? Data(contentsOf: url),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              (obj["isArchived"] as? Bool) != true,
              let cwd = obj["cwd"] as? String else { return nil }
        // フックや ~/.claude/sessions と同じ ID（CLI のセッション ID）でまとめる
        let cliId = obj["cliSessionId"] as? String ?? obj["lastAssistantCliSessionId"] as? String
        guard let id = cliId ?? obj["sessionId"] as? String else { return nil }

        func ms(_ key: String) -> Double? { (obj[key] as? NSNumber)?.doubleValue }
        var e: [String: Any] = ["session_id": id, "cwd": cwd, "desktop": true]
        e["desktop_id"] = obj["sessionId"] as? String
        e["title"] = obj["title"] as? String
        e["created_at"] = ms("createdAt")
        e["last_activity"] = ms("lastActivityAt")
        let turnOpen = ms("turnOpenAt") ?? 0
        let turnEdge = ms("lastTurnEdgeAt") ?? 0
        e["turn_open"] = turnOpen > turnEdge
        e["turn_open_at"] = turnOpen > 0 ? turnOpen : nil
        e["last_turn_edge"] = turnEdge > 0 ? turnEdge : nil
        e["interrupted"] = obj["interruptedAwaitingPerson"] != nil && !(obj["interruptedAwaitingPerson"] is NSNull)
        e["completed_turns"] = (obj["completedTurns"] as? NSNumber)?.intValue
        return e
    }
}
