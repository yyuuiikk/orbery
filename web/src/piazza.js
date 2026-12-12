import * as THREE from 'three';

// 広場モードの背景：デ・キリコの形而上絵画のような、午後の広場。
// 緑から黄土色へ沈む空、夕方の低い太陽が落とす長い影、遠近の歪んだアーケード、
// 地平線の汽車と赤い塔、台座の彫像。シーンの中身（台座・モチーフ）は main.js 側で切り替える。

const SKY_TOP = '#173a33';
const SKY_MID = '#3f7d66';
const SKY_LOW = '#c9cf86';
const HORIZON = '#efd59a';

/** 太陽の向き（左奥から、高度およそ 35°）。影は右手前へ長く伸びる */
export const SUN_DIR = new THREE.Vector3(-1, 0.8, -0.55).normalize();

const lambert = (color) => new THREE.MeshLambertMaterial({ color });

export function buildPiazza() {
  const group = new THREE.Group();

  const sun = new THREE.DirectionalLight('#ffe2b0', 3.4);
  sun.position.copy(SUN_DIR).multiplyScalar(140);
  sun.castShadow = true;
  sun.shadow.mapSize.set(4096, 4096);
  const sc = sun.shadow.camera;
  sc.left = sc.bottom = -95;
  sc.right = sc.top = 95;
  sc.near = 10;
  sc.far = 320;
  sun.shadow.bias = -0.0004;
  sun.shadow.normalBias = 0.04;
  group.add(sun, sun.target);
  // 影の色：空の緑と地面の茶色を少しだけ
  group.add(new THREE.HemisphereLight('#7fa391', '#5a361c', 0.75));

  group.add(sky(), ground());

  // 左：日陰になったアーケード（中央に向いて奥へ伸びる）
  const left = arcade({ arches: 14, archW: 4, pierW: 1.6, archH: 7.2, height: 11, color: '#d9b77e' });
  left.rotation.y = Math.PI / 2;
  left.position.set(-36, 0, 34);
  // 右：日の当たる低いアーケード（わずかに角度をずらして遠近を狂わせる）
  const right = arcade({ arches: 10, archW: 3.4, pierW: 2.2, archH: 6, height: 8.5, color: '#ecd3a0' });
  right.rotation.y = -Math.PI / 2 + 0.09;
  right.position.set(38, 0, -66);
  // 左奥の窓の少ない建物
  const block = plainBlock(16, 14, 10, '#c9935d');
  block.position.set(-30, 0, -62);
  block.rotation.y = 0.25;

  const t = tower();
  t.position.set(22, 0, -78);
  const chimney = new THREE.Mesh(new THREE.CylinderGeometry(0.9, 1.5, 30, 20), lambert('#9a4a2f'));
  chimney.position.set(-46, 15, -128);

  const s = statue();
  s.position.set(-23, 0, -30);
  s.rotation.y = 0.5;

  const figures = new THREE.Group();
  figures.add(figure(0), figure(1));
  figures.position.set(-5, 0, -44);

  group.add(left, right, block, t, chimney, s, figures, horizonWall(), train());

  group.traverse((o) => {
    if (o.isMesh && !o.userData.noShadow) {
      o.castShadow = true;
      o.receiveShadow = true;
    }
  });

  return {
    group,
    background: new THREE.Color(HORIZON),
    fog: new THREE.Fog(HORIZON, 110, 360),
  };
}

