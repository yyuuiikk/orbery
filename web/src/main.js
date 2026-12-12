import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { createChat } from './chat.js';
import { pickMotif, motifGeometry } from './motifs.js';
import { buildBackdrop, createComposer, radialTexture } from './backdrop.js';

// ---------------------------------------------------------------------------
// 状態の定義
// ---------------------------------------------------------------------------
const STATUS = {
  permission: { label: '要対応', color: '#ff4d6d', rank: 4 },
  tool: { label: '実行中', color: '#f5a524', rank: 3 },
  thinking: { label: '考え中', color: '#4f8cff', rank: 2 },
  done: { label: '入力待ち', color: '#3ecf8e', rank: 1 },
  idle: { label: '待機中', color: '#7f95c4', rank: 0 },
};
const STATUS_ORDER = ['permission', 'tool', 'thinking', 'done', 'idle'];
const STALE_MS = 8 * 60 * 60 * 1000; // 8時間動きのない待機セッションは消す

/** @type {Map<string, any>} */
const sessions = new Map();
let dirty = true;

const nativeBridge = window.webkit?.messageHandlers?.orbery;
const isApp = !!nativeBridge;

function relPath(p, cwd) {
  if (!p) return '';
  if (cwd && p.startsWith(cwd + '/')) return p.slice(cwd.length + 1);
  return p;
}

function folderTitle(cwd) {
  const wt = cwd.match(/^(.*)\/\.claude\/worktrees\/([^/]+)/);
  if (wt) return `${wt[1].split('/').pop()} / ${wt[2]}`;
  return cwd.split('/').filter(Boolean).pop() || cwd;
}

function applyEvent(e) {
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
      }
      break;
    case 'UserPromptSubmit':
      s.status = 'thinking';
      s.prompt = e.prompt || s.prompt;
      s.detail = '';
      break;
    case 'PreToolUse':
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
        if (s.status !== 'permission') s.status = 'done';
      } else {
        s.status = 'permission';
        s.detail = msg || '確認が必要です';
      }
      break;
    }
    case 'Stop':
      s.status = 'done';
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
  dirty = true;
}

// ~/.claude/sessions の状態（busy / idle など）を画面の状態に読み替える
function registryStatus(raw) {
  const v = String(raw || '').toLowerCase();
  if (/wait|permission|input|blocked|approv/.test(v)) return 'permission';
  if (/busy|running|working|thinking|active/.test(v)) return 'thinking';
  if (/idle|ready|done/.test(v)) return 'done';
  return null;
}

const RECENT_MS = 6 * 60 * 60 * 1000; // これより前に終わったデスクトップのセッションは「待機中」（灰）

/**
 * 一覧の1件から状態を決める。優先順：
 *   要対応（デスクトップの入力待ちマーカー） > 起動中プロセスの busy/idle > デスクトップの記録（応答中か・最後の動き）
 */
function snapshotStatus(r) {
  if (r.waiting || r.interrupted) return { status: 'permission', ts: r.last_activity || Date.now() };
  const reg = registryStatus(r.status);
  if (reg) return { status: reg, ts: r.status_ts || Date.now() };
  if (r.desktop) {
    if (r.turn_open) return { status: 'thinking', ts: r.turn_open_at || r.last_activity || Date.now() };
    const last = r.last_turn_edge || r.last_activity || r.created_at || 0;
    const status = r.completed_turns && Date.now() - last < RECENT_MS ? 'done' : 'idle';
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
function applySnapshot(list) {
  const ids = new Set();
  for (const r of list) {
    const id = r.session_id;
    if (!id) continue;
    ids.add(id);
    const snap = snapshotStatus(r);
    let s = sessions.get(id);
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
        permFromSnapshot: status === 'permission',
      };
      sessions.set(id, s);
      dirty = true;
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
        s.status = snap.status;
        s.detail = '';
        s.permFromSnapshot = false;
      } else if (snap.ts > s.updatedAt) {
        // 「要対応」（フック由来）はフックの PostToolUse / Stop などでだけ解除する
        if (snap.status === 'thinking' && (s.status === 'done' || s.status === 'idle')) s.status = 'thinking';
        else if ((snap.status === 'done' || snap.status === 'idle') && (s.status === 'thinking' || s.status === 'tool')) {
          s.status = snap.status;
          s.detail = '';
        }
      }
      if (snap.ts > s.updatedAt) s.updatedAt = snap.ts;
      if (s.status !== prev) dirty = true;
    }
    const name = r.name || r.title || '';
    if (s.name !== name) {
      s.name = name;
      dirty = true;
    }
    if (!s.prompt && r.prompt) s.prompt = r.prompt;
    s.desktop = !!r.desktop;
    s.listed = true;
    if (s.endedAt) {
      // 一覧に載っている＝まだ存在する（一時的に読めなかった・フックの SessionEnd が先に来たなど）
      s.endedAt = 0;
      dirty = true;
    }
  }
  // 一覧に載っていたのに消えたセッションは終了した
  for (const s of sessions.values()) {
    if (s.listed && !ids.has(s.id)) {
      // このあとフックのイベントが届いたら、一覧に載らないセッションとして扱う
      s.listed = false;
      if (!s.endedAt) s.endedAt = performance.now();
      dirty = true;
    }
  }
}

