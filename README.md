# Orbery

Claude Code（Claude デスクトップの Code タブを含む）で同時に動かしている複数フォルダのセッションが、今どうなっているかを 3D で表示する Mac アプリです。各 Mac で、その Mac のセッションだけを表示します。

| 表示 | 意味 | もとになるフックイベント |
|---|---|---|
| 🔴 要対応（赤・跳ねる） | 許可待ちなど、あなたの操作が必要 | `Notification`（入力待ち通知以外） |
| 🟠 実行中（橙・リング） | ツールを実行中（ファイル名やコマンドも表示） | `PreToolUse` |
| 🔵 考え中（青・脈動） | プロンプトを受けて処理中 | `UserPromptSubmit` / `PostToolUse` |
| 🟢 入力待ち（緑） | 応答が終わり、次の指示を待っている | `Stop` |
| ⚪ 待機中（灰） | セッション開始直後、または応答が終わってから 30 分以上次の指示がない | `SessionStart` / デスクトップの記録 |

- フォルダ（作業ディレクトリ）ごとに光る台座が並び、その上にセッションが**フォルダ名から推測した幾何モチーフ**のワイヤーフレームで浮かびます。worktree は「リポジトリ名 / worktree名」と表示され、モチーフはリポジトリ名で決まります。

  | フォルダ名に含まれる語（例） | モチーフ |
  |---|---|
  | ai, agent, bot, llm, claude, tool | 縦長の八面体（クリスタル） |
  | ball, foot, league, sport, game, career | 十二面体（ボール） |
  | web, site, serve, api, cloud, locale, lang, map | 地球儀 |
  | docker, container, kit, box, package, infra | 格子の立方体 |
  | data, db, sql, store, cache, log | 円柱（データベース） |
  | doc, note, memo, wiki, book, subtitle | 横倒しの三角柱 |
  | ios, android, mobile, appli, term, cli, shell | 六角柱 |
  | muse, music, art, design, idea | ドーナツ（トーラス） |
  | test, spec, qa, check | ピラミッド |
  | math, graph, chart, stat, model | 二十面体 |

  どれにも当たらないフォルダは、名前から決まった形（毎回同じ）になります。対応表は `web/src/motifs.js` の `RULES` で変えられます。
- 状態によって動きが変わります：実行中は速く回って軌道の粒が周回し足元に波紋が広がる、考え中は脈打つ、要対応は赤く点滅して跳ねる、待機中は暗く静止気味。
- 右の一覧は対応が必要なフォルダから順に並びます。フォルダ名をクリックするとカメラがそこへ移動します。
- **セッション（一覧の行、または 3D のクリスタル）をクリックすると、その会話の中身が横のパネルに出ます。**
  - あなたのプロンプト、Claude の返答（Markdown）、ツール呼び出し（クリックで入力と結果を展開）を時系列で表示
  - 動いているセッションは追記をリアルタイムに反映（下までスクロールしていれば自動で追従）
  - 直近 400 件ほどを表示。サブエージェントの内部や思考、システムが差し込む情報は出しません
  - 閉じるのは × か Esc。会話内のリンクは既定のブラウザで開きます
- 「要対応」の件数が Dock アイコンのバッジに出ます。
- メニューの「常に手前に表示」（⌘T）で、ほかのウィンドウより前に固定できます。

## しくみ

```
Claude デスクトップアプリ
  └─ ~/Library/Application Support/Claude/claude-code-sessions/…/local_*.json
       ── Code タブのセッション一覧（フォルダ・タイトル・応答中か・入力待ちか）
Claude Code の各セッション
  ├─ ~/.claude/sessions/<pid>.json ── Claude Code 自身が置く「起動中セッション」の情報
  └─ フック（plugin/hooks/emit.sh）── JSON を ~/.orbery/spool/ に置く
                                       （アプリが起動していなければ何もしない）
Orbery.app（Swift + WKWebView）
  ├─ 起動時と 2 秒ごとに、デスクトップアプリのセッション一覧と ~/.claude/sessions を読む
  │    → アーカイブしていないデスクトップのセッションと、起動中の CLI セッションをすべて表示
  │    → アーカイブ・削除・プロセス終了で一覧から消えたら外す
  │    → 初めて見つけたセッションは会話ログを末尾から遡り、直近のプロンプトと実行中のツールを補う
  ├─ ~/.orbery/app.pid に自分の PID を書く
  ├─ spool を 0.25 秒ごとに読み、要点だけを画面に渡してファイルを消す（ツール名・許可待ちなど細かい状態）
  ├─ 会話パネルを開いている間は、そのセッションの会話ログ（~/.claude/projects/…/<ID>.jsonl）の追記を 0.7 秒ごとに読む
  └─ 画面は Three.js（web/）
```

