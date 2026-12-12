import * as THREE from 'three';

// フォルダ名から「なんとなく」それらしい幾何モチーフを選び、ワイヤーフレームの形状を作る。

/** キーワード → モチーフ。上にあるものほど優先。4 文字以上のキーワードは部分一致（foolball → ball）。 */
const RULES = [
  [['ai', 'agent', 'bot', 'llm', 'gpt', 'claude', 'brain', 'mind', 'tool', 'assistant'], 'octa'],
  [['ball', 'foot', 'soccer', 'league', 'sport', 'game', 'play', 'career', 'team', 'match'], 'dodeca'],
  [['web', 'site', 'serve', 'server', 'api', 'http', 'net', 'cloud', 'globe', 'locale', 'i18n', 'lang', 'world', 'map', 'geo', 'earth'], 'globe'],
  [['docker', 'container', 'kit', 'box', 'pack', 'package', 'module', 'block', 'cube', 'infra', 'deploy'], 'cube'],
  [['data', 'db', 'sql', 'sqlite', 'store', 'storage', 'cache', 'log', 'logs', 'backup'], 'cylinder'],
  [['doc', 'docs', 'note', 'notes', 'memo', 'wiki', 'book', 'blog', 'text', 'subtitle', 'subtitles', 'caption', 'write'], 'prism'],
  [['ios', 'android', 'mobile', 'phone', 'appli', 'swift', 'kotlin', 'watch', 'term', 'cli', 'shell', 'cmd', 'console', 'script'], 'hexprism'],
  [['muse', 'music', 'audio', 'sound', 'art', 'design', 'creative', 'draw', 'paint', 'idea', 'loop', 'ring', 'cycle'], 'torus'],
  [['test', 'tests', 'spec', 'qa', 'check', 'lint', 'bench', 'peak', 'goal'], 'pyramid'],
  [['math', 'calc', 'algo', 'graph', 'chart', 'stat', 'stats', 'analytics', 'model', 'ml'], 'icosa'],
];
const FALLBACK = ['octa', 'dodeca', 'icosa', 'torus', 'pyramid', 'hexprism', 'cube', 'globe', 'prism', 'cylinder'];