// Swift 側から呼ばれる入口
window.orbery = {
  push(events) {
    for (const e of events) {
      if (e.event === 'Snapshot') applySnapshot(e.sessions || []);
      else applyEvent(e);
    }
  },
};

// ---------------------------------------------------------------------------
// 3D シーン
// ---------------------------------------------------------------------------
const container = document.getElementById('scene');
const labelLayer = document.getElementById('labels');

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(container.clientWidth, container.clientHeight);
container.appendChild(renderer.domElement);

const scene = new THREE.Scene();
buildBackdrop(scene);

const camera = new THREE.PerspectiveCamera(45, container.clientWidth / container.clientHeight, 0.1, 400);
camera.position.set(0, 14, 13);

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.maxPolarAngle = Math.PI * 0.47;
controls.minDistance = 5;
controls.maxDistance = 80;

let lastUserInput = -Infinity;
controls.addEventListener('start', () => {
  lastUserInput = performance.now();
  cameraGoal = null;
});

const composer = createComposer(renderer, scene, camera, container.clientWidth, container.clientHeight);

// 共有ジオメトリ
const GEO = {
  disc: new THREE.CircleGeometry(2.25, 72),
  rim: new THREE.RingGeometry(2.17, 2.25, 120),
  inner: new THREE.RingGeometry(1.58, 1.61, 120),
  arc: new THREE.RingGeometry(1.82, 1.9, 48, 1, 0, Math.PI * 0.32),
  beam: new THREE.CylinderGeometry(0.025, 0.1, 1, 12, 1, true),
  ripple: new THREE.RingGeometry(0.62, 0.67, 72),
  orbit: new THREE.BufferGeometry().setFromPoints(
    Array.from({ length: 97 }, (_, i) => new THREE.Vector3(Math.cos((i / 96) * Math.PI * 2), 0, Math.sin((i / 96) * Math.PI * 2))),
  ),
  dot: new THREE.SphereGeometry(0.032, 10, 10),
};

const glowTexture = radialTexture('rgba(255,255,255,0.9)', 'rgba(255,255,255,0)');
const coreTexture = (() => {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.25, 'rgba(255,255,255,0.85)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  return new THREE.CanvasTexture(c);
})();

