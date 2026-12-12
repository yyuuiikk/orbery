import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { createChat } from './chat.js';
import { pickMotif, motifGeometry } from './motifs.js';
import { buildBackdrop, createComposer, radialTexture } from './backdrop.js';
import { buildPiazza } from './piazza.js';
import {
  STATUS,
  STATUS_ORDER,
  sessions,
  state,
  folderTitle,
  applyEvent,
  applySnapshot,
  refreshStatuses,
} from './state.js';

const nativeBridge = window.webkit?.messageHandlers?.orbery;
const isApp = !!nativeBridge;

// Swift 側から呼ばれる入口
window.orbery = {
  push(events) {
    for (const e of events) {
      if (e.event === 'Snapshot') applySnapshot(e.sessions || []);
      else applyEvent(e);
    }
  },
  setViewMode: (mode) => setViewMode(mode),
};

// ---------------------------------------------------------------------------
// 3D シーン
// ---------------------------------------------------------------------------
const container = document.getElementById('scene');
const labelLayer = document.getElementById('labels');

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(container.clientWidth, container.clientHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;
container.appendChild(renderer.domElement);

const scene = new THREE.Scene();
// 表示モード：space = 宇宙（ホログラム）、piazza = 広場（デ・キリコの形而上絵画風）
const backdrops = { space: buildBackdrop(), piazza: buildPiazza() };
for (const b of Object.values(backdrops)) scene.add(b.group);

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

const { composer, bloom, paint } = createComposer(renderer, scene, camera, container.clientWidth, container.clientHeight);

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
  plinth: new THREE.CylinderGeometry(2.25, 2.4, 0.42, 72),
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
  const m = new THREE.MeshBasicMaterial({
    color,
    transparent: true,
    opacity,
    side: THREE.DoubleSide,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  m.userData.glow = true;
  return m;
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
  s.material.userData.glow = true;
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
  // 広場モードでは、光る円盤の代わりに石の台座を置き、その上に輪と目盛りを載せる
  const plinth = new THREE.Mesh(GEO.plinth, new THREE.MeshLambertMaterial({ color: '#e6d5b0' }));
  plinth.position.y = 0.21;
  plinth.castShadow = plinth.receiveShadow = true;
  const deck = new THREE.Group();
  deck.add(rim, inner, ticks);
  group.add(disc, plinth, deck);
  group.scale.setScalar(0.001);
  scene.add(group);
  const label = makeLabel('folder');
  const motif = pickMotif(folderTitle(cwd).split(' / ')[0]);
  const view = { cwd, group, disc, plinth, deck, rim, ticks, label, motif, target: new THREE.Vector3(), worst: 'idle', removing: false };
  styleFolderView(view);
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
  // 広場モード用：同じ形を、日を受けて影を落とす塗りの立体に
  const solid = new THREE.Mesh(
    geo.fill,
    new THREE.MeshStandardMaterial({
      color: color.clone(),
      emissive: color.clone(),
      emissiveIntensity: 0,
      roughness: 0.82,
      metalness: 0,
      flatShading: true,
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 1,
    }),
  );
  solid.castShadow = solid.receiveShadow = true;
  body.add(fill, solid, lines);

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
    solid,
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
  styleSessionView(view);
  sessionViews.set(s.id, view);
  return view;
}

// ---------------------------------------------------------------------------
// 表示モードの切り替え
// ---------------------------------------------------------------------------
const VIEW_MODES = ['space', 'piazza'];
let viewMode = 'space';
/** 画面に反映済みのモード（起動直後は null） */
let appliedMode = null;
try {
  if (VIEW_MODES.includes(localStorage.getItem('orbery.viewMode'))) viewMode = localStorage.getItem('orbery.viewMode');
} catch {}

/** 光（加算合成）で描いていたものを、明るい背景でも色が見えるよう普通の塗りに */
function setGlowBlending(root) {
  const blending = viewMode === 'piazza' ? THREE.NormalBlending : THREE.AdditiveBlending;
  root.traverse((o) => {
    if (o.material?.userData.glow) o.material.blending = blending;
  });
}

function styleFolderView(f) {
  const piazza = viewMode === 'piazza';
  f.disc.visible = !piazza;
  f.plinth.visible = piazza;
  f.deck.position.y = piazza ? 0.42 : 0;
  setGlowBlending(f.group);
}

function styleSessionView(v) {
  const piazza = viewMode === 'piazza';
  v.fill.visible = !piazza;
  v.solid.visible = piazza;
  v.core.visible = !piazza;
  v.halo.visible = !piazza;
  v.beam.visible = !piazza;
  // 足元の波紋は台座の上に（台座の中に埋もれないように）
  for (const r of v.ripples) r.position.y = piazza ? 0.45 : 0.03;
  setGlowBlending(v.group);
}

function setViewMode(mode) {
  if (!VIEW_MODES.includes(mode)) return;
  viewMode = mode;
  try {
    localStorage.setItem('orbery.viewMode', mode);
  } catch {}
  const b = backdrops[mode];
  for (const [k, v] of Object.entries(backdrops)) v.group.visible = k === mode;
  scene.background = b.background;
  scene.fog = b.fog;
  bloom.enabled = mode === 'space';
  paint.enabled = mode === 'piazza';
  document.body.dataset.view = mode;
  // 広場は地平線と空が見える低い視点、宇宙は見下ろす視点（向きと距離はそのまま）。
  // 起動時の宇宙は、もとの初期位置のままにする
  if (mode !== appliedMode && !(appliedMode === null && mode === 'space')) {
    const offset = camera.position.clone().sub(controls.target);
    const sph = new THREE.Spherical().setFromVector3(offset);
    sph.phi = mode === 'piazza' ? 1.31 : 0.82;
    camera.position.copy(controls.target).add(offset.setFromSpherical(sph));
  }
  appliedMode = mode;
  for (const f of folderViews.values()) styleFolderView(f);
  for (const v of sessionViews.values()) styleSessionView(v);
  for (const btn of document.querySelectorAll('#viewmode button')) btn.classList.toggle('on', btn.dataset.mode === mode);
  nativeBridge?.postMessage({ viewMode: mode });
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

document.getElementById('viewmode').addEventListener('click', (ev) => {
  const btn = ev.target.closest('button[data-mode]');
  if (btn) setViewMode(btn.dataset.mode);
});
setViewMode(viewMode);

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
  state.dirty = true;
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
const tmpColor2 = new THREE.Color();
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
  refreshStatuses();
  if (state.dirty) {
    relayout();
    renderHud();
    state.dirty = false;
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
      state.dirty = true;
      continue;
    }

    v.group.position.copy(v.folder.group.position).add(v.local);
    const st = s.status;
    const color = tmpColor.set(STATUS[st].color);
    const k = 1 - Math.pow(0.02, dt);
    const piazza = viewMode === 'piazza';
    for (const m of [v.fill, v.solid, v.core, v.halo, v.beam, v.orbitLine, ...v.dots, ...v.ripples]) {
      m.material.color.lerp(color, k);
    }
    v.solid.material.emissive.lerp(color, k);
    // 広場モードでは、輪郭線を本体より暗い色にして絵の描線のように
    v.lines.material.color.lerp(piazza ? tmpColor2.copy(color).multiplyScalar(0.32) : color, k);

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
    const glow = { idle: 0, done: 0.06, thinking: 0.16, tool: 0.18, permission: 0.55 }[st] * pulse;
    v.solid.material.emissiveIntensity = damp(v.solid.material.emissiveIntensity, glow, 12);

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