function tokens(name) {
  return name
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function hash(s) {
  let h = 2166136261;
  for (const c of s) h = Math.imul(h ^ c.codePointAt(0), 16777619);
  return h >>> 0;
}

/** フォルダ名（例: "foolball-career"）からモチーフ名を選ぶ */
export function pickMotif(name) {
  const words = tokens(name).filter((w) => w !== 'my' && w !== 'the');
  for (const [keys, motif] of RULES) {
    for (const w of words) {
      if (keys.some((k) => w === k || (k.length >= 4 && w.includes(k)))) return motif;
    }
  }
  return FALLBACK[hash(name) % FALLBACK.length];
}

// ---------------------------------------------------------------------------
// 形状（線 = 発光するワイヤー、面 = うっすら透ける中身・クリック判定用）
// 大きさは半径 0.6 前後にそろえる
// ---------------------------------------------------------------------------

/** 折れ線の配列 → LineSegments 用のジオメトリ */
function polylines(lines) {
  const pos = [];
  for (const pts of lines) {
    for (let i = 0; i < pts.length - 1; i++) pos.push(...pts[i], ...pts[i + 1]);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  return g;
}

function edges(geo, threshold = 1) {
  return new THREE.EdgesGeometry(geo, threshold);
}

/** 各面に格子の入った立方体（画像の左手前のような箱） */
function gridCube(size = 0.95, div = 3) {
  const h = size / 2;
  const lines = [];
  for (let i = 0; i <= div; i++) {
    const a = -h + (size * i) / div;
    // 各軸に垂直な 2 面 × 2 方向
    for (const s of [-h, h]) {
      lines.push([[a, -h, s], [a, h, s]], [[-h, a, s], [h, a, s]]);
      lines.push([[s, a, -h], [s, a, h]], [[s, -h, a], [s, h, a]]);
      lines.push([[a, s, -h], [a, s, h]], [[-h, s, a], [h, s, a]]);
    }
  }
  return polylines(lines);
}

/** 経線と緯線の地球儀 */
function globeLines(r = 0.62, meridians = 10, parallels = 6, seg = 48) {
  const lines = [];
  for (let m = 0; m < meridians; m++) {
    const lon = (m / meridians) * Math.PI;
    const pts = [];
    for (let i = 0; i <= seg; i++) {
      const a = (i / seg) * Math.PI * 2;
      pts.push([r * Math.cos(a) * Math.cos(lon), r * Math.sin(a), r * Math.cos(a) * Math.sin(lon)]);
    }
    lines.push(pts);
  }
  for (let p = 1; p < parallels; p++) {
    const lat = -Math.PI / 2 + (p / parallels) * Math.PI;
    const pts = [];
    for (let i = 0; i <= seg; i++) {
      const a = (i / seg) * Math.PI * 2;
      pts.push([r * Math.cos(lat) * Math.cos(a), r * Math.sin(lat), r * Math.cos(lat) * Math.sin(a)]);
    }
    lines.push(pts);
  }
  return polylines(lines);
}

/** 管の断面の輪 ＋ 長手方向の線でできたドーナツ（縦に立てる） */
function torusLines(R = 0.48, r = 0.17, rings = 22, longs = 6, seg = 24) {
  const point = (u, v) => [(R + r * Math.cos(v)) * Math.cos(u), (R + r * Math.cos(v)) * Math.sin(u), r * Math.sin(v)];
  const lines = [];
  for (let i = 0; i < rings; i++) {
    const u = (i / rings) * Math.PI * 2;
    lines.push(Array.from({ length: seg + 1 }, (_, k) => point(u, (k / seg) * Math.PI * 2)));
  }
  for (let j = 0; j < longs; j++) {
    const v = (j / longs) * Math.PI * 2;
    lines.push(Array.from({ length: seg * 2 + 1 }, (_, k) => point((k / (seg * 2)) * Math.PI * 2, v)));
  }
  return polylines(lines);
}

/** 縦長の八面体（画像中央のクリスタル） */
function tallOcta() {
  const g = new THREE.OctahedronGeometry(0.55);
  g.scale(1, 1.45, 1);
  return g;
}

/** 横倒しの三角柱 */
function lyingPrism() {
  const g = new THREE.CylinderGeometry(0.4, 0.4, 1.25, 3, 1);
  g.rotateZ(Math.PI / 2);
  return g;
}

const BUILDERS = {
  octa: () => {
    const fill = tallOcta();
    return { lines: edges(fill), fill };
  },
  dodeca: () => {
    const fill = new THREE.DodecahedronGeometry(0.62);
    return { lines: edges(fill), fill };
  },
  icosa: () => {
    const fill = new THREE.IcosahedronGeometry(0.64);
    return { lines: edges(fill), fill };
  },
  globe: () => ({ lines: globeLines(), fill: new THREE.SphereGeometry(0.6, 24, 16) }),
  cube: () => ({ lines: gridCube(), fill: new THREE.BoxGeometry(0.95, 0.95, 0.95) }),
  cylinder: () => {
    const fill = new THREE.CylinderGeometry(0.5, 0.5, 0.85, 14, 1);
    const ring = (y) => Array.from({ length: 49 }, (_, i) => [0.5 * Math.cos((i / 48) * Math.PI * 2), y, 0.5 * Math.sin((i / 48) * Math.PI * 2)]);
    const g = edges(fill);
    // データベースらしく中段にも輪を足す
    const mid = polylines([ring(-0.14), ring(0.14)]);
    return { lines: mergeLines(g, mid), fill };
  },
  prism: () => {
    const fill = lyingPrism();
    return { lines: edges(fill), fill };
  },
  hexprism: () => {
    const fill = new THREE.CylinderGeometry(0.46, 0.46, 1.05, 6, 1);
    return { lines: edges(fill), fill };
  },
  torus: () => ({ lines: torusLines(), fill: new THREE.TorusGeometry(0.48, 0.17, 12, 32) }),
  pyramid: () => {
    const fill = new THREE.ConeGeometry(0.66, 1.0, 4, 1);
    fill.rotateY(Math.PI / 4);
    return { lines: edges(fill), fill };
  },
};

function mergeLines(a, b) {
  const pa = a.getAttribute('position').array;
  const pb = b.getAttribute('position').array;
  const g = new THREE.BufferGeometry();
  const arr = new Float32Array(pa.length + pb.length);
  arr.set(pa, 0);
  arr.set(pb, pa.length);
  g.setAttribute('position', new THREE.BufferAttribute(arr, 3));
  return g;
}

const cache = new Map();
/** モチーフの形状（共有。dispose しないこと） */
export function motifGeometry(motif) {
  if (!cache.has(motif)) cache.set(motif, (BUILDERS[motif] || BUILDERS.octa)());
  return cache.get(motif);
}

export const MOTIF_NAMES = Object.keys(BUILDERS);