function glowMaterial(color, opacity) {
  return new THREE.MeshBasicMaterial({
    color,
    transparent: true,
    opacity,
    side: THREE.DoubleSide,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
}

/** 床に寝かせた平面メッシュ */
function flat(geo, material, y = 0.02) {
  const m = new THREE.Mesh(geo, material);
  m.rotation.x = -Math.PI / 2;
  m.position.y = y;
  return m;
}

function sprite(texture, color, opacity, size) {
  const s = new THREE.Sprite(
    new THREE.SpriteMaterial({ map: texture, color, transparent: true, opacity, depthWrite: false, blending: THREE.AdditiveBlending }),
  );
  s.scale.setScalar(size);
  return s;
}

function makeLabel(kind) {
  const el = document.createElement('div');
  el.className = `label ${kind}`;
  labelLayer.appendChild(el);
  return el;
}

function disposeMaterials(obj) {
  obj.traverse((o) => o.material?.dispose());
}

/** @type {Map<string, any>} cwd -> folder view */
const folderViews = new Map();
/** @type {Map<string, any>} session id -> session view */
const sessionViews = new Map();

/** フォルダ：光る円盤の台座と、ゆっくり回る目盛り */
function createFolderView(cwd) {
  const group = new THREE.Group();
  const disc = flat(
    GEO.disc,
    new THREE.MeshBasicMaterial({ color: '#0e3399', transparent: true, opacity: 0.45, depthWrite: false }),
    0.01,
  );
  const rim = flat(GEO.rim, glowMaterial(STATUS.idle.color, 0.85));
  const inner = flat(GEO.inner, glowMaterial('#3d7bff', 0.3));
  const ticks = new THREE.Group();
  for (let k = 0; k < 3; k++) {
    const arc = flat(GEO.arc, glowMaterial(STATUS.idle.color, 0.45));
    arc.rotation.z = (k / 3) * Math.PI * 2;
    ticks.add(arc);
  }
  group.add(disc, rim, inner, ticks);
  group.scale.setScalar(0.001);
  scene.add(group);
  const label = makeLabel('folder');
  const motif = pickMotif(folderTitle(cwd).split(' / ')[0]);
  const view = { cwd, group, rim, ticks, label, motif, target: new THREE.Vector3(), worst: 'idle', removing: false };
  folderViews.set(cwd, view);
  return view;
}

/** セッション：フォルダのモチーフを光るワイヤーフレームで。中心の光点・軌道の粒・足元の波紋つき */
function createSessionView(s, motif) {
  const color = new THREE.Color(STATUS[s.status].color);
  const geo = motifGeometry(motif);
  const group = new THREE.Group();

  const body = new THREE.Group();
  const fill = new THREE.Mesh(geo.fill, glowMaterial(color.clone(), 0.08));
  const lines = new THREE.LineSegments(
    geo.lines,
    new THREE.LineBasicMaterial({ color: color.clone(), transparent: true, opacity: 0.9 }),
  );
  body.add(fill, lines);

  const core = sprite(coreTexture, color.clone(), 0.9, 0.45);
  const halo = sprite(glowTexture, color.clone(), 0.25, 2.6);
  const beam = new THREE.Mesh(GEO.beam, glowMaterial(color.clone(), 0.15));

  const orbit = new THREE.Group();
  const orbitLine = new THREE.Line(
    GEO.orbit,
    new THREE.LineDashedMaterial({ color: color.clone(), dashSize: 0.07, gapSize: 0.08, transparent: true, opacity: 0 }),
  );
  orbitLine.computeLineDistances();
  const dots = [0, 1, 2].map(() => new THREE.Mesh(GEO.dot, glowMaterial(color.clone(), 0)));
  orbit.add(orbitLine, ...dots);

  const ripples = [0, 1, 2].map(() => flat(GEO.ripple, glowMaterial(color.clone(), 0), 0.03));

  group.add(beam, body, core, halo, orbit, ...ripples);
  group.scale.setScalar(0.001);
  scene.add(group);
  const label = makeLabel('session');
  const view = {
    id: s.id,
    group,
    body,
    fill,
    lines,
    core,
    halo,
    beam,
    orbit,
    orbitLine,
    dots,
    ripples,
    label,
    motif,
    size: 1,
    orbitAngle: Math.random() * Math.PI * 2,
    local: new THREE.Vector3(),
    phase: Math.random() * Math.PI * 2,
    scale: 0.001,
  };
  sessionViews.set(s.id, view);
  return view;
}

function disposeSessionView(v) {
  scene.remove(v.group);
  disposeMaterials(v.group);
  v.label.remove();
  sessionViews.delete(v.id);
}

function disposeFolderView(f) {
  scene.remove(f.group);
  disposeMaterials(f.group);
  f.label.remove();
  folderViews.delete(f.cwd);
}

// ---------------------------------------------------------------------------
// レイアウト（状態が変わったときだけ）
// ---------------------------------------------------------------------------
const SPACING = 7;
let cameraGoal = null;
let lastFolderCount = 0;

function groupByFolder() {
  const map = new Map();
  for (const s of sessions.values()) {
    if (!map.has(s.cwd)) map.set(s.cwd, []);
    map.get(s.cwd).push(s);
  }
  return map;
}

function worstStatus(list) {
  let worst = 'idle';
  for (const s of list) if (!s.endedAt && STATUS[s.status].rank > STATUS[worst].rank) worst = s.status;
  return worst;
}

function relayout() {
  const groups = groupByFolder();
  const cwds = [...groups.keys()].sort((a, b) => folderTitle(a).localeCompare(folderTitle(b)));
  const cols = Math.max(1, Math.ceil(Math.sqrt(cwds.length)));
  const rows = Math.max(1, Math.ceil(cwds.length / cols));

  cwds.forEach((cwd, i) => {
    const f = folderViews.get(cwd) || createFolderView(cwd);
    f.removing = false;
    const col = i % cols;
    const row = Math.floor(i / cols);
    f.target.set((col - (cols - 1) / 2) * SPACING, 0, (row - (rows - 1) / 2) * SPACING * 1.3);
    if (f.group.scale.x < 0.01) f.group.position.copy(f.target);
    const list = groups.get(cwd).sort((a, b) => a.id.localeCompare(b.id));
    f.worst = worstStatus(list);
    f.label.innerHTML = `${escapeHtml(folderTitle(cwd))}<small>${list.length} セッション</small>`;
    list.forEach((s, k) => {
      const v = sessionViews.get(s.id) || createSessionView(s, f.motif);
      v.folder = f;
      v.size = list.length === 1 ? 1 : 0.72;
      if (list.length === 1) v.local.set(0, 0, 0);
      else {
        const a = (k / list.length) * Math.PI * 2 - Math.PI / 2;
        v.local.set(Math.cos(a) * 1.15, 0, Math.sin(a) * 1.15);
      }
    });
  });

  for (const f of folderViews.values()) if (!groups.has(f.cwd)) f.removing = true;

  if (cwds.length !== lastFolderCount && performance.now() - lastUserInput > 15000) {
    const span = Math.max(cols, rows) * SPACING;
    cameraGoal = { target: new THREE.Vector3(0, 1.2, 0), distance: Math.max(15, span * 0.95 + 7) };
  }
  lastFolderCount = cwds.length;
}

function focusFolder(cwd) {
  const f = folderViews.get(cwd);
  if (!f) return;
  lastUserInput = performance.now();
  cameraGoal = { target: f.target.clone().setY(1.5), distance: 11 };
}

// ---------------------------------------------------------------------------
// HUD（右側の一覧）
// ---------------------------------------------------------------------------
const summaryEl = document.getElementById('summary');
const listEl = document.getElementById('list');
document.getElementById('mode').textContent = isApp
  ? '~/.orbery を監視中 · ドラッグで回転 / スクロールでズーム'
  : 'デモ表示（アプリの外で開いています）';

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function ago(ts) {
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 60) return `${sec}秒前`;
  if (sec < 3600) return `${Math.floor(sec / 60)}分前`;
  return `${Math.floor(sec / 3600)}時間前`;
}

function sessionDetail(s) {
  if (s.status === 'tool' || s.status === 'permission') return s.detail;
  return s.prompt || s.detail;
}

function renderHud() {
  const live = [...sessions.values()].filter((s) => !s.endedAt);
  const counts = Object.fromEntries(STATUS_ORDER.map((k) => [k, 0]));
  live.forEach((s) => counts[s.status]++);
  summaryEl.innerHTML = STATUS_ORDER.filter((k) => counts[k] > 0)
    .map((k) => `<span class="chip"><i style="background:${STATUS[k].color}"></i>${STATUS[k].label} ${counts[k]}</span>`)
    .join('') || '<span class="chip">セッションなし</span>';

  if (nativeBridge) nativeBridge.postMessage({ attention: counts.permission });
  chat.refreshHeader();

  if (!live.length) {
    listEl.innerHTML = `<div id="empty">まだセッションがありません。<br>
      Claude Code に <code>orbery</code> プラグインを入れ、セッションでプロンプトを送るとここに表示されます。</div>`;
    return;
  }

  const groups = groupByFolder();
  const cwds = [...groups.keys()]
    .map((cwd) => ({ cwd, list: groups.get(cwd).filter((s) => !s.endedAt) }))
    .filter((g) => g.list.length)
    .sort((a, b) => STATUS[worstStatus(b.list)].rank - STATUS[worstStatus(a.list)].rank || folderTitle(a.cwd).localeCompare(folderTitle(b.cwd)));

  listEl.innerHTML = cwds
    .map(({ cwd, list }) => {
      const worst = worstStatus(list);
      const rows = list
        .sort((a, b) => STATUS[b.status].rank - STATUS[a.status].rank || b.updatedAt - a.updatedAt)
        .map((s) => {
          const st = STATUS[s.status];
          return `<div class="sess-row ${s.status}${s.id === chat.currentId ? ' selected' : ''}" data-id="${escapeHtml(s.id)}" title="クリックで会話を表示">
            <span class="dot" style="background:${st.color}"></span>
            <span class="st"><b style="color:${st.color}">${st.label}</b>${s.name ? ` <span class="nm">${escapeHtml(s.name)}</span>` : ''}</span>
            <span class="ago">${ago(s.updatedAt)}</span>
            <span class="detail">${escapeHtml(sessionDetail(s) || '—')}</span>
          </div>`;
        })
        .join('');
      return `<div class="folder-row" data-cwd="${escapeHtml(cwd)}">
          <div class="name"><span class="dot" style="background:${STATUS[worst].color}"></span>${escapeHtml(folderTitle(cwd))}</div>
          <div class="path">${escapeHtml(cwd)}</div>
        </div>${rows}`;
    })
    .join('');
}

listEl.addEventListener('click', (ev) => {
  const sess = ev.target.closest('.sess-row');
  if (sess) {
    openSession(sess.dataset.id);
    return;
  }
  const row = ev.target.closest('.folder-row');
  if (row) focusFolder(row.dataset.cwd);
});

// ---------------------------------------------------------------------------
// 会話パネル
// ---------------------------------------------------------------------------
const chat = createChat({
  bridge: nativeBridge,
  getSession: (id) => sessions.get(id),
  describe: (s) => ({ color: STATUS[s.status].color, label: STATUS[s.status].label, folder: folderTitle(s.cwd) }),
});
chat.onChange = () => {
  dirty = true;
};
window.orbery.transcript = (payload) => chat.receive(payload);

function openSession(id) {
  const s = sessions.get(id);
  if (!s) return;
  if (chat.currentId === id) {
    chat.close();
    return;
  }
  chat.open(id);
  focusFolder(s.cwd);
}

window.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') chat.close();
});

