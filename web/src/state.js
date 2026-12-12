// セッションの状態を管理する（フックのイベントとセッション一覧から、画面に出す状態を決める）。
// DOM や Three.js に依存しないので、bun test でそのまま試せる。

// ---------------------------------------------------------------------------
// 状態の定義
// ---------------------------------------------------------------------------
export const STATUS = {
  permission: { label: '要対応', color: '#ff4d6d', rank: 4 },
  tool: { label: '実行中', color: '#f5a524', rank: 3 },
  thinking: { label: '考え中', color: '#4f8cff', rank: 2 },
  done: { label: '入力待ち', color: '#3ecf8e', rank: 1 },
  idle: { label: '待機中', color: '#7f95c4', rank: 0 },
};
export const STATUS_ORDER = ['permission', 'tool', 'thinking', 'done', 'idle'];
export const STALE_MS = 8 * 60 * 60 * 1000; // 8時間動きのない待機セッションは消す
// 応答が終わってからこれだけ経っても次の指示がなければ「入力待ち」（緑）から「待機中」（灰）にする。
// プロセスが動いているか・フックから来たかに関係なく、同じしきい値を使う。
export const DONE_TO_IDLE_MS = 30 * 60 * 1000;

/** 「入力待ち」が古くなっていれば「待機中」にする */
export function settle(status, ts) {
  return status === 'done' && Date.now() - ts > DONE_TO_IDLE_MS ? 'idle' : status;
}

/** @type {Map<string, any>} */
export const sessions = new Map();
/** 画面の作り直しが必要か（main.js が描画のたびに見て戻す） */
export const state = { dirty: true };

/**
 * 「入力待ち」にする。doneAt（応答が終わった時刻）は、入力待ちになったときだけ記録する。
 * 「待機中」への切り替えは doneAt から測る（updatedAt は無関係なイベントでも進むため）。
 */
function markDone(s, ts) {
  if (s.status !== 'done') s.doneAt = ts;
  s.status = 'done';
}

export function relPath(p, cwd) {
  if (!p) return '';
  if (cwd && p.startsWith(cwd + '/')) return p.slice(cwd.length + 1);
  return p;
}

export function folderTitle(cwd) {
  const wt = cwd.match(/^(.*)\/\.claude\/worktrees\/([^/]+)/);
  if (wt) return `${wt[1].split('/').pop()} / ${wt[2]}`;
  return cwd.split('/').filter(Boolean).pop() || cwd;
}

export function applyEvent(e) {
  const id = e.session_id;
  if (!id) return;
  const now = e.ts || Date.now();
  let s = sessions.get(id);
  let created = false;
  if (!s) {
    if (e.event === 'SessionEnd') return;
    s = { id, cwd: e.cwd || '(不明)', status: 'idle', detail: '', prompt: '', updatedAt: now, endedAt: 0 };
    sessions.set(id, s);
    created = true;
  }
  // 終了扱いにしたあとで同じセッションが動き出した（再開など）
  if (e.event !== 'SessionEnd') s.endedAt = 0;
  s.updatedAt = now;
  switch (e.event) {
    case 'SessionStart':
      if (created) {
        s.status = 'idle';
        s.detail = 'セッション開始';
        // まだ一度も指示を受けていない（一覧の idle を「入力待ち」と取り違えないため）
        s.fresh = true;
      }
      break;
    case 'UserPromptSubmit':
      s.fresh = false;
      s.status = 'thinking';
      s.prompt = e.prompt || s.prompt;
      s.detail = '';
      break;
    case 'PreToolUse':
      s.fresh = false;
      s.status = 'tool';
      s.detail = [e.tool_name, relPath(e.target, s.cwd)].filter(Boolean).join(' · ');
      break;
    case 'PostToolUse':
    case 'PostToolUseFailure':
      s.status = 'thinking';
      break;
    case 'Notification': {
      const type = e.notification_type || '';
      const msg = e.message || '';
      if (type === 'idle_prompt' || /waiting for your input/i.test(msg)) {
        // 応答中に Stop を取りこぼしたときだけ入力待ちにする（開始直後や待機中のセッションは変えない）
        if (s.status === 'thinking' || s.status === 'tool') markDone(s, now);
      } else {
        s.status = 'permission';
        s.detail = msg || '確認が必要です';
      }
      break;
    }
    case 'Stop':
      s.fresh = false;
      s.status = 'done';
      s.doneAt = now;
      s.detail = '';
      break;
    case 'SessionEnd':
      // デスクトップのセッションはプロセスが止まっても Code タブに残るので、消さずに待機中にする
      if (s.desktop) {
        if (s.status !== 'done') s.status = 'idle';
        s.detail = '';
      } else {
        s.endedAt = performance.now();
      }
      break;
  }
  state.dirty = true;
}

// ~/.claude/sessions の状態（busy / idle など）を画面の状態に読み替える
export function registryStatus(raw) {
  const v = String(raw || '').toLowerCase();
  if (/wait|permission|input|blocked|approv/.test(v)) return 'permission';
  if (/busy|running|working|thinking|active/.test(v)) return 'thinking';
  if (/idle|ready|done/.test(v)) return 'done';
  return null;
}

/**
 * 一覧の1件から状態を決める。優先順：
 *   要対応（デスクトップの入力待ちマーカー） > 起動中プロセスの busy/idle > デスクトップの記録（応答中か・最後の動き）
 */