/** カメラを包む空の球（上が深い緑、地平線は黄色く光る） */
function sky() {
  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    depthTest: false,
    fog: false,
    uniforms: {
      top: { value: new THREE.Color(SKY_TOP) },
      mid: { value: new THREE.Color(SKY_MID) },
      low: { value: new THREE.Color(SKY_LOW) },
      horizon: { value: new THREE.Color(HORIZON) },
      sunDir: { value: SUN_DIR },
    },
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      uniform vec3 top, mid, low, horizon, sunDir;
      varying vec3 vDir;
      void main() {
        float h = max(vDir.y, 0.0);
        vec3 c = mix(horizon, low, smoothstep(0.0, 0.05, h));
        c = mix(c, mid, smoothstep(0.04, 0.2, h));
        c = mix(c, top, smoothstep(0.18, 0.65, h));
        // 太陽の側だけ地平線が少し明るい
        float s = max(dot(normalize(vec3(vDir.x, 0.0, vDir.z)), normalize(vec3(sunDir.x, 0.0, sunDir.z))), 0.0);
        c += vec3(0.25, 0.16, 0.04) * pow(s, 6.0) * (1.0 - smoothstep(0.0, 0.25, h));
        gl_FragColor = vec4(c, 1.0);
      }`,
  });
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(320, 48, 24), mat);
  mesh.renderOrder = -10;
  mesh.frustumCulled = false;
  mesh.userData.noShadow = true;
  mesh.onBeforeRender = (_r, _s, camera) => mesh.position.copy(camera.position);
  return mesh;
}

/** 日に焼けた広場の床（塗りむらのある黄土色） */
function ground() {
  const size = 512;
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d');
  g.fillStyle = '#d29a5c';
  g.fillRect(0, 0, size, size);
  // 柔らかい塗りむら（端でつながるよう 9 か所に描く）
  for (let i = 0; i < 260; i++) {
    const x = Math.random() * size;
    const y = Math.random() * size;
    const r = 10 + Math.random() * 60;
    const tone = Math.random() < 0.5 ? '232,178,112' : '160,98,52';
    const a = Math.random() * 0.07;
    for (const dx of [-size, 0, size]) {
      for (const dy of [-size, 0, size]) {
        const grad = g.createRadialGradient(x + dx, y + dy, 0, x + dx, y + dy, r);
        grad.addColorStop(0, `rgba(${tone},${a})`);
        grad.addColorStop(1, `rgba(${tone},0)`);
        g.fillStyle = grad;
        g.fillRect(x + dx - r, y + dy - r, r * 2, r * 2);
      }
    }
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(18, 18);
  tex.anisotropy = 8;
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(720, 720), new THREE.MeshLambertMaterial({ map: tex }));
  mesh.rotation.x = -Math.PI / 2;
  mesh.position.y = -0.02;
  mesh.receiveShadow = true;
  mesh.userData.noShadow = true;
  return mesh;
}

/**
 * 正面に半円アーチが並ぶ建物。手前の面が z=0、x=0 から +x へ伸びる。
 * アーチの奥（柱廊）は暗い壁で、深い影のように見せる。
 */
function arcade({ arches, archW, pierW, archH, height, color, porch = 4, back = 6 }) {
  const W = arches * (archW + pierW) + pierW;
  const r = archW / 2;
  const spring = archH - r;
  const shape = new THREE.Shape();
  shape.moveTo(0, 0);
  for (let i = 0; i < arches; i++) {
    const x0 = pierW + i * (archW + pierW);
    shape.lineTo(x0, 0);
    shape.lineTo(x0, spring);
    shape.absarc(x0 + r, spring, r, Math.PI, 0, true);
    shape.lineTo(x0 + archW, 0);
  }
  shape.lineTo(W, 0);
  shape.lineTo(W, height);
  shape.lineTo(0, height);
  shape.closePath();

  const wall = lambert(color);
  const dark = lambert('#3a2618');
  const g = new THREE.Group();

  const facadeGeo = new THREE.ExtrudeGeometry(shape, { depth: 1, bevelEnabled: false, curveSegments: 14 });
  facadeGeo.translate(0, 0, -1);
  g.add(new THREE.Mesh(facadeGeo, wall));

  const box = (w, h, d, x, y, z, m) => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), m);
    mesh.position.set(x, y, z);
    g.add(mesh);
    return mesh;
  };
  const top = archH + 0.4;
  // 柱廊の奥の壁と天井（暗い）
  box(W, top, 0.4, W / 2, top / 2, -1 - porch, dark);
  box(W, 0.4, porch, W / 2, top - 0.2, -1 - porch / 2, dark);
  // 柱廊の上の階と、奥の棟
  box(W, height - top, porch, W / 2, top + (height - top) / 2, -1 - porch / 2, wall);
  box(W, height, back, W / 2, height / 2, -1 - porch - back / 2, wall);
  // 軒の張り出し
  box(W + 0.8, 0.55, 1 + porch + back + 0.6, W / 2, height + 0.27, -(1 + porch + back) / 2 + 0.3, lambert('#e8cf9c'));
  // 上の階の小さな窓
  if (height - top > 2.6) {
    const wy = top + (height - top) / 2;
    for (let i = 0; i < arches; i++) {
      const cx = pierW + i * (archW + pierW) + r;
      box(archW * 0.32, (height - top) * 0.45, 0.1, cx, wy, 0.04, dark);
    }
  }
  return g;
}

function plainBlock(w, h, d, color) {
  const g = new THREE.Group();
  const body = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), lambert(color));
  body.position.y = h / 2;
  g.add(body);
  const dark = lambert('#3a2618');
  // 正面（+z）に縦長の暗い窓を数個だけ
  for (let i = 0; i < 4; i++) {
    const win = new THREE.Mesh(new THREE.BoxGeometry(1.1, 2.6, 0.1), dark);
    win.position.set(-w / 2 + 2.5 + i * ((w - 5) / 3), h * 0.62, d / 2 + 0.05);
    g.add(win);
  }
  const door = new THREE.Mesh(new THREE.BoxGeometry(2.4, 4.2, 0.1), dark);
  door.position.set(w * 0.18, 2.1, d / 2 + 0.05);
  g.add(door);
  return g;
}

/** 列柱を二段重ねた赤い塔と、てっぺんの旗 */
function tower() {
  const g = new THREE.Group();
  const brick = lambert('#b5553a');
  const stone = lambert('#e6d2a8');
  const dark = lambert('#4a2418');
  const cyl = (rt, rb, h, y, m, seg = 40) => {
    const mesh = new THREE.Mesh(new THREE.CylinderGeometry(rt, rb, h, seg), m);
    mesh.position.y = y;
    g.add(mesh);
  };
  const colonnade = (radius, h, y, n) => {
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      const col = new THREE.Mesh(new THREE.CylinderGeometry(0.17, 0.2, h, 10), stone);
      col.position.set(Math.cos(a) * radius, y, Math.sin(a) * radius);
      g.add(col);
    }
  };
  cyl(3.2, 3.5, 13, 6.5, brick);
  cyl(3.8, 3.8, 0.45, 13.2, stone);
  cyl(2.3, 2.3, 3.2, 15, dark);
  colonnade(3.2, 3.2, 15, 16);
  cyl(3.8, 3.8, 0.45, 16.8, stone);
  cyl(2.7, 2.9, 4.2, 19.1, brick);
  cyl(3.1, 3.1, 0.4, 21.4, stone);
  cyl(1.7, 1.7, 2.4, 22.8, dark);
  colonnade(2.4, 2.4, 22.8, 12);
  cyl(3.1, 3.1, 0.4, 24.2, stone);
  for (const [x, color] of [[-1, '#2f6b4a'], [1.1, '#c23b2b']]) {
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 4, 6), dark);
    pole.position.set(x, 26.4, 0.4);
    const flagShape = new THREE.Shape();
    flagShape.moveTo(0, 0);
    flagShape.lineTo(2.4, -0.45);
    flagShape.lineTo(0, -0.9);
    const flag = new THREE.Mesh(new THREE.ShapeGeometry(flagShape), new THREE.MeshLambertMaterial({ color, side: THREE.DoubleSide }));
    flag.position.set(x, 28.3, 0.4);
    flag.rotation.y = -0.5;
    g.add(pole, flag);
  }
  return g;
}

/** 高い台座に立つ、背を向けた白い像 */
function statue() {
  const g = new THREE.Group();
  const marble = lambert('#ece5d6');
  const stone = lambert('#dccaa5');
  const part = (geo, m, x, y, z = 0) => {
    const mesh = new THREE.Mesh(geo, m);
    mesh.position.set(x, y, z);
    g.add(mesh);
    return mesh;
  };
  part(new THREE.BoxGeometry(2.6, 0.5, 2.6), stone, 0, 0.25);
  part(new THREE.BoxGeometry(2, 4.2, 2), stone, 0, 2.6);
  part(new THREE.BoxGeometry(2.5, 0.4, 2.5), stone, 0, 4.9);
  // 衣をまとった胴と頭、片腕
  part(new THREE.CylinderGeometry(0.5, 0.85, 3.2, 18), marble, 0, 6.7);
  part(new THREE.SphereGeometry(0.55, 18, 14), marble, 0, 8.7).scale.set(0.95, 1.05, 0.95);
  part(new THREE.SphereGeometry(0.62, 16, 10), marble, 0, 8.0).scale.set(1.25, 0.45, 0.9);
  const arm = part(new THREE.CapsuleGeometry(0.2, 1.6, 4, 10), marble, 0.75, 7.3);
  arm.rotation.z = 0.35;
  return g;
}

/** 遠くに立つ小さな人影（長い影を落とす） */
function figure(i) {
  const g = new THREE.Group();
  const m = lambert('#2a201a');
  const body = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.32, 1.5, 10), m);
  body.position.y = 0.75;
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.18, 10, 8), m);
  head.position.y = 1.65;
  g.add(body, head);
  g.position.set(i * 1.3, 0, i * 0.6);
  g.scale.setScalar(i ? 0.92 : 1);
  return g;
}

/** 地平線の低い煉瓦塀 */
function horizonWall() {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(300, 2.6, 1.2), lambert('#a9683a'));
  mesh.position.set(0, 1.3, -98);
  return mesh;
}

/** 塀の向こうを走る（止まった）汽車と、白い煙 */
function train() {
  const g = new THREE.Group();
  const iron = lambert('#2c2622');
  const add = (geo, x, y, z = 0, rot) => {
    const mesh = new THREE.Mesh(geo, iron);
    mesh.position.set(x, y, z);
    if (rot) mesh.rotation.z = rot;
    g.add(mesh);
  };
  add(new THREE.CylinderGeometry(0.85, 0.85, 3.6, 16), 0, 2.4, 0, Math.PI / 2);
  add(new THREE.BoxGeometry(1.8, 3.2, 1.9), 2.5, 2.6);
  add(new THREE.CylinderGeometry(0.28, 0.2, 1.2, 10), -1.2, 3.7);
  for (let i = 0; i < 4; i++) add(new THREE.BoxGeometry(4, 2.4, 1.9), 6 + i * 4.6, 2.2);
  const smoke = lambert('#f1ebde');
  [
    [-1.3, 4.7, 0.55],
    [-0.4, 5.6, 0.8],
    [0.9, 6.3, 1.05],
    [2.6, 6.8, 1.25],
    [4.6, 7.0, 1.4],
  ].forEach(([x, y, r]) => {
    const puff = new THREE.Mesh(new THREE.SphereGeometry(r, 14, 10), smoke);
    puff.position.set(x, y, 0);
    g.add(puff);
  });
  g.position.set(-18, 0, -102);
  return g;
}
