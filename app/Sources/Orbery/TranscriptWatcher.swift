import Foundation

/// 1 つのセッションの会話ログ（~/.claude/projects/<フォルダ>/<セッションID>.jsonl）を読み、
/// 画面に出す項目（プロンプト・返答・ツール呼び出しと結果）に変換する。
/// 開いた後は追記された分だけを読み、リアルタイムに追従する。
final class TranscriptWatcher {
    private(set) var sessionId: String?
    private var url: URL?
    private var offset: UInt64 = 0
    private var remainder = Data()

    /// 最初に表示する件数（古い分は読まない）
    private let initialEntries = 400

    /// 開いて、直近の項目を返す。会話ログが見つからなければ nil。
    func open(sessionId: String, url: URL?) -> [[String: Any]]? {
        close()
        self.sessionId = sessionId
        guard let url, let handle = try? FileHandle(forReadingFrom: url) else { return nil }
        defer { try? handle.close() }
        self.url = url

        var end = (try? handle.seekToEnd()) ?? 0
        // 最後の行が書きかけなら、その行の頭から追従する（途中から読むと壊れた行として捨てられてしまう）
        end = Self.endOfLastCompleteLine(handle, size: end)
        var lines: [Data] = []
        var count = 0
        SessionRegistry.forEachLineBackward(handle, end: end, maxBytes: 24_000_000) { line in
            lines.append(line)
            // 表示対象になりうる行だけを数える
            if line.range(of: Data("\"type\":\"user\"".utf8)) != nil
                || line.range(of: Data("\"type\":\"assistant\"".utf8)) != nil {
                count += 1
            }
            return count < initialEntries
        }
        offset = end
        remainder = Data()
        return lines.reversed().flatMap { Self.items(fromLine: $0) }
    }

    /// size 以前で最後の改行の直後の位置（改行がなければ 0）
    private static func endOfLastCompleteLine(_ handle: FileHandle, size: UInt64) -> UInt64 {
        var pos = size
        let chunk: UInt64 = 64 * 1024
        while pos > 0 {
            let start = pos > chunk ? pos - chunk : 0
            try? handle.seek(toOffset: start)
            guard let data = try? handle.read(upToCount: Int(pos - start)), !data.isEmpty else { return 0 }
            if let nl = data.lastIndex(of: 0x0A) {
                return start + UInt64(nl - data.startIndex) + 1
            }
            pos = start
        }
        return 0
    }

    func close() {
        sessionId = nil
        url = nil
        offset = 0
        remainder = Data()
    }

    enum Update {
        case append([[String: Any]])
        case reset
    }

    /// 前回から追記された分を読む
    func poll() -> Update? {
        guard let url, let handle = try? FileHandle(forReadingFrom: url) else { return nil }
        defer { try? handle.close() }
        let size = (try? handle.seekToEnd()) ?? 0
        if size < offset { return .reset }  // 書き直された
        guard size > offset else { return nil }
        try? handle.seek(toOffset: offset)
        guard let data = try? handle.read(upToCount: Int(size - offset)) else { return nil }
        offset = size

        var buffer = remainder + data
        // 最後の行が書きかけなら次回に回す
        if let lastNewline = buffer.lastIndex(of: 0x0A) {
            remainder = buffer[buffer.index(after: lastNewline)...]
            buffer = buffer[buffer.startIndex..<lastNewline]
        } else {
            remainder = buffer
            return nil
        }
        let items = buffer.split(separator: 0x0A).flatMap { Self.items(fromLine: Data($0)) }
        return items.isEmpty ? nil : .append(items)
    }

    // MARK: - 1 行を表示用の項目に変換

    static func items(fromLine line: Data) -> [[String: Any]] {
        guard let obj = try? JSONSerialization.jsonObject(with: line) as? [String: Any],
              let type = obj["type"] as? String, type == "user" || type == "assistant",
              (obj["isSidechain"] as? Bool) != true,
              let message = obj["message"] as? [String: Any] else { return [] }
        let ts = obj["timestamp"] as? String
        let content = message["content"]
        var items: [[String: Any]] = []

        func add(_ item: [String: Any]) {
            var item = item
            item["ts"] = ts
            items.append(item)
        }

        if type == "user" {
            if (obj["isCompactSummary"] as? Bool) == true {
                add(["k": "divider", "text": "ここまでの会話は要約されました"])
                return items
            }
            if (obj["isMeta"] as? Bool) == true { return [] }
            if let text = content as? String {
                add(["k": "user", "text": clip(text, 20_000)])
            } else if let blocks = content as? [[String: Any]] {
                for block in blocks {
                    switch block["type"] as? String {
                    case "text":
                        if let text = block["text"] as? String { add(["k": "user", "text": clip(text, 20_000)]) }
                    case "image":
                        add(["k": "user", "text": "［画像］"])
                    case "tool_result":
                        add([
                            "k": "result",
                            "id": block["tool_use_id"] as? String ?? "",
                            "error": (block["is_error"] as? Bool) == true,
                            "text": clip(resultText(block["content"]), 1_500),
                        ])
                    default:
                        break
                    }
                }
            }
        } else if let blocks = content as? [[String: Any]] {
            for block in blocks {
                switch block["type"] as? String {
                case "text":
                    if let text = block["text"] as? String, !text.isEmpty {
                        add(["k": "text", "text": clip(text, 40_000)])
                    }
                case "tool_use":
                    let input = block["input"] as? [String: Any] ?? [:]
                    var item: [String: Any] = [
                        "k": "tool",
                        "id": block["id"] as? String ?? "",
                        "name": block["name"] as? String ?? "?",
                        "input": clip(inputText(input), 1_500),
                    ]
                    item["target"] = SessionRegistry.target(of: input)
                    add(item)
                default:
                    break  // thinking などは出さない
                }
            }
        }
        return items
    }

    private static func resultText(_ content: Any?) -> String {
        if let s = content as? String { return s }
        if let blocks = content as? [[String: Any]] {
            return blocks.compactMap { block -> String? in
                switch block["type"] as? String {
                case "text": return block["text"] as? String
                case "image": return "［画像］"
                case "tool_reference": return "［ツール \(block["tool_name"] as? String ?? "") を読み込み］"
                default: return nil
                }
            }.joined(separator: "\n")
        }
        return ""
    }

    private static func inputText(_ input: [String: Any]) -> String {
        // コマンドはそのまま読める形で出す
        if let command = input["command"] as? String {
            let description = (input["description"] as? String).map { "# \($0)\n" } ?? ""
            return description + command
        }
        guard let data = try? JSONSerialization.data(withJSONObject: input, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]),
              let text = String(data: data, encoding: .utf8) else { return "" }
        return text
    }

    private static func clip(_ s: String, _ max: Int) -> String {
        s.count > max ? String(s.prefix(max)) + "\n…（省略）" : s
    }
}
