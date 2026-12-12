import { afterAll, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import {
  DONE_TO_IDLE_MS,
  STALE_MS,
  applyEvent,
  applySnapshot,
  folderTitle,
  refreshStatuses,
  registryStatus,
  sessions,
  settle,
  snapshotStatus,
  state,
} from './state.js';

const NOW = new Date('2026-12-12T12:00:00Z').getTime();
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const ago = (ms) => NOW - ms;

/** 時計を進める */
const advance = (ms) => setSystemTime(new Date(Date.now() + ms));

beforeEach(() => {
  sessions.clear();
  state.dirty = false;
  setSystemTime(new Date(NOW));
});

afterAll(() => {
  setSystemTime();
});

describe('settle（入力待ち → 待機中の切り替え）', () => {
  test('30分以内の入力待ちはそのまま', () => {
    expect(settle('done', ago(DONE_TO_IDLE_MS - 1))).toBe('done');
  });

  test('30分を過ぎた入力待ちは待機中', () => {
    expect(settle('done', ago(DONE_TO_IDLE_MS + 1))).toBe('idle');
  });

  test('入力待ち以外は時間がたっても変えない', () => {
    for (const status of ['permission', 'tool', 'thinking', 'idle']) {
      expect(settle(status, ago(10 * HOUR))).toBe(status);
    }
  });
});

describe('registryStatus（~/.claude/sessions の status の読み替え）', () => {
  test.each([
    ['busy', 'thinking'],
    ['running', 'thinking'],
    ['idle', 'done'],
    ['ready', 'done'],
    ['waiting_for_permission', 'permission'],
    ['awaiting_input', 'permission'],
    ['', null],
    [undefined, null],
    ['unknown', null],
  ])('%p → %p', (raw, expected) => {
    expect(registryStatus(raw)).toBe(expected);
  });
});

describe('snapshotStatus（一覧の1件から状態を決める）', () => {
  test('入力待ちマーカーがあれば要対応', () => {
    expect(snapshotStatus({ waiting: true, status: 'idle', last_activity: ago(MIN) }).status).toBe('permission');
  });

  test('中断されて人を待っていれば要対応', () => {
    expect(snapshotStatus({ desktop: true, interrupted: true }).status).toBe('permission');
  });

  test('プロセスが busy なら考え中', () => {
    expect(snapshotStatus({ status: 'busy', status_ts: ago(MIN) })).toEqual({ status: 'thinking', ts: ago(MIN) });
  });

  test('プロセスが idle になって間もなければ入力待ち', () => {
    expect(snapshotStatus({ status: 'idle', status_ts: ago(3 * MIN) }).status).toBe('done');
  });

  test('プロセスが動いていても idle のまま30分を過ぎれば待機中', () => {
    expect(snapshotStatus({ status: 'idle', status_ts: ago(2.4 * HOUR) }).status).toBe('idle');
  });

  test('デスクトップの記録：応答中なら考え中', () => {
    const r = { desktop: true, turn_open: true, turn_open_at: ago(MIN), completed_turns: 2 };
    expect(snapshotStatus(r)).toEqual({ status: 'thinking', ts: ago(MIN) });
  });

  test('デスクトップの記録：応答が終わって間もなければ入力待ち', () => {
    const r = { desktop: true, completed_turns: 3, last_turn_edge: ago(10 * MIN) };
    expect(snapshotStatus(r)).toEqual({ status: 'done', ts: ago(10 * MIN) });
  });

  test('デスクトップの記録：応答が終わって30分を過ぎれば待機中', () => {
    const r = { desktop: true, completed_turns: 3, last_turn_edge: ago(45 * MIN) };
    expect(snapshotStatus(r).status).toBe('idle');
  });

  test('デスクトップの記録：まだ一度も応答していなければ待機中', () => {
    const r = { desktop: true, completed_turns: 0, created_at: ago(MIN) };
    expect(snapshotStatus(r).status).toBe('idle');
  });

  test('プロセスの状態はデスクトップの記録より優先する', () => {
    const r = { desktop: true, status: 'busy', status_ts: ago(MIN), completed_turns: 3, last_turn_edge: ago(10 * HOUR) };
    expect(snapshotStatus(r).status).toBe('thinking');
  });

  test('どちらの情報もなければ決めない', () => {
    expect(snapshotStatus({})).toBeNull();
  });
});

describe('applyEvent（フックのイベント）', () => {
  const cwd = '/Users/me/project';
  const send = (event, extra = {}) => applyEvent({ event, session_id: 's1', cwd, ts: Date.now(), ...extra });

  test('開始 → 送信 → ツール → 終了 の順に状態が変わる', () => {
    send('SessionStart');
    expect(sessions.get('s1').status).toBe('idle');

    send('UserPromptSubmit', { prompt: 'バグを直して' });
    expect(sessions.get('s1')).toMatchObject({ status: 'thinking', prompt: 'バグを直して' });

    send('PreToolUse', { tool_name: 'Edit', target: `${cwd}/src/a.js` });
    expect(sessions.get('s1')).toMatchObject({ status: 'tool', detail: 'Edit · src/a.js' });

    send('PostToolUse');
    expect(sessions.get('s1').status).toBe('thinking');

    send('Stop');
    expect(sessions.get('s1')).toMatchObject({ status: 'done', detail: '' });
    expect(state.dirty).toBe(true);
  });

  test('許可を求める通知は要対応', () => {
    send('UserPromptSubmit');
    send('Notification', { message: 'Claude needs your permission to use Bash' });
    expect(sessions.get('s1')).toMatchObject({ status: 'permission', detail: 'Claude needs your permission to use Bash' });
  });

  test('入力待ちの通知は入力待ち（要対応は上書きしない）', () => {
    send('Stop');
    send('Notification', { notification_type: 'idle_prompt' });
    expect(sessions.get('s1').status).toBe('done');

    send('Notification', { message: 'Claude needs your permission' });
    send('Notification', { message: 'Claude is waiting for your input' });
    expect(sessions.get('s1').status).toBe('permission');
  });

  test('ターミナルのセッションは終了で消える', () => {
    send('Stop');
    send('SessionEnd');
    expect(sessions.get('s1').endedAt).toBeGreaterThan(0);
  });

  test('デスクトップのセッションは終了しても残り、入力待ち以外は待機中になる', () => {
    send('UserPromptSubmit');
    sessions.get('s1').desktop = true;
    send('SessionEnd');
    expect(sessions.get('s1')).toMatchObject({ status: 'idle', endedAt: 0 });
  });

  test('知らないセッションの終了イベントは無視する', () => {
    send('SessionEnd');
    expect(sessions.has('s1')).toBe(false);
  });

  test('session_id のないイベントは無視する', () => {
    applyEvent({ event: 'Stop' });
    expect(sessions.size).toBe(0);
  });
});

describe('applySnapshot（2秒ごとのセッション一覧）', () => {
  test('一覧で初めて見たセッションを追加する', () => {
    applySnapshot([
      { session_id: 'a', cwd: '/p/a', status: 'idle', status_ts: ago(3 * MIN), title: '最近' },
      { session_id: 'b', cwd: '/p/b', status: 'idle', status_ts: ago(2.4 * HOUR), title: '放置' },
      { session_id: 'c', cwd: '/p/c', status: 'busy', status_ts: ago(MIN), tool_name: 'Bash', target: 'npm test' },
      { session_id: 'd', cwd: '/p/d', desktop: true, waiting: true, last_activity: ago(MIN) },
    ]);
    expect(sessions.get('a')).toMatchObject({ status: 'done', name: '最近', listed: true });
    expect(sessions.get('b')).toMatchObject({ status: 'idle', name: '放置' });
    expect(sessions.get('c')).toMatchObject({ status: 'tool', detail: 'Bash · npm test' });
    expect(sessions.get('d')).toMatchObject({ status: 'permission', detail: '確認が必要です', desktop: true });
    expect(state.dirty).toBe(true);
  });

  test('考え中だったセッションがプロセスで idle になれば入力待ち', () => {
    applySnapshot([{ session_id: 'a', status: 'busy', status_ts: ago(MIN) }]);
    applySnapshot([{ session_id: 'a', status: 'idle', status_ts: NOW }]);
    expect(sessions.get('a').status).toBe('done');
  });

  test('待機中のセッションで新しく応答が終われば入力待ちに戻る', () => {
    applySnapshot([{ session_id: 'a', status: 'idle', status_ts: ago(2 * HOUR) }]);
    expect(sessions.get('a').status).toBe('idle');
    applySnapshot([{ session_id: 'a', status: 'idle', status_ts: NOW }]);
    expect(sessions.get('a').status).toBe('done');
  });

  test('開始直後のセッションは、一覧の idle が後から来ても待機中のまま', () => {
    applyEvent({ event: 'SessionStart', session_id: 'a', cwd: '/p', ts: NOW });
    applySnapshot([{ session_id: 'a', status: 'idle', status_ts: NOW + 50 }]);
    expect(sessions.get('a').status).toBe('idle');

    // 開始直後に入力待ちの通知が来ても変えない
    applyEvent({ event: 'Notification', session_id: 'a', cwd: '/p', notification_type: 'idle_prompt', ts: NOW + 60 * 1000 });
    expect(sessions.get('a').status).toBe('idle');

    // 一度応答したあとは、待機中から入力待ちに戻れる
    applyEvent({ event: 'UserPromptSubmit', session_id: 'a', cwd: '/p', ts: NOW + 2 * MIN });
    applyEvent({ event: 'Stop', session_id: 'a', cwd: '/p', ts: NOW + 3 * MIN });
    expect(sessions.get('a').status).toBe('done');
  });

  test('状態の更新時刻がない一覧でも、30分たてば待機中になる', () => {
    applySnapshot([{ session_id: 'a', status: 'idle' }]);
    expect(sessions.get('a').status).toBe('done');
    advance(DONE_TO_IDLE_MS + MIN);
    applySnapshot([{ session_id: 'a', status: 'idle' }]);
    refreshStatuses();
    expect(sessions.get('a').status).toBe('idle');

    // 状態が変われば、その時刻から測り直す
    applySnapshot([{ session_id: 'a', status: 'busy' }]);
    expect(sessions.get('a').status).toBe('thinking');
    advance(5 * 1000);
    applySnapshot([{ session_id: 'a', status: 'idle' }]);
    expect(sessions.get('a').status).toBe('done');
  });

  test('フックより古い一覧の情報では状態を変えない', () => {
    applyEvent({ event: 'UserPromptSubmit', session_id: 'a', cwd: '/p', ts: NOW });
    applySnapshot([{ session_id: 'a', status: 'idle', status_ts: ago(MIN) }]);
    expect(sessions.get('a').status).toBe('thinking');
  });

  test('フック由来の要対応は一覧では解除しない', () => {
    applyEvent({ event: 'Notification', session_id: 'a', cwd: '/p', message: 'needs permission', ts: ago(MIN) });
    applySnapshot([{ session_id: 'a', status: 'idle', status_ts: NOW }]);
    expect(sessions.get('a').status).toBe('permission');
  });

  test('一覧由来の要対応は、一覧で解けたら元に戻す', () => {
    applySnapshot([{ session_id: 'a', desktop: true, waiting: true, last_activity: ago(MIN) }]);
    expect(sessions.get('a').status).toBe('permission');
    applySnapshot([{ session_id: 'a', desktop: true, completed_turns: 1, last_turn_edge: NOW }]);
    expect(sessions.get('a')).toMatchObject({ status: 'done', detail: '', permFromSnapshot: false });
  });

  test('一覧から消えたセッションは終了扱い、また載れば戻す', () => {
    applySnapshot([{ session_id: 'a', status: 'idle', status_ts: NOW }]);
    applySnapshot([]);
    expect(sessions.get('a')).toMatchObject({ listed: false });
    expect(sessions.get('a').endedAt).toBeGreaterThan(0);

    applySnapshot([{ session_id: 'a', status: 'idle', status_ts: NOW }]);
    expect(sessions.get('a')).toMatchObject({ listed: true, endedAt: 0 });
  });
});

describe('refreshStatuses（時間の経過）', () => {
  test('入力待ちは30分たつと待機中になる（プロセスの有無に関係なく）', () => {
    applySnapshot([
      { session_id: 'live', status: 'idle', status_ts: NOW },
      { session_id: 'desk', desktop: true, completed_turns: 1, last_turn_edge: NOW },
    ]);
    applyEvent({ event: 'Stop', session_id: 'hook', cwd: '/p', ts: NOW });

    advance(DONE_TO_IDLE_MS - MIN);
    state.dirty = false;
    refreshStatuses();
    for (const id of ['live', 'desk', 'hook']) expect(sessions.get(id).status).toBe('done');
    expect(state.dirty).toBe(false);

    advance(2 * MIN);
    refreshStatuses();
    for (const id of ['live', 'desk', 'hook']) expect(sessions.get(id).status).toBe('idle');
    expect(state.dirty).toBe(true);
  });

  test('入力待ちの30分は応答が終わった時刻から測る（あとのイベントで延びない）', () => {
    const send = (event, extra = {}) => applyEvent({ event, session_id: 'a', cwd: '/p', ts: Date.now(), ...extra });
    send('Stop');
    sessions.get('a').desktop = true;
    advance(MIN);
    send('Notification', { notification_type: 'idle_prompt' });
    advance(24 * MIN);
    send('SessionEnd'); // デスクトップアプリがプロセスを止めた
    applySnapshot([{ session_id: 'a', desktop: true, completed_turns: 1, last_turn_edge: NOW }]);
    expect(sessions.get('a').status).toBe('done');

    advance(6 * MIN); // Stop から 31 分
    refreshStatuses();
    expect(sessions.get('a').status).toBe('idle');
  });

  test('入力待ち以外は時間がたっても変えない', () => {
    applyEvent({ event: 'UserPromptSubmit', session_id: 'a', cwd: '/p', ts: NOW });
    advance(2 * HOUR);
    refreshStatuses();
    expect(sessions.get('a').status).toBe('thinking');
  });

  test('一覧に載らないセッションは8時間動きがなければ終了扱い', () => {
    applyEvent({ event: 'Stop', session_id: 'a', cwd: '/p', ts: NOW });
    advance(STALE_MS - MIN);
    refreshStatuses();
    expect(sessions.get('a').endedAt).toBe(0);

    advance(2 * MIN);
    refreshStatuses();
    expect(sessions.get('a').endedAt).toBeGreaterThan(0);
  });

  test('一覧に載っているセッションは何時間たっても消さない', () => {
    applySnapshot([{ session_id: 'a', status: 'idle', status_ts: NOW }]);
    advance(STALE_MS + HOUR);
    refreshStatuses();
    expect(sessions.get('a')).toMatchObject({ status: 'idle', endedAt: 0 });
  });
});

describe('folderTitle', () => {
  test('フォルダ名を返す', () => {
    expect(folderTitle('/Users/me/tech/orbery')).toBe('orbery');
  });

  test('worktree は「元のフォルダ / worktree 名」', () => {
    expect(folderTitle('/Users/me/tech/orbery/.claude/worktrees/fix-ui')).toBe('orbery / fix-ui');
  });
});