- 状態のデータはすべて手元の Mac の中だけで扱います。外部には送りません。
- フックは何も出力せず、必ず成功で終わるので、Claude Code の動作を邪魔しません。

## 別の Mac での使い方

### 1. アプリを入れる

[Releases](https://github.com/yyuuiikk/orbery/releases) から `Orbery.zip` をダウンロードして展開し、`Orbery.app` を「アプリケーション」フォルダに入れます。

署名・公証をしていないので、初回はブロックされます。次のどちらかで開けます。

- Finder で右クリック →「開く」→「開く」
- ターミナルで次を実行する

```bash
xattr -dr com.apple.quarantine /Applications/Orbery.app
```

### アップデート

Orbery は起動の少しあとと 6 時間ごとに [Releases](https://github.com/yyuuiikk/orbery/releases) の最新版を確認し、新しいバージョンがあれば知らせます。「アップデートして再起動」を押すと、ダウンロードして入れ替え、開き直します。メニューの「Orbery → アップデートを確認…」でいつでも確認できます。

- ダウンロードした zip は、GitHub が公開しているチェックサム（SHA-256）と署名の整合性を確かめてから入れ替えます。
- 「アプリケーション」フォルダに入れずにダウンロードしたまま開いている場合や、書き込めないフォルダに置いている場合は自動で入れ替えられないので、ダウンロードページを開きます。
- v0.1.0 にはこの機能がないので、v0.1.0 からは一度だけ手動で入れ替えてください。

フックのプラグインは Claude Code 側で更新します（更新後は Claude Code を開き直します）。

```bash
claude plugin marketplace update orbery
```

```bash
claude plugin update orbery@orbery
```

### 2. Claude Code にフックのプラグインを入れる

Claude Code（ターミナルの `claude`、またはデスクトップの Code タブ）で次を実行します。

```
/plugin marketplace add yyuuiikk/orbery
/plugin install orbery@orbery
```

ターミナルからなら次でも入れられます。

```bash
claude plugin marketplace add yyuuiikk/orbery
```

```bash
claude plugin install orbery@orbery
```

すでに開いているセッションには、そのセッションを開き直すとフックが効くようになります。

### 3. 使う

Orbery.app を開くと、Claude デスクトップの Code タブにある（アーカイブしていない）セッションと、ターミナルで動いている Claude Code のセッションがすぐに表示されます。プラグインなしでも、考え中 / 入力待ち / 待機中の区別までは分かります（応答が終わってから 30 分以上次の指示がないセッションは「待機中」）。プラグインを入れると、実行中のツール名や許可待ちまで分かるようになります。

## 開発

必要なもの：Xcode（または Command Line Tools）、[bun](https://bun.sh)

```bash
./scripts/build.sh
```

`dist/Orbery.app` と `dist/Orbery.zip` ができます。Apple Silicon / Intel 両対応で、アドホック署名がされます。

画面だけをブラウザで確認するときは、次を実行して http://localhost:5178 を開きます。アプリの外で開くと、デモのセッションが動きます。

```bash
cd web && bun run build && cd .. && bun scripts/serve-web.ts
```

状態の判定（`web/src/state.js`）のテストは次で実行します。

```bash
cd web && bun test
```

フックの動作を試すときは、テスト用のフォルダを指定してアプリを起動し、フックに JSON を流します。

```bash
ORBERY_DIR=/tmp/as-test ./dist/Orbery.app/Contents/MacOS/Orbery &
```

```bash
echo '{"hook_event_name":"UserPromptSubmit","session_id":"t1","cwd":"/tmp/demo","prompt":"テスト"}' | ORBERY_DIR=/tmp/as-test sh plugin/hooks/emit.sh
```

### リリース

`v` で始まるタグを push すると、GitHub Actions（`.github/workflows/release.yml`）がビルドし、`Orbery.zip` を Release に添付します。

```bash
git tag v0.2.0 && git push origin v0.2.0
```

アプリのバージョンはタグから付きます（`v0.2.0` → `0.2.0`）。すでに配布したアプリは、この Release を見つけて自動でアップデートを知らせます。タグは前のリリースより大きい番号にしてください。

## 構成

| パス | 内容 |
|---|---|
| `.claude-plugin/marketplace.json` | このリポジトリを Claude Code のプラグインマーケットプレイスにする定義 |
| `plugin/` | フック（`hooks/hooks.json`, `hooks/emit.sh`） |
| `app/` | Swift のアプリ本体（ウィンドウ、spool の読み取り、Dock バッジ、アップデート `Updater.swift`） |
| `web/` | Three.js の 3D 画面と一覧。状態の判定は `web/src/state.js`、そのテストは `web/src/state.test.js` |
| `scripts/build.sh` | .app と zip のビルド |
| `assets/logo.svg` | ロゴ（アプリアイコンの元）。`app/AppIcon.icns` と `plugin/.claude-plugin/icon.png` はここから書き出したもの |