export function snapshotStatus(r) {
  if (r.waiting || r.interrupted) return { status: 'permission', ts: r.last_activity || Date.now() };
  const reg = registryStatus(r.status);
  if (reg) {
    const ts = r.status_ts || Date.now();
    return { status: settle(reg, ts), ts };
  }
  if (r.desktop) {
    if (r.turn_open) return { status: 'thinking', ts: r.turn_open_at || r.last_activity || Date.now() };
    const last = r.last_turn_edge || r.last_activity || r.created_at || 0;
    const status = r.completed_turns ? settle('done', last) : 'idle';
    return { status, ts: last };
  }
  return null;
}

/**
 * Swift が 2 秒ごとに送るセッション一覧を反映する。
 * 一覧 = 起動中の Claude Code プロセス ＋ デスクトップアプリの Code タブにあるセッション
 * - まだ知らないセッション → 追加（アプリ起動前からあったもの）
 * - 一覧から消えたセッション → 終了扱い（プロセス終了・アーカイブ・削除）
 * - フックより新しい変化 → 考え中 / 入力待ち / 要対応に反映（ツール名などの細かい状態はフックが優先）
 */
export function applySnapshot(list) {
  const ids = new Set();
  for (let r of list) {
    const id = r.session_id;
    if (!id) continue;
    ids.add(id);
    let s = sessions.get(id);
    if (r.status && !r.status_ts) {
      // 状態の更新時刻がないときは、この状態を最初に見た時刻を使う（毎回「今」にすると古くならない）
      r = { ...r, status_ts: s?.regStatus === r.status && s.regSince ? s.regSince : Date.now() };
    }
    const snap = snapshotStatus(r);
    if (!s) {
      let status = snap?.status || 'idle';
      let detail = '';
      if (status === 'thinking' && r.tool_name) {
        status = 'tool';
        detail = [r.tool_name, relPath(r.target, r.cwd)].filter(Boolean).join(' · ');
      }
      if (status === 'permission') detail = '確認が必要です';
      s = {
        id,
        cwd: r.cwd || '(不明)',
        status,
        detail,
        prompt: r.prompt || '',
        updatedAt: snap?.ts || Date.now(),
        endedAt: 0,
        doneAt: status === 'done' ? snap.ts : undefined,
        permFromSnapshot: status === 'permission',
      };
      sessions.set(id, s);
      state.dirty = true;
    } else if (snap) {
      const prev = s.status;
      if (snap.status === 'permission') {
        if (s.status !== 'permission' && snap.ts >= s.updatedAt) {
          s.status = 'permission';
          s.detail = s.detail || '確認が必要です';
          s.permFromSnapshot = true;
        }
      } else if (s.status === 'permission' && s.permFromSnapshot) {
        // 一覧側の「要対応」が解けた
        if (snap.status === 'done') markDone(s, snap.ts);
        else s.status = snap.status;
        s.detail = '';
        s.permFromSnapshot = false;
      } else if (snap.ts > s.updatedAt) {
        // 「要対応」（フック由来）はフックの PostToolUse / Stop などでだけ解除する
        if (snap.status === 'thinking' && (s.status === 'done' || s.status === 'idle')) s.status = 'thinking';
        // 2秒の間に応答が始まって終わった（考え中を見逃した）。開始直後のセッションの idle は除く
        else if (snap.status === 'done' && s.status === 'idle' && !s.fresh) markDone(s, snap.ts);
        else if ((snap.status === 'done' || snap.status === 'idle') && (s.status === 'thinking' || s.status === 'tool')) {
          if (snap.status === 'done') markDone(s, snap.ts);
          else s.status = 'idle';
          s.detail = '';
        }
      }
      if (snap.ts > s.updatedAt) s.updatedAt = snap.ts;
      if (s.status !== prev) state.dirty = true;
    }
    const name = r.name || r.title || '';
    if (s.name !== name) {
      s.name = name;
      state.dirty = true;
    }
    if (!s.prompt && r.prompt) s.prompt = r.prompt;
    s.regStatus = r.status;
    s.regSince = r.status_ts;
    s.desktop = !!r.desktop;
    s.listed = true;
    if (s.endedAt) {
      // 一覧に載っている＝まだ存在する（一時的に読めなかった・フックの SessionEnd が先に来たなど）
      s.endedAt = 0;
      state.dirty = true;
    }
  }
  // 一覧に載っていたのに消えたセッションは終了した
  for (const s of sessions.values()) {
    if (s.listed && !ids.has(s.id)) {
      // このあとフックのイベントが届いたら、一覧に載らないセッションとして扱う
      s.listed = false;
      if (!s.endedAt) s.endedAt = performance.now();
      state.dirty = true;
    }
  }
}

/**
 * 時間の経過で変わる状態を進める（描画とは別に、定期的に呼ぶ）。
 * - しばらく次の指示がない「入力待ち」は「待機中」へ
 * - 一覧に載らず長く動きのないセッションは終了扱い
 */
export function refreshStatuses() {
  for (const s of sessions.values()) {
    if (s.status === 'done' && settle('done', s.doneAt ?? s.updatedAt) === 'idle') {
      s.status = 'idle';
      state.dirty = true;
    }
    const stale = !s.listed && (s.status === 'idle' || s.status === 'done') && Date.now() - s.updatedAt > STALE_MS;
    if (stale && !s.endedAt) {
      s.endedAt = performance.now();
      state.dirty = true;
    }
  }
}