// 3D のクリスタルをクリックしても会話を開く（ドラッグで回したときは無視）
const raycaster = new THREE.Raycaster();
const pointer = new THREE.Vector2();
let downAt = null;
renderer.domElement.addEventListener('pointerdown', (ev) => {
  downAt = { x: ev.clientX, y: ev.clientY };
});
renderer.domElement.addEventListener('pointerup', (ev) => {
  if (!downAt || Math.hypot(ev.clientX - downAt.x, ev.clientY - downAt.y) > 5) return;
  const rect = renderer.domElement.getBoundingClientRect();
  pointer.set(((ev.clientX - rect.left) / rect.width) * 2 - 1, -((ev.clientY - rect.top) / rect.height) * 2 + 1);
  raycaster.setFromCamera(pointer, camera);
  const views = [...sessionViews.values()];
  const hit = raycaster.intersectObjects(views.flatMap((v) => [v.fill, v.core]), false)[0];
  const view = hit && views.find((v) => v.fill === hit.object || v.core === hit.object);
  if (view) openSession(view.id);
});

// ---------------------------------------------------------------------------
// 毎フレームの更新
// ---------------------------------------------------------------------------
const tmpColor = new THREE.Color();
const tmpVec = new THREE.Vector3();
const clock = new THREE.Clock();
let hudTimer = 0;

