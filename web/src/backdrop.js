import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';

// ホログラム調の背景（青いグリッド・遠くのワイヤーフレームの山並み・漂う光の粒）と発光（ブルーム）

export const BG = '#030a1f';

/** 宇宙モードの背景。表示モードの切り替えで出し入れできるよう、まとめた Group と空・霧を返す */
export function buildBackdrop() {
  const scene = new THREE.Group();

  // 床のグリッド（太線 ＋ 細線）
  const major = new THREE.GridHelper(240, 60, '#2f6bff', '#2f6bff');
  major.material.transparent = true;
  major.material.opacity = 0.32;
  const minor = new THREE.GridHelper(240, 240, '#1a3f9e', '#1a3f9e');
  minor.material.transparent = true;
  minor.material.opacity = 0.16;
  minor.position.y = -0.005;
  scene.add(major, minor);

  // 床の下からのにじみ（中央ほど明るい）
  const glowTex = radialTexture('rgba(30,90,255,0.10)', 'rgba(30,90,255,0)');
  const floorGlow = new THREE.Mesh(
    new THREE.PlaneGeometry(90, 90),
    new THREE.MeshBasicMaterial({ map: glowTex, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }),
  );
  floorGlow.rotation.x = -Math.PI / 2;
  floorGlow.position.y = -0.02;
  scene.add(floorGlow);

  scene.add(mountainRing(), dust());
  return { group: scene, background: new THREE.Color(BG), fog: new THREE.FogExp2(BG, 0.012) };
}

/** シーンを囲む、ワイヤーフレームの山並み */
function mountainRing(radius = 95, around = 180, rows = 9) {
  const height = (a, row) => {
    const n =
      Math.sin(a * 3 + 1.3) * 0.5 +
      Math.sin(a * 7 + 0.4) * 0.3 +
      Math.sin(a * 13 + 2.1) * 0.15 +
      Math.sin(a * 23) * 0.07;
    const peak = Math.max(0, n + 0.25) * 22;
    return peak * Math.sin((row / rows) * Math.PI * 0.5);
  };
  const point = (i, row) => {
    const a = (i / around) * Math.PI * 2;
    const r = radius + (rows - row) * 3.5;
    return [Math.cos(a) * r, height(a, row), Math.sin(a) * r];
  };
  const pos = [];
  for (let row = 0; row <= rows; row++) {
    for (let i = 0; i < around; i++) {
      pos.push(...point(i, row), ...point(i + 1, row));
      if (row < rows) pos.push(...point(i, row), ...point(i, row + 1));
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  return new THREE.LineSegments(
    g,
    new THREE.LineBasicMaterial({ color: '#2a63ff', transparent: true, opacity: 0.38, fog: false }),
  );
}

/** ゆっくり漂う光の粒 */
function dust(count = 500) {
  const pos = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    const r = 6 + Math.random() * 60;
    const a = Math.random() * Math.PI * 2;
    pos.set([Math.cos(a) * r, 0.5 + Math.random() * 18, Math.sin(a) * r], i * 3);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  const points = new THREE.Points(
    g,
    new THREE.PointsMaterial({
      color: '#6ea8ff',
      size: 0.09,
      transparent: true,
      opacity: 0.7,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    }),
  );
  points.onBeforeRender = () => {
    points.rotation.y += 0.0004;
  };
  return points;
}

export function radialTexture(inner, outer, size = 128) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  grad.addColorStop(0, inner);
  grad.addColorStop(1, outer);
  g.fillStyle = grad;
  g.fillRect(0, 0, size, size);
  return new THREE.CanvasTexture(c);
}

/** 後処理：宇宙モードの発光（ブルーム）と、広場モードの絵肌（周辺減光・キャンバス目・粒子） */
export function createComposer(renderer, scene, camera, width, height) {
  const composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(scene, camera));
  const bloom = new UnrealBloomPass(new THREE.Vector2(width, height), 0.85, 0.5, 0.32);
  composer.addPass(bloom);
  const paint = new ShaderPass(PAINT_SHADER);
  paint.enabled = false;
  composer.addPass(paint);
  composer.addPass(new OutputPass());
  composer.setSize(width, height);
  return { composer, bloom, paint };
}

const PAINT_SHADER = {
  uniforms: { tDiffuse: { value: null } },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    varying vec2 vUv;
    float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
    void main() {
      vec4 c = texture2D(tDiffuse, vUv);
      vec2 px = gl_FragCoord.xy;
      // キャンバスの織り目と、動かない絵の具の粒
      float weave = sin(px.x * 1.9) * sin(px.y * 1.9) * 0.035;
      float grain = (hash(floor(px * 0.5)) - 0.5) * 0.09;
      c.rgb *= 1.0 + weave + grain;
      // 周辺減光（少し暖色に沈める）
      vec2 d = vUv - 0.5;
      float vig = smoothstep(0.95, 0.3, length(d * vec2(1.0, 1.15)));
      c.rgb *= mix(vec3(0.55, 0.45, 0.36), vec3(1.0), vig);
      gl_FragColor = c;
    }`,
};
