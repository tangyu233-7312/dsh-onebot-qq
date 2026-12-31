// Adapted from dsh-companion-room · MIT · see LICENSE
// 建模小工具 + 角色立牌
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { mulberry } from './tex.js';

const V3 = (p) => new THREE.Vector3(p[0], p[1], p[2]);

export class Kit {
  constructor(scene) { this.scene = scene; this.parent = scene; this.glows = []; this.lights = []; this.tickers = []; this.mode = 'night'; }
  mesh(geo, mat, x = 0, y = 0, z = 0, o = {}) {
    const m = new THREE.Mesh(geo, mat); m.position.set(x, y, z);
    if (o.rot) m.rotation.set(o.rot[0], o.rot[1], o.rot[2]);
    if (o.scale) m.scale.set(o.scale[0], o.scale[1], o.scale[2]);
    const tr = Array.isArray(mat) ? mat.some((material) => material.transparent) : !!mat.transparent;
    m.castShadow = o.cast ?? !tr; m.receiveShadow = o.recv ?? !tr;
    if (tr || o.noAO) m.userData.noAO = true;
    if (o.noNav) m.userData.noNav = true;
    if (o.order != null) m.renderOrder = o.order;
    (o.parent || this.parent).add(m); return m;
  }
  // 以最小角 (x,y,z) + 尺寸 (w,h,d) 放一个盒子；r>0 时带圆角
  box(x, y, z, w, h, d, mat, o = {}) {
    const r = o.r ?? 0;
    const geo = r > 0 ? new RoundedBoxGeometry(w, h, d, o.seg ?? 3, Math.max(1e-3, Math.min(r, w / 2 - 1e-3, h / 2 - 1e-3, d / 2 - 1e-3))) : new THREE.BoxGeometry(w, h, d);
    return this.mesh(geo, mat, x + w / 2, y + h / 2, z + d / 2, o);
  }
  glassPane(from, to, bottom, top, center, material, { alongZ = false } = {}) {
    const middle = (from + to) / 2;
    const pane = this.mesh(new THREE.PlaneGeometry(to - from, top - bottom), material,
      alongZ ? center : middle, (bottom + top) / 2, alongZ ? middle : center,
      { rot: [0, alongZ ? Math.PI / 2 : 0, 0], cast: false, recv: false });
    pane.name = 'glass pane';
    return pane;
  }
  cyl(x, y, z, rt, rb, h, mat, o = {}) { return this.mesh(new THREE.CylinderGeometry(rt, rb, h, o.seg ?? 32, 1, o.open ?? false), mat, x, y + h / 2, z, o); }
  sph(x, y, z, r, mat, o = {}) { return this.mesh(new THREE.SphereGeometry(r, o.seg ?? 28, o.seg2 ?? 18), mat, x, y, z, o); }
  torus(x, y, z, R, r, mat, o = {}) { return this.mesh(new THREE.TorusGeometry(R, r, 12, o.seg ?? 48, o.arc ?? Math.PI * 2), mat, x, y, z, o); }
  tube(pts, r, mat, o = {}) {
    const c = new THREE.CatmullRomCurve3(pts.map(V3), o.closed ?? false, 'catmullrom', o.tension ?? 0.5);
    return this.mesh(new THREE.TubeGeometry(c, o.seg ?? 48, r, o.rs ?? 8, o.closed ?? false), mat, 0, 0, 0, o);
  }
  lathe(x, y, z, profile, mat, o = {}) { return this.mesh(new THREE.LatheGeometry(profile.map(p => new THREE.Vector2(p[0], p[1])), o.seg ?? 36), mat, x, y, z, o); }
  group(x = 0, y = 0, z = 0, ry = 0) { const g = new THREE.Group(); g.position.set(x, y, z); g.rotation.y = ry; this.parent.add(g); return g; }
  in(g, fn) { const p = this.parent; this.parent = g; try { fn(); } finally { this.parent = p; } return g; }
  // 软垫：鼓起来的圆角盒
  cushion(x, y, z, w, h, d, mat, o = {}) {
    const g = new RoundedBoxGeometry(w, h, d, 8, Math.min(h * .48, w * .22, d * .22)), p = g.attributes.position, r = mulberry(o.seed ?? 1), ph = [r() * 6, r() * 6];
    const puff = o.puff ?? .5;
    for (let i = 0; i < p.count; i++) {
      const X = p.getX(i), Z = p.getZ(i); let Y = p.getY(i);
      const nx = X / (w / 2), nz = Z / (d / 2), b = (1 - nx * nx) * (1 - nz * nz);
      Y += Math.sign(Y) * h * puff * .5 * b + Math.sin(X * 11 + ph[0]) * Math.sin(Z * 9 + ph[1]) * h * .03;
      p.setY(i, Y);
    }
    return this.mesh(g, mat, x + w / 2, y + h / 2, z + d / 2, o);
  }
  // 盖在床上的被子：四周自然垂下，带褶皱；mound = 腿把被子顶起来的鼓包
  duvet(x0, z0, w, d, y, mat, { hw = .1, he = .34, hf = .34, mound = null } = {}) {
    const g = new THREE.PlaneGeometry(1, 1, 60, 76), p = g.attributes.position;
    const fold = (e) => { const r = .08, q = r * Math.PI / 2; if (e < q) { const a = e / r; return [r * Math.sin(a), r * (1 - Math.cos(a))]; } return [r + (e - q) * .07, r + (e - q)]; };
    for (let i = 0; i < p.count; i++) {
      const u = p.getX(i) + .5, v = .5 - p.getY(i), s = -hw + u * (w + hw + he), sz = v * (d + hf);
      let X, Y = y, Z;
      if (s < 0) { const f = fold(-s); X = x0 - f[0]; Y -= f[1]; } else if (s > w) { const f = fold(s - w); X = x0 + w + f[0]; Y -= f[1]; } else X = x0 + s;
      if (sz > d) { const f = fold(sz - d); Z = z0 + d + f[0]; Y -= f[1]; } else Z = z0 + sz;
      const inside = s >= 0 && s <= w && sz <= d;
      const wr = Math.sin(s * 7 + sz * 3 + 1) * .013 + Math.sin(s * 3 - sz * 9 + 2) * .012 + Math.sin((s + sz) * 15) * .005 + Math.sin(s * 21 - sz * 2) * .003;
      if (inside) Y += .045 * Math.sin(Math.PI * Math.min(1, Math.max(0, s / w))) + wr + .035 * Math.exp(-sz * 9);
      else { X += wr * 1.2; Z += wr * .8; }
      if (mound) Y += mound.h * Math.exp(-(((s - mound.x) / mound.sx) ** 2 + ((sz - mound.z) / mound.sz) ** 2)) * (inside ? 1 : .2);
      p.setXYZ(i, X, Y, Z);
    }
    g.computeVertexNormals();
    const m = this.mesh(g, mat, 0, 0, 0); return m;
  }
  // 一片叶子：尖头、中脉微折、往下弯
  leafGeo(len, wid, curl = .35) {
    const g = new THREE.PlaneGeometry(1, 1, 6, 10), p = g.attributes.position;
    for (let i = 0; i < p.count; i++) {
      const u = p.getX(i) * 2, v = p.getY(i) + .5;
      const prof = Math.pow(Math.sin(Math.PI * Math.min(1, v * .92 + .04)), .7);
      p.setXYZ(i, u * wid * .5 * prof, v * len, -curl * len * v * v + Math.abs(u) * wid * .18 * prof);
    }
    g.computeVertexNormals(); return g;
  }
  plant(x, y, z, { pot = .2, potH = .34, n = 9, h = .9, leaf = [.34, .2], potMat, leafMats, stemMat, spread = .55, seed = 1 }) {
    const r = mulberry(seed);
    this.lathe(x, y, z, [[0, 0], [pot * .72, 0], [pot * .78, .02], [pot, potH], [pot * .93, potH], [pot * .9, potH - .03], [0, potH - .03]], potMat);
    this.cyl(x, y + potH - .05, z, pot * .9, pot * .9, .02, stemMat, { cast: false });
    for (let i = 0; i < n; i++) {
      const a = i / n * Math.PI * 2 + r() * .8, hh = h * (.45 + r() * .55), out = spread * (.35 + r() * .65);
      const tip = [x + Math.cos(a) * out, y + potH + hh, z + Math.sin(a) * out];
      this.tube([[x + Math.cos(a) * .03, y + potH - .04, z + Math.sin(a) * .03], [x + Math.cos(a) * out * .35, y + potH + hh * .6, z + Math.sin(a) * out * .35], tip], .012, stemMat, { seg: 10, rs: 5 });
      const L = leaf[0] * (.7 + r() * .6), Wd = leaf[1] * (.7 + r() * .6);
      const m = this.mesh(this.leafGeo(L, Wd, .3 + r() * .3), leafMats[Math.floor(r() * leafMats.length)], tip[0], tip[1], tip[2]);
      m.rotation.order = 'YXZ'; m.rotation.y = -a + Math.PI / 2; m.rotation.x = .9 + r() * .5;
    }
  }
  // 发光材质 / 灯：登记起来，昼夜切换时统一改亮度
  glow(color, night, day = night * .12, base = 0x000000) {
    const m = new THREE.MeshStandardMaterial({ color: base, emissive: color, emissiveIntensity: night, roughness: .4 });
    m.userData.I = { night, day }; this.glows.push(m); return m;
  }
  light(l, night, day = 0) { l.userData.I = { night, day }; l.intensity = night; this.lights.push(l); this.scene.add(l); if (l.target) this.scene.add(l.target); return l; }
  point(color, night, dist, pos, { day = 0 } = {}) {
    const l = new THREE.PointLight(color, night, dist, 2); l.position.set(pos[0], pos[1], pos[2]);
    return this.light(l, night, day);
  }
  spot(color, night, dist, pos, to, angle, { day = 0, pen = .7 } = {}) {
    const l = new THREE.SpotLight(color, night, dist, angle, pen, 2); l.position.set(pos[0], pos[1], pos[2]); l.target.position.set(to[0], to[1], to[2]);
    return this.light(l, night, day);
  }
  rect(color, night, w, h, pos, look, { day = 0 } = {}) {
    const l = new THREE.RectAreaLight(color, night, w, h); l.position.set(pos[0], pos[1], pos[2]); l.lookAt(look[0], look[1], look[2]); return this.light(l, night, day);
  }
  setMode(mode) {
    this.mode = mode;
    for (const m of this.glows) m.emissiveIntensity = m.userData.I[mode];
    for (const f of this.onMode || []) f(mode);
    for (const l of this.lights) l.intensity = l.userData.I[mode];
  }
  tick(dt, t) { for (const f of this.tickers) f(dt, t); }
}