function placeLabel(el, world, show = true) {
  tmpVec.copy(world).project(camera);
  if (!show || tmpVec.z > 1) {
    el.style.display = 'none';
    return;
  }
  el.style.display = '';
  el.style.left = `${((tmpVec.x + 1) / 2) * container.clientWidth}px`;
  el.style.top = `${((1 - tmpVec.y) / 2) * container.clientHeight}px`;
}

let lastFrameAt = 0;

/** 状態の整理と一覧の更新（描画とは別に、ウィンドウが隠れていても回す） */
function updateState(dt) {
  // 古いセッションの掃除
  for (const s of sessions.values()) {
    const stale = !s.listed && (s.status === 'idle' || s.status === 'done') && Date.now() - s.updatedAt > STALE_MS;
    if (stale && !s.endedAt) {
      s.endedAt = performance.now();
      dirty = true;
    }
  }
  if (dirty) {
    relayout();
    renderHud();
    dirty = false;
    hudTimer = 0;
  } else if ((hudTimer += dt) > 1) {
    renderHud();
    hudTimer = 0;
  }
}

// ウィンドウが他のアプリの裏にあると描画ループが止まるので、そのあいだも一覧と Dock のバッジを更新する
setInterval(() => {
  if (performance.now() - lastFrameAt > 1500) updateState(1);
}, 1000);

