// r3d.js — live point cloud from the Record3D app (Wi-Fi Streaming).
//
// The phone runs a small server once you press record in Wi-Fi mode. We ask
// it for a WebRTC offer, answer it, and receive one video: the left half is
// depth encoded as hue (0–3 m), the right half is colour. A shader turns each
// pixel back into a point in space.
//
// Needs the Wi-Fi Streaming extension in Record3D, and the phone and this
// computer on the same network. From the published https site, Chrome asks
// once for permission to reach the local network ("Local Network Access");
// requests marked as local are exempt from the usual https-to-http block.

import * as THREE from './lib/three.module.min.js';

const TIMEOUT = 9000;
const wait = (ms) => new Promise((_, no) => setTimeout(() => no(new Error('timeout')), ms));
// tells Chrome this is a device on the local network, not the open internet
const LOCAL = { targetAddressSpace: 'local' };

export async function openR3D(address) {
  const base = (/^https?:\/\//.test(address) ? address : 'http://' + address).replace(/\/+$/, '');
  const pc = new RTCPeerConnection();
  const track = new Promise((ok) => { pc.ontrack = (e) => ok(e.streams[0]); });

  const res = await Promise.race([fetch(base + '/getOffer', LOCAL), wait(TIMEOUT)]);
  if (res.status === 403) { pc.close(); throw new Error('busy'); }
  const offer = await res.json();
  await pc.setRemoteDescription(offer);
  await pc.setLocalDescription(await pc.createAnswer());
  await new Promise((ok) => {                       // the phone wants the full answer at once
    if (pc.iceGatheringState === 'complete') return ok();
    pc.onicecandidate = (e) => { if (!e.candidate) ok(); };
  });
  const body = JSON.stringify({ type: 'answer', data: pc.localDescription.sdp });
  const post = (path) => fetch(base + path, {
    ...LOCAL, method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
  }).then((r) => r.ok).catch(() => false);
  // The demo code posts to /answer; the README calls it /sendAnswer.
  if (!(await post('/answer'))) await post('/sendAnswer');

  const meta = await fetch(base + '/metadata', LOCAL).then((r) => r.json()).catch(() => null);
  const stream = await Promise.race([track, wait(TIMEOUT)]);
  return { pc, stream, meta, close: () => pc.close() };
}

// fx, fy, cx, cy in pixels of the depth half of the current frame. The phone's
// K describes its own capture size, and Wi-Fi streaming rescales on the fly,
// so it is renormalised every frame by assuming a centred principal point.
function intrinsics(meta, w, h) {
  const k = meta && (meta.K || meta.k || meta.intrinsicMatrix);
  if (Array.isArray(k) && k.length === 9) {
    const rowMajor = Math.abs(k[2]) > 1;
    const fx = k[0], fy = k[4];
    const cx = rowMajor ? k[2] : k[6];
    const cy = rowMajor ? k[5] : k[7];
    // the phone states its capture size; fall back to a centred principal point
    const orig = meta.originalSize;
    const s = Array.isArray(orig) && orig[0] ? w / orig[0] : (w / 2) / cx;
    return new THREE.Vector4(fx * s, fy * s, cx * s, cy * s);
  }
  const f = w / (2 * Math.tan(THREE.MathUtils.degToRad(32)));   // a phone-ish field of view
  return new THREE.Vector4(f, f, w / 2, h / 2);
}

// Shared by both looks: read depth back out of the hue, and lift a pixel into space.
const common = /* glsl */ `
  uniform sampler2D map;
  uniform vec4 K;          // fx, fy, cx, cy
  uniform vec2 size;       // depth half, in pixels
  vec3 rgb2hsv(vec3 c) {
    vec4 k = vec4(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);
    vec4 p = mix(vec4(c.bg, k.wz), vec4(c.gb, k.xy), step(c.b, c.g));
    vec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r));
    float d = q.x - min(q.w, q.y);
    float e = 1.0e-10;
    return vec3(abs(q.z + (q.w - q.y) / (6.0 * d + e)), d / (q.x + e), q.x);
  }
  // metres, or -1 where there is no reading (red = beyond 3 m; dull = compression mush)
  float depthAt(vec2 g) {
    vec3 hsv = rgb2hsv(texture2D(map, vec2(g.x * 0.5, g.y)).rgb);
    float d = 3.0 * hsv.x;
    return (d > 0.05 && d < 2.88 && hsv.y > 0.25 && hsv.z > 0.2) ? d : -1.0;
  }
  vec3 lift(vec2 g, float d) {
    float px = g.x * size.x;
    float py = (1.0 - g.y) * size.y;
    return vec3((px - K.z) / K.x * d, -(py - K.w) / K.y * d, -d);
  }`;

// --- dots ---
const vertex = /* glsl */ `
  ${common}
  uniform float pointSize;
  uniform int mode;        // 1 grey by depth · 2 grey by brightness · 3 colour
  attribute vec2 grid;
  varying vec3 vColor;
  varying float vKeep;
  void main() {
    float depth = depthAt(grid);
    vKeep = depth > 0.0 ? 1.0 : 0.0;
    vec3 rgb = texture2D(map, vec2(0.5 + grid.x * 0.5, grid.y)).rgb;
    if (mode == 3) vColor = rgb;
    else if (mode == 2) vColor = vec3(dot(rgb, vec3(0.299, 0.587, 0.114)));
    else vColor = vec3(mix(0.92, 0.28, clamp((depth - 0.4) / 2.4, 0.0, 1.0)));
    vec4 mv = modelViewMatrix * vec4(lift(grid, max(depth, 0.0)), 1.0);
    gl_Position = projectionMatrix * mv;
    gl_PointSize = vKeep > 0.5 ? pointSize / max(-mv.z, 0.1) : 0.0;
  }`;

const fragment = /* glsl */ `
  varying vec3 vColor;
  varying float vKeep;
  void main() {
    if (vKeep < 0.5) discard;
    gl_FragColor = vec4(vColor, 1.0);
  }`;

// --- shaded surface ---------------------------------------------------------
// Two passes at the stream's own resolution, then a mesh finer than the stream.
//   1 clean:   decode depth, smooth it with neighbours at a similar distance
//   2 surface: normal from the cleaned depth (xyz) and the depth itself (w)
//   mesh:      interpolates the surface texture, so the stream's pixels vanish
const quadVertex = /* glsl */ `
  varying vec2 vUv;
  void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;

const cleanFragment = /* glsl */ `
  ${common}
  uniform vec2 texel;      // one stream pixel, in 0..1 of the depth half
  varying vec2 vUv;
  void main() {
    float c = depthAt(vUv);
    if (c < 0.0) { gl_FragColor = vec4(0.0); return; }
    float sum = 0.0, wsum = 0.0, tol = 0.025 + 0.02 * c;
    for (int i = -2; i <= 2; i++) for (int j = -2; j <= 2; j++) {
      float d = depthAt(vUv + vec2(float(i), float(j)) * texel);
      if (d < 0.0 || abs(d - c) > tol) continue;
      float w = exp(-float(i * i + j * j) / 4.5);
      sum += d * w; wsum += w;
    }
    gl_FragColor = vec4(sum / wsum, 1.0, 0.0, 1.0);
  }`;

const surfaceFragmentPass = /* glsl */ `
  uniform sampler2D clean;
  uniform vec4 K;
  uniform vec2 size;
  uniform vec2 texel;
  varying vec2 vUv;
  vec3 lift(vec2 g, float d) {
    float px = g.x * size.x, py = (1.0 - g.y) * size.y;
    return vec3((px - K.z) / K.x * d, -(py - K.w) / K.y * d, -d);
  }
  float at(vec2 g, float fallback) { float d = texture2D(clean, g).r; return d > 0.0 ? d : fallback; }
  void main() {
    float c = texture2D(clean, vUv).r;
    if (c <= 0.0) { gl_FragColor = vec4(0.0); return; }
    vec2 dx = vec2(texel.x * 1.5, 0.0), dy = vec2(0.0, texel.y * 1.5);
    vec3 pr = lift(vUv + dx, at(vUv + dx, c)), pl = lift(vUv - dx, at(vUv - dx, c));
    vec3 pu = lift(vUv + dy, at(vUv + dy, c)), pd = lift(vUv - dy, at(vUv - dy, c));
    gl_FragColor = vec4(normalize(cross(pr - pl, pu - pd)), c);
  }`;

const surfaceVertex = /* glsl */ `
  uniform sampler2D surf;  // xyz normal, w depth (0 = nothing there)
  uniform vec4 K;
  uniform vec2 size;
  attribute vec2 grid;
  varying vec3 vNormal;
  varying vec3 vN0;        // the normal as the phone saw it, before the view is turned
  varying float vDepth;
  varying vec3 vView;
  varying float vKeep;
  vec3 lift(vec2 g, float d) {
    float px = g.x * size.x, py = (1.0 - g.y) * size.y;
    return vec3((px - K.z) / K.x * d, -(py - K.w) / K.y * d, -d);
  }
  void main() {
    // blend the four stream pixels around this vertex by hand, so a missing
    // one can drop the vertex instead of dragging it halfway to the camera
    vec2 t = grid * size - 0.5;
    vec2 i0 = floor(t), f = t - i0;
    vec4 a = texture2D(surf, (i0 + vec2(0.5, 0.5)) / size);
    vec4 b = texture2D(surf, (i0 + vec2(1.5, 0.5)) / size);
    vec4 c = texture2D(surf, (i0 + vec2(0.5, 1.5)) / size);
    vec4 d = texture2D(surf, (i0 + vec2(1.5, 1.5)) / size);
    vec4 s = mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
    float lo = min(min(a.w, b.w), min(c.w, d.w)), hi = max(max(a.w, b.w), max(c.w, d.w));
    // all four present, and no step between them: one surface, not an edge
    vKeep = (lo > 0.0 && hi - lo < 0.03 + 0.03 * hi) ? 1.0 : 0.0;
    vNormal = normalMatrix * normalize(s.xyz);
    vN0 = normalize(s.xyz);
    vDepth = s.w;
    vec4 mv = modelViewMatrix * vec4(lift(grid, s.w), 1.0);
    vView = -mv.xyz;
    gl_Position = projectionMatrix * mv;
  }`;

const surfaceFragment = /* glsl */ `
  uniform int look;        // 0 grey · 1 coloured by depth · 2 coloured by orientation, like segmentation
  uniform float quant[17]; // depth at every 1/16 of the picture, nearest to farthest
  // Turbo: a wide, even spectrum, so a few centimetres still read as a change of colour
  vec3 turbo(float x) {
    x = clamp(x, 0.0, 1.0);
    vec4 v4 = vec4(1.0, x, x * x, x * x * x);
    vec2 v2 = v4.zw * v4.z;
    return vec3(
      dot(v4, vec4(0.13572138, 4.61539260, -42.66032258, 132.13108234)) + dot(v2, vec2(-152.94239396, 59.28637943)),
      dot(v4, vec4(0.09140261, 2.19418839, 4.84296658, -14.18503333)) + dot(v2, vec2(4.27729857, 2.82956604)),
      dot(v4, vec4(0.10667330, 12.64194608, -60.58204836, 110.36276771)) + dot(v2, vec2(-89.90310912, 27.34824973)));
  }
  varying vec3 vNormal;
  varying vec3 vN0;
  varying float vDepth;
  varying vec3 vView;
  varying float vKeep;
  vec3 hsv(float h, float s, float v) {
    vec3 k = clamp(abs(mod(h * 6.0 + vec3(0.0, 4.0, 2.0), 6.0) - 3.0) - 1.0, 0.0, 1.0);
    return v * mix(vec3(1.0), k, s);
  }
  void main() {
    if (vKeep < 0.999) discard;            // any corner without a reading drops the triangle
    vec3 n = normalize(vNormal);
    if (!gl_FrontFacing) n = -n;
    vec3 key  = normalize(vec3(-0.45, 0.55, 0.7));   // upper left, in front
    vec3 fill = normalize(vec3(0.6, -0.15, 0.5));
    vec3 v = normalize(vView);
    float lit = 0.10
      + 0.78 * max(dot(n, key), 0.0)
      + 0.20 * max(dot(n, fill), 0.0)
      + 0.14 * pow(max(dot(n, normalize(key + v)), 0.0), 28.0);
    vec3 base = vec3(1.0);
    if (look == 1) {
      // equalised: each sixteenth of the picture gets a sixteenth of the spectrum, so
      // whatever fills the frame (a face) spreads across many colours. Near warm, far cool.
      float t = vDepth <= quant[0] ? 0.0 : 1.0;
      for (int i = 0; i < 16; i++) {
        if (vDepth > quant[i] && vDepth <= quant[i + 1])
          t = (float(i) + (vDepth - quant[i]) / max(quant[i + 1] - quant[i], 1e-4)) / 16.0;
      }
      base = turbo(mix(0.93, 0.10, t));
      // contour lines every 2.5 cm, thin and darker: the shape of a face in a few centimetres
      float band = fract(vDepth / 0.025);
      float w = fwidth(vDepth / 0.025) * 1.2;
      base *= 1.0 - 0.55 * (1.0 - smoothstep(0.0, w, band) * smoothstep(0.0, w, 1.0 - band));
    } else if (look == 2) {
      // classes by which way a surface faces, in the phone's own frame
      vec3 n = normalize(vN0);
      if (n.y > 0.72)       base = vec3(0.36, 0.62, 0.30);   // floor, tabletops
      else if (n.y < -0.72) base = vec3(0.62, 0.42, 0.78);   // ceiling, undersides
      else if (n.z > 0.62)  base = vDepth < 1.3
                                ? vec3(0.92, 0.55, 0.30)        // close and facing the phone: a person
                                : vec3(0.70, 0.72, 0.76);       // far and facing it: the back wall
      else if (n.x > 0.0)   base = vec3(0.40, 0.62, 0.86);   // walls facing right
      else                  base = vec3(0.86, 0.80, 0.42);   // walls facing left
    }
    gl_FragColor = vec4(base * lit, 1.0);
  }`;

export class PointCloud {
  constructor(stream, meta) {
    this.meta = meta;
    this.video = Object.assign(document.createElement('video'),
      { muted: true, playsInline: true, autoplay: true, srcObject: stream });
    this.video.play().catch(() => {});

    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.renderer.setClearColor(0x000000, 1);
    this.canvas = this.renderer.domElement;
    this.canvas.className = 'cloud';

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(50, 1, 0.05, 20);
    this.pivot = new THREE.Group();                 // turns the cloud about whatever is in front
    this.scene.add(this.pivot);
    this.pivotDepth = 1.0;                          // metres; follows the middle of the picture
    this.probe = Object.assign(document.createElement('canvas'), { width: 24, height: 24 });
    this.probeCtx = this.probe.getContext('2d', { willReadFrequently: true });
    this.tick = 0;

    this.texture = new THREE.VideoTexture(this.video);
    this.texture.colorSpace = THREE.NoColorSpace;   // decode depth from raw values
    this.texture.minFilter = this.texture.magFilter = THREE.NearestFilter;
    this.texture.generateMipmaps = false;

    // one set of uniforms, shared by the dots and the surface
    this.shared = {
      map: { value: this.texture },
      K: { value: new THREE.Vector4(1, 1, 0, 0) },
      size: { value: new THREE.Vector2(1, 1) },
    };
    this.dotMaterial = new THREE.ShaderMaterial({
      vertexShader: vertex, fragmentShader: fragment,
      uniforms: { ...this.shared, pointSize: { value: 5 }, mode: { value: 1 } },
    });
    // the two passes that turn the stream into a clean surface, at stream size
    const target = () => new THREE.WebGLRenderTarget(1, 1, {
      type: THREE.HalfFloatType, format: THREE.RGBAFormat, depthBuffer: false,
      minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false });
    this.rtClean = target();
    this.rtSurf = target();
    this.texel = { value: new THREE.Vector2(0.01, 0.01) };
    this.cleanMaterial = new THREE.ShaderMaterial({
      vertexShader: quadVertex, fragmentShader: cleanFragment, depthTest: false,
      uniforms: { ...this.shared, texel: this.texel } });
    this.surfPassMaterial = new THREE.ShaderMaterial({
      vertexShader: quadVertex, fragmentShader: surfaceFragmentPass, depthTest: false,
      uniforms: { clean: { value: this.rtClean.texture }, K: this.shared.K,
                  size: this.shared.size, texel: this.texel } });
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.cleanMaterial);
    this.quad.frustumCulled = false;
    this.quadScene = new THREE.Scene();
    this.quadScene.add(this.quad);

    this.surfaceMaterial = new THREE.ShaderMaterial({
      extensions: { derivatives: true },
      vertexShader: surfaceVertex, fragmentShader: surfaceFragment,
      side: THREE.DoubleSide,
      uniforms: { surf: { value: this.rtSurf.texture }, K: this.shared.K, size: this.shared.size,
                  look: { value: 0 },
                  quant: { value: Array.from({ length: 17 }, (_, i) => 0.4 + i * 0.15) } },
    });
    this.points = null;
    this.surface = null;
    this.gridW = 0;
    this.mode = 0;                                  // 0 shaded surface · 1–3 dots
    this.view = { yaw: 0, pitch: 0, zoom: 1, mirror: false };
    this.running = true;
    const loop = () => { if (!this.running) return; this.frame(); requestAnimationFrame(loop); };
    loop();
  }

  // a grid of vertices across the depth image, positioned in the shader
  static grid(gw, gh, triangles) {
    const g = new Float32Array(gw * gh * 2);
    for (let y = 0, i = 0; y < gh; y++) {
      for (let x = 0; x < gw; x++) { g[i++] = (x + 0.5) / gw; g[i++] = (y + 0.5) / gh; }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('grid', new THREE.BufferAttribute(g, 2));
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(gw * gh * 3), 3));
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 100);
    if (triangles) {                                 // two per grid square
      const idx = new Uint32Array((gw - 1) * (gh - 1) * 6);
      for (let y = 0, i = 0; y < gh - 1; y++) {
        for (let x = 0; x < gw - 1; x++) {
          const a = y * gw + x, b = a + 1, c = a + gw, d = c + 1;
          idx[i++] = a; idx[i++] = b; idx[i++] = c;
          idx[i++] = b; idx[i++] = d; idx[i++] = c;
        }
      }
      geo.setIndex(new THREE.BufferAttribute(idx, 1));
    }
    return geo;
  }

  ensureGrid(w, h) {
    const key = w + 'x' + h;
    if (key === this.gridKey && this.points) return;
    this.gridKey = key;
    // the passes run at the stream's own resolution
    this.rtClean.setSize(Math.round(w), h);
    this.rtSurf.setSize(Math.round(w), h);
    this.texel.value.set(1 / w, 1 / h);
    for (const o of [this.points, this.surface]) {
      if (o) { o.geometry.dispose(); this.pivot.remove(o); }
    }
    const dw = Math.min(320, Math.round(w));
    this.points = new THREE.Points(PointCloud.grid(dw, Math.round(dw * h / w), false), this.dotMaterial);
    // the surface is finer than the stream: its pixels are interpolated away
    const sw = Math.min(640, Math.round(w * 1.6));
    this.surface = new THREE.Mesh(PointCloud.grid(sw, Math.round(sw * h / w), true), this.surfaceMaterial);
    for (const o of [this.points, this.surface]) { o.frustumCulled = false; this.pivot.add(o); }
    this.setMode(this.mode);
  }

  setView({ yaw = 0, pitch = 0, zoom = 1, mirror = false }) {
    this.view = { yaw, pitch, zoom, mirror };
  }

  // 0 shaded surface · 1 dots, grey by depth · 2 dots, grey by brightness · 3 dots, colour
  // the surface's colouring: 'depth', 'segment', or anything else for grey
  setLook(l) { this.surfaceMaterial.uniforms.look.value = l === 'depth' ? 1 : l === 'segment' ? 2 : 0; }

  setMode(m) {
    this.mode = m;
    this.dotMaterial.uniforms.mode.value = Math.max(1, m);
    if (this.surface) this.surface.visible = m === 0;
    if (this.points) this.points.visible = m !== 0;
  }

  // Median depth of the middle of the frame — that is the speaker, usually —
  // so turning the view turns around them rather than around the room.
  sampleCentre() {
    const v = this.video, g = this.probeCtx, n = 24;
    const sx = v.videoWidth / 2 * 0.3, sy = v.videoHeight * 0.25;
    g.drawImage(v, sx, sy, v.videoWidth / 2 * 0.4, v.videoHeight * 0.5, 0, 0, n, n);
    const px = g.getImageData(0, 0, n, n).data, ds = [];
    for (let i = 0; i < px.length; i += 4) {
      const r = px[i] / 255, gg = px[i + 1] / 255, b = px[i + 2] / 255;
      const mx = Math.max(r, gg, b), mn = Math.min(r, gg, b), c = mx - mn;
      if (c < 0.25 || mx < 0.2) continue;
      let h = mx === r ? ((gg - b) / c) % 6 : mx === gg ? (b - r) / c + 2 : (r - gg) / c + 4;
      h = (h < 0 ? h + 6 : h) / 6;
      const d = 3 * h;
      if (d > 0.05 && d < 2.88) ds.push(d);
    }
    if (ds.length < 20) return;
    ds.sort((a, b) => a - b);
    return ds[ds.length >> 1];
  }

  // the depth at every sixteenth of the frame's pixels, nearest to farthest
  sampleRange() {
    const v = this.video, g = this.probeCtx, n = 24;
    g.drawImage(v, 0, 0, v.videoWidth / 2, v.videoHeight, 0, 0, n, n);
    const px = g.getImageData(0, 0, n, n).data, ds = [];
    for (let i = 0; i < px.length; i += 4) {
      const r = px[i] / 255, gg = px[i + 1] / 255, b = px[i + 2] / 255;
      const mx = Math.max(r, gg, b), mn = Math.min(r, gg, b), c = mx - mn;
      if (c < 0.25 || mx < 0.2) continue;
      let h = mx === r ? ((gg - b) / c) % 6 : mx === gg ? (b - r) / c + 2 : (r - gg) / c + 4;
      const d = 3 * ((h < 0 ? h + 6 : h) / 6);
      if (d > 0.05 && d < 2.88) ds.push(d);
    }
    if (ds.length < 20) return;
    ds.sort((a, b) => a - b);
    return Array.from({ length: 17 }, (_, i) => ds[Math.min(ds.length - 1, Math.floor(i / 16 * ds.length))]);
  }

  resize() {
    const box = this.canvas.parentElement;
    if (!box) return;
    const w = box.clientWidth, h = box.clientHeight;
    if (!w || !h) return;
    if (this._w === w && this._h === h) return;
    this._w = w; this._h = h;
    this.renderer.setSize(w, h, false);
    this.canvas.style.width = '100%';
    this.canvas.style.height = '100%';
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  frame() {
    const v = this.video;
    if (!v.videoWidth || !this.canvas.isConnected) return;
    const w = v.videoWidth / 2, h = v.videoHeight;
    this.ensureGrid(w, h);
    this.resize();
    this.shared.size.value.set(w, h);
    this.shared.K.value.copy(intrinsics(this.meta, w, h));
    this.dotMaterial.uniforms.pointSize.value =
      5.5 * this.renderer.getPixelRatio() * (this._h || 600) / 600;
    if (this.tick++ % 12 === 0) {
      const d = this.sampleCentre();
      if (d) this.target = d;
    }
    if (this.target) this.pivotDepth += (this.target - this.pivotDepth) * 0.08;
    if (this.tick % 12 === 6) { const r = this.sampleRange(); if (r) this.rangeTarget = r; }
    if (this.rangeTarget) {                   // eased, so colours drift rather than flicker
      const q = this.surfaceMaterial.uniforms.quant.value;
      for (let i = 0; i < 17; i++) q[i] += (this.rangeTarget[i] - q[i]) * 0.1;
    }
    this.pivot.position.z = -this.pivotDepth;
    this.points.position.z = this.surface.position.z = this.pivotDepth;
    const { yaw, pitch, zoom, mirror } = this.view;
    this.pivot.rotation.set(THREE.MathUtils.degToRad(pitch), THREE.MathUtils.degToRad(yaw), 0);
    this.pivot.scale.set(mirror ? -1 : 1, 1, 1);
    this.camera.zoom = zoom;
    this.camera.updateProjectionMatrix();
    if (this.mode === 0) {
      this.quad.material = this.cleanMaterial;
      this.renderer.setRenderTarget(this.rtClean);
      this.renderer.render(this.quadScene, this.camera);
      this.quad.material = this.surfPassMaterial;
      this.renderer.setRenderTarget(this.rtSurf);
      this.renderer.render(this.quadScene, this.camera);
      this.renderer.setRenderTarget(null);
    }
    this.renderer.render(this.scene, this.camera);
  }

  dispose() {
    this.running = false;
    this.video.srcObject = null;
    this.texture.dispose(); this.dotMaterial.dispose(); this.surfaceMaterial.dispose();
    this.cleanMaterial.dispose(); this.surfPassMaterial.dispose();
    this.rtClean.dispose(); this.rtSurf.dispose(); this.quad.geometry.dispose();
    this.points?.geometry.dispose(); this.surface?.geometry.dispose();
    this.renderer.dispose();
    this.canvas.remove();
  }
}