function animate() {
  const dt = Math.min(clock.getDelta(), 0.1);
  const t = clock.elapsedTime;
  const nowPerf = performance.now();

  lastFrameAt = nowPerf;
  updateState(dt);

  // フォルダ
  for (const f of [...folderViews.values()]) {
    f.group.position.lerp(f.target, 1 - Math.pow(0.001, dt));
    const goal = f.removing ? 0.001 : 1;
    const sc = THREE.MathUtils.damp(f.group.scale.x, goal, 6, dt);
    f.group.scale.setScalar(sc);
    tmpColor.set(STATUS[f.worst].color);
    const k = 1 - Math.pow(0.01, dt);
    f.rim.material.color.lerp(tmpColor, k);
    for (const arc of f.ticks.children) arc.material.color.lerp(tmpColor, k);
    const blink = f.worst === 'permission' ? 0.55 + 0.45 * Math.sin(t * 8) : 1;
    f.rim.material.opacity = 0.85 * blink;
    const tickSpeed = { idle: 0.05, done: 0.12, thinking: 0.4, tool: 0.9, permission: 0.25 }[f.worst];
    f.ticks.rotation.y += tickSpeed * dt;
    placeLabel(f.label, tmpVec.copy(f.group.position).add({ x: 0, y: 0.2, z: 2.5 }), !f.removing);
    if (f.removing && sc < 0.01) disposeFolderView(f);
  }

  // セッション
  for (const v of [...sessionViews.values()]) {
    const s = sessions.get(v.id);
    if (!s || !v.folder) continue;
    const ended = s.endedAt && nowPerf - s.endedAt > 0;
    v.scale = THREE.MathUtils.damp(v.scale, ended ? 0 : 1, 6, dt);
    v.group.scale.setScalar(Math.max(v.scale, 0.001));
    if (ended && v.scale < 0.02) {
      disposeSessionView(v);
      sessions.delete(v.id);
      dirty = true;
      continue;
    }

    v.group.position.copy(v.folder.group.position).add(v.local);
    const st = s.status;
    const color = tmpColor.set(STATUS[st].color);
    const k = 1 - Math.pow(0.02, dt);
    for (const m of [v.fill, v.lines, v.core, v.halo, v.beam, v.orbitLine, ...v.dots, ...v.ripples]) {
      m.material.color.lerp(color, k);
    }

    // 状態ごとの動き
    const p = v.phase;
    const P = {
      idle: { bob: 0.05, bobSpeed: 1, spin: 0.12, line: 0.45, fill: 0.04, core: 0.3, halo: 0.05, orbit: 0, orbitSpeed: 0, ripple: 0.12, rippleSpeed: 0 },
      done: { bob: 0.06, bobSpeed: 1.2, spin: 0.25, line: 0.85, fill: 0.07, core: 0.8, halo: 0.12, orbit: 0.35, orbitSpeed: 0.35, ripple: 0.3, rippleSpeed: 0.25 },
      thinking: { bob: 0.12, bobSpeed: 2.2, spin: 0.7, line: 0.95, fill: 0.1, core: 0.9, halo: 0.16, orbit: 0.8, orbitSpeed: 1.6, ripple: 0.55, rippleSpeed: 0.55 },
      tool: { bob: 0.08, bobSpeed: 3, spin: 1.6, line: 1, fill: 0.13, core: 1, halo: 0.22, orbit: 1, orbitSpeed: 3.6, ripple: 0.7, rippleSpeed: 1.1 },
      permission: { bob: 0, bobSpeed: 0, spin: 0.5, line: 1, fill: 0.16, core: 1, halo: 0.35, orbit: 0.9, orbitSpeed: 0.7, ripple: 0.9, rippleSpeed: 1.4 },
    }[st];
    let pulse = 1;
    if (st === 'thinking') pulse = 0.65 + 0.35 * Math.sin(t * 4 + p);
    if (st === 'permission') pulse = Math.sin(t * 8) > 0 ? 1 : 0.35;

    const size = v.size;
    let y = 2.5 + Math.sin(t * P.bobSpeed + p) * P.bob;
    if (st === 'permission') y += Math.abs(Math.sin(t * 4 + p)) * 0.45;
    const damp = (cur, goal, l = 10) => THREE.MathUtils.damp(cur, goal, l, dt);

    v.body.position.y = damp(v.body.position.y, y);
    v.body.scale.setScalar(damp(v.body.scale.x, size * 1.85, 6));
    v.body.rotation.y += P.spin * dt;
    v.body.rotation.x = Math.sin(t * 0.5 + p) * 0.12;
    v.lines.material.opacity = damp(v.lines.material.opacity, P.line * (0.75 + 0.25 * pulse), 12);
    v.fill.material.opacity = damp(v.fill.material.opacity, P.fill * pulse, 12);

    v.core.position.y = v.body.position.y;
    v.core.material.opacity = damp(v.core.material.opacity, P.core * pulse, 12);
    v.core.scale.setScalar(0.32 * size * (0.85 + 0.15 * pulse));
    v.halo.position.y = v.body.position.y;
    v.halo.material.opacity = damp(v.halo.material.opacity, P.halo * pulse, 12);
    v.halo.scale.setScalar((st === 'permission' ? 4.2 : 3.4) * size);

    // 軌道を回る光の粒
    v.orbitAngle += P.orbitSpeed * dt;
    v.orbit.position.y = v.body.position.y;
    v.orbit.scale.setScalar(2.05 * size);
    v.orbit.rotation.x = 0.38 + Math.sin(t * 0.6 + p) * 0.08;
    v.orbit.rotation.z = 0.18;
    v.orbitLine.material.opacity = damp(v.orbitLine.material.opacity, P.orbit * 0.6, 8);
    v.dots.forEach((dot, i) => {
      const a = v.orbitAngle + (i / v.dots.length) * Math.PI * 2;
      dot.position.set(Math.cos(a), 0, Math.sin(a));
      dot.material.opacity = damp(dot.material.opacity, P.orbit * 0.85, 8);
    });

    // 足元の波紋（動いているときは外へ広がる）
    v.ripples.forEach((r, i) => {
      if (P.rippleSpeed > 0) {
        const phase = (t * P.rippleSpeed + i / v.ripples.length) % 1;
        r.scale.setScalar((1 + phase * 2.2) * size);
        r.material.opacity = (1 - phase) * P.ripple;
      } else {
        r.scale.setScalar((1.3 + i * 0.4) * size);
        r.material.opacity = damp(r.material.opacity, i === 0 ? P.ripple : P.ripple * 0.4, 6);
      }
    });

    // 床から本体へ伸びる光の柱
    const beamTop = v.body.position.y - 1.2 * size;
    v.beam.scale.y = Math.max(beamTop, 0.01);
    v.beam.position.y = v.beam.scale.y / 2;
    v.beam.material.opacity = 0.12 + P.halo * 0.35 * pulse;

    const info = sessionDetail(s);
    const short = info.length > 28 ? info.slice(0, 28) + '…' : info;
    const html = `<b style="color:${STATUS[st].color}">${STATUS[st].label}</b>${short ? ` <span>${escapeHtml(short)}</span>` : ''}`;
    if (v.labelHtml !== html) {
      v.label.innerHTML = html;
      v.labelHtml = html;
    }
    placeLabel(v.label, tmpVec.copy(v.group.position).add({ x: 0, y: 0.55, z: 0 }), v.scale > 0.5);
  }

  // カメラの自動移動
  if (cameraGoal) {
    const a = 1 - Math.pow(0.02, dt);
    controls.target.lerp(cameraGoal.target, a);
    const dir = tmpVec.copy(camera.position).sub(controls.target);
    const d = THREE.MathUtils.lerp(dir.length(), cameraGoal.distance, a);
    camera.position.copy(controls.target).add(dir.setLength(d));
    if (controls.target.distanceTo(cameraGoal.target) < 0.01 && Math.abs(d - cameraGoal.distance) < 0.05) cameraGoal = null;
  }

  controls.update();
  composer.render();
  requestAnimationFrame(animate);
}

window.addEventListener('resize', () => {
  camera.aspect = container.clientWidth / container.clientHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(container.clientWidth, container.clientHeight);
  composer.setSize(container.clientWidth, container.clientHeight);
});

requestAnimationFrame(animate);

// ---------------------------------------------------------------------------
// デモ（ブラウザで直接開いたとき、または ?demo を付けたとき）
// ---------------------------------------------------------------------------
if (!isApp || new URLSearchParams(location.search).has('demo')) startDemo();

function startDemo() {
  const root = '/Users/demo/projects';
  const demo = [
    { id: 'd1', cwd: `${root}/web-shop`, prompt: 'カート画面の合計金額がずれるバグを直して' },
    { id: 'd2', cwd: `${root}/web-shop/.claude/worktrees/checkout-ui`, prompt: '決済画面のレイアウトを整えて' },
    { id: 'd3', cwd: `${root}/docker-infra`, prompt: '本番用の compose ファイルを整理して' },
    { id: 'd4', cwd: `${root}/football-stats`, prompt: '選手の成績グラフを追加して' },
    { id: 'd5', cwd: `${root}/ai-agent`, prompt: 'テストが落ちている原因を調べて' },
    { id: 'd6', cwd: `${root}/ai-agent`, prompt: 'プロンプトを改善して' },
    { id: 'd7', cwd: `${root}/music-studio`, prompt: '波形表示を滑らかにして' },
    { id: 'd8', cwd: `${root}/sqlite-backup`, prompt: 'バックアップの世代管理を追加' },
  ];
  const tools = [
    ['Read', 'src/cart/total.ts'],
    ['Grep', 'calcTotal'],
    ['Edit', 'src/cart/total.ts'],
    ['Bash', 'npm test'],
    ['Write', 'src/routes/orders.ts'],
    ['Glob', '**/*.swift'],
  ];
  const script = (d) => {
    const steps = [{ event: 'UserPromptSubmit', prompt: d.prompt }];
    const n = 2 + Math.floor(Math.random() * 4);
    for (let i = 0; i < n; i++) {
      const [tool, target] = tools[Math.floor(Math.random() * tools.length)];
      steps.push({ event: 'PreToolUse', tool_name: tool, target: `${d.cwd}/${target}` });
      if (tool === 'Bash' && Math.random() < 0.6) {
        steps.push({ event: 'Notification', message: `Claude needs your permission to use ${tool}`, hold: 3 });
      }
      steps.push({ event: 'PostToolUse' });
    }
    steps.push({ event: 'Stop', hold: 4 });
    return steps;
  };
  const state = demo.map((d) => ({ d, steps: [], wait: Math.random() * 3 }));
  demo.forEach((d) => applyEvent({ event: 'SessionStart', session_id: d.id, cwd: d.cwd }));
  setInterval(() => {
    for (const st of state) {
      st.wait -= 0.5;
      if (st.wait > 0) continue;
      if (!st.steps.length) st.steps = script(st.d);
      const step = st.steps.shift();
      applyEvent({ ...step, session_id: st.d.id, cwd: st.d.cwd, ts: Date.now() });
      st.wait = step.hold ?? 0.8 + Math.random() * 1.5;
    }
  }, 500);
}
