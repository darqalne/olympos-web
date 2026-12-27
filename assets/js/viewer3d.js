/* ------------------------------------------------------------------
   Olympos Leather — 3D product viewer (WebGL2, no dependencies)

   Every piece is a pair of measured faces (heights + normals + gloss)
   and a measured edge strip, baked from the shop's own models. Light
   comes from a few soft boxes that are integrated analytically, so the
   grain, the stitches and the patent leather react to every turn.

   OLYMPOS3D.mount(element, { id, base, t }) -> { destroy() }
------------------------------------------------------------------- */
window.OLYMPOS3D = (() => {
  'use strict';

  const D2R = Math.PI / 180;
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const ease = t => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

  const supported = (() => {
    let v;
    return () => {
      if (v === undefined) {
        try {
          const g = document.createElement('canvas').getContext('webgl2');
          v = !!g;
          g?.getExtension('WEBGL_lose_context')?.loseContext();
        } catch (e) { v = false; }
      }
      return v;
    };
  })();

  /* ---------------- shaders ---------------- */
  const VS = `#version 300 es
  precision highp float;
  layout(location=0) in vec3 aP; layout(location=1) in vec2 aUV; layout(location=2) in vec2 aN; layout(location=3) in float aF; // aF: 0 stays with its half, 1 goes with the cover, 2 with the lining
  uniform mat4 uVP, uM; uniform vec3 uPiv; uniform int uKind; uniform float uSide, uTh, uC, uHalf; uniform vec3 uB[33]; uniform highp sampler2D uFold;
  uniform vec4 uSh; // shadow pass: x,y drift per mm of depth, z depth of the backdrop, w on/off
  out vec3 vP, vO, vT; out vec2 vUV; out vec2 vN; out vec2 vA; out float vSg;
  // the cover over the back: sewn at the bottom, free at the mouth, so its fold is narrow below and opens softly upwards
  vec4 sec(int j, float f){ int i = int(min(floor(f), 69.)); j = clamp(j, 0, 16); return mix(texelFetch(uFold, ivec2(i, j), 0), texelFetch(uFold, ivec2(i + 1, j), 0), f - float(i)); }
  vec3 cover(float s, float y, float z, out float a, out vec3 T){
    float f = clamp((s + 105.) / 210., 0., 1.) * 70., g = clamp((y + 40.) / 80., 0., .99999) * 16.; int j = int(floor(g)); float u = g - float(j);
    vec4 q0 = sec(j - 1, f), q1 = sec(j, f), q2 = sec(j + 1, f), q3 = sec(j + 2, f), q = .5 * (2. * q1 + (q2 - q0) * u + (2. * q0 - 5. * q1 + 4. * q2 - q3) * u * u + (3. * q1 - q0 - 3. * q2 + q3) * u * u * u);
    vec4 t = .5 * ((q2 - q0) + 2. * (2. * q0 - 5. * q1 + 4. * q2 - q3) * u + 3. * (3. * q1 - q0 - 3. * q2 + q3) * u * u); if (j == 0) t = q2 - q1; if (j == 15) t = q2 - q1;
    a = q.w; T = normalize(t.xyz); vec3 X = vec3(cos(a), 0., sin(a)); return q.xyz + vec3(0., y - clamp(y, -40., 40.), 0.) + normalize(cross(X, T)) * z;
  }
  void main(){
    vec3 p = aP; float a = 0.; float sg = aP.x < 0. ? -1. : 1.; vT = vec3(0., 1., 0.);
    if ((uKind == 1 && uSide < 0.) || (uKind == 2 && aF > .5 && aF < 1.5)) {
      p = cover(aP.x, aP.y, aP.z, a, vT);
    } else if (uKind == 1 || (uKind == 2 && aF > 1.5)) {     // the lining bends inside the spine, stays rigid outside
      float q = clamp(aP.x / uHalf, -1., 1.), f = (q * .5 + .5) * 32.; int i = int(min(floor(f), 31.)); vec3 b = mix(uB[i], uB[i + 1], f - float(i));
      a = b.z; float ov = aP.x - q * uHalf; p.x = b.x + ov * cos(a) - aP.z * sin(a); p.z = b.y + ov * sin(a) + aP.z * cos(a);
    } else if (uKind == 2) {                // cut edge of one half
      a = sg * uTh * .5; float xl = aP.x - sg * 8.; p.x = sg * uC + xl * cos(a) - aP.z * sin(a); p.z = xl * sin(a) + aP.z * cos(a);
    }
    vA = vec2(cos(a), sin(a)); vO = p; vSg = sg; vUV = aUV; vN = aN;
    vec4 w = uM * vec4(p - uPiv, 1.); vP = w.xyz;
    if (uSh.w > .5) { float d = w.z - uSh.z; w.xy += uSh.xy * d; w.z = uSh.z; }
    gl_Position = uVP * w;
  }`;

  const FS = `#version 300 es
  precision highp float; precision highp int;
  in vec3 vP, vO, vT; in vec2 vUV; in vec2 vN; in vec2 vA; in float vSg; out vec4 o;
  uniform sampler2D uTn, uTm, uTc; uniform mat4 uM; uniform vec3 uPiv, uEye; uniform int uKind, uHasC; uniform float uSide, uTh, uC, uExp, uEdge; uniform vec4 uSh; uniform vec3 uLk; // the hand of the matte leather: roughness, depth of the grain, depth of the creases
  const int NL = 5;
  uniform vec3 uLc[NL], uLr[NL], uLu[NL]; uniform vec4 uLi[NL]; // centre, half axes (unit), half sizes in uLi.xy, power uLi.z, warmth uLi.w
  float ef(float x){ return tanh(1.2025 * x); }
  float bx(float x, float a, float s){ return .5 * (ef((x + a) / s) - ef((x - a) / s)); }
  vec3 tint(float w){ return mix(vec3(.955, .985, 1.03), vec3(1.03, 1., .955), w); }
  // what a leaning grain sees of the opposite half of the bifold
  float other(vec3 P, vec3 R){
    if (uTh < .05) return 1.;
    float s = -vSg, a = s * uTh * .5; vec2 e = vec2(s * uC, 0.), d = vec2(s * cos(a), s * sin(a)), n = vec2(-d.y, d.x);
    float dn = dot(R.xz, n), h = dot(e - P.xz, n); if (abs(dn) < 1e-4) return 1.; float t = h / dn; if (t <= .3) return 1.;
    float u = dot(P.xz + R.xz * t - e, d), y = P.y + R.y * t; float b = 2. + .25 * t;
    return 1. - .93 * smoothstep(-b, b, u + 4.) * (1. - smoothstep(-b, b, u - 92.)) * (1. - smoothstep(-b, b, abs(y) - 40.));
  }
  void main(){
    if (uSh.w > .5) { o = vec4(1.); return; }
    vec4 tn = texture(uTn, vUV); vec3 tm = texture(uTm, vUV).rgb; vec2 e = tn.xy * 2. - 1.; e *= 255. / 254.; float mt_ = (1. - tm.g) * step(uEdge, .5), nb = mix(1., uLk.y, mt_); e *= nb;
    float var = max(tm.b * nb * nb - dot(e, e) - .004, 0.), l2 = min(dot(e, e), .985), nz = sqrt(1. - l2); vec3 n; vec3 X = vec3(vA.x, 0., vA.y), Y = normalize(vT), Z = normalize(cross(X, Y)), g;
    bool back = false;
    if (uEdge > .5) { vec3 No = normalize(X * vN.x + Y * vN.y), T = normalize(X * -vN.y + Y * vN.x); n = T * e.x + Z * e.y + No * nz; g = No; }
    else { n = X * (e.x * uSide) + Y * e.y + Z * (nz * uSide); g = Z * uSide; }
    vec3 Vo = transpose(mat3(uM)) * normalize(uEye - vP);
    if (dot(g, Vo) < 0. && uEdge < .5) { n = -g; back = true; }
    mat3 R3 = mat3(uM); vec3 N = normalize(R3 * n), G = R3 * g, V = normalize(uEye - vP); float nv = dot(N, V);
    if (nv < .02) { N = normalize(N + V * (.02 - nv)); nv = max(dot(N, V), .02); }
    float pat = tm.g * (back ? 0. : 1.), rough = back ? .95 : clamp(tm.r * mix(1., uLk.x, mt_), .04, 1.), k = back ? .10 : tn.b; k = pow(k, mix(1., uLk.z, mt_)); k *= k * .35 + .65; if (uEdge > .5) k *= .5;
    float al = rough * rough; al = sqrt(al * al + min(var * 1.1, .6)); float r2 = sqrt(al);
    vec3 R = reflect(-V, N); float hz = clamp(1. + 1.4 * dot(R, G), 0., 1.); hz *= hz; float ot = uKind > 0 && uSide > 0. ? other(vO, transpose(R3) * R) : 1.;
    vec3 alb = mix(vec3(.0046, .0045, .0044), vec3(.0012), pat) * (uEdge > .5 ? .55 : 1.); if (uHasC == 1) { vec3 c = texture(uTc, vUV).rgb; c = c * c * (c * .305 + .695); alb = max(c, vec3(.0)); }
    vec3 sp = vec3(0.), df = vec3(0.), RG = reflect(-V, G); float amb = .5 + .5 * N.y, gl0 = 0., gd = 0.;
    for (int i = 0; i < NL; i++) {
      vec3 nl = cross(uLr[i], uLu[i]), dl = uLc[i] - vP; float dist = length(dl), dn = dot(R, nl), t = dot(dl, nl) / (abs(dn) < 1e-4 ? 1e-4 : dn); vec3 col = tint(uLi[i].w) * uLi[i].z;
      if (t > 0.) {
        vec3 q = vP + R * t - uLc[i]; float s = t * (al * 1.05 + .004) + 6., x = dot(q, uLr[i]), y = dot(q, uLu[i]);
        float I = .74 * bx(x, uLi[i].x, s) * bx(y, uLi[i].y, s) + .26 * bx(x, uLi[i].x, s * 2.6) * bx(y, uLi[i].y, s * 2.6); sp += col * I;
      }
      float dg = dot(RG, nl), tg = dot(dl, nl) / (abs(dg) < 1e-4 ? 1e-4 : dg);
      if (tg > 0.) { vec3 q = vP + RG * tg - uLc[i]; float s = tg * .22 + 30.; gl0 += uLi[i].z * bx(dot(q, uLr[i]), uLi[i].x, s) * bx(dot(q, uLu[i]), uLi[i].y, s); }      // glare of the whole face: the eye stops down, black stays black
      vec3 L = dl / dist; float c = max((dot(N, L) + .12) / 1.12, 0.) * max(abs(dot(L, nl)), .15); df += col * c * uLi[i].x * uLi[i].y * 4. / (3.1416 * dist * dist); gd += uLi[i].z * max((dot(G, L) + .12) / 1.12, 0.) * max(abs(dot(L, nl)), .15) * uLi[i].x * uLi[i].y * 4. / (3.1416 * dist * dist);
    }
    sp /= 1. + mix(.80, .30, pat) * gl0;
    sp += mix(vec3(.010, .0095, .009), vec3(.030, .031, .033), smoothstep(-.6, .9, R.y));
    float f0 = mix(.044, .046, pat), fr = pow(1. - nv, 5.); vec4 c0 = r2 * vec4(-1., -.0275, -.572, .022) + vec4(1., .0425, 1.04, -.04); float a4 = min(c0.x * c0.x, exp2(-9.28 * nv)) * c0.x + c0.y; vec2 ab = vec2(-1.04, 1.04) * a4 + c0.zw;
    float F = f0 * ab.x + ab.y; vec3 c = sp * F * k * hz * ot + alb * (df + .05 * amb) * (.25 + .75 * k) * mix(.25, 1., ot);
    // the toe of a photograph: shade sinks to black, gleam stays; then the shoulder keeps the hue of the bright parts
    c *= uExp * 1.06 / (1. + .30 * max(gd - 2., 0.)); c = max(c - .0006, 0.); { float l = dot(c, vec3(.3, .6, .1)); c *= l / (l + .0045); } float m = max(c.r, max(c.g, c.b)); if (m > .72) { float d = .28, nw = 1. - d * d / (m + d - .72); c *= nw / m; }
    c = mix(12.92 * c, 1.055 * pow(max(c, 1e-5), vec3(1. / 2.4)) - .055, step(.0031308, c));
    float dz = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - .5; o = vec4(c + dz / 160., 1.);
  }`;

  const VQ = `#version 300 es
  out vec2 v; void main(){ vec2 p = vec2(gl_VertexID == 1 ? 3. : -1., gl_VertexID == 2 ? 3. : -1.); v = p * .5 + .5; gl_Position = vec4(p, 1., 1.); }`;
  const FB = `#version 300 es
  precision highp float; in vec2 v; out vec4 o; uniform sampler2D uT; uniform vec2 uD;
  void main(){ float s = 0., w = 0.; for (int i = -9; i <= 9; i++) { float f = float(i), g = exp(-f * f / 34.); s += texture(uT, v + uD * f).r * g; w += g; } o = vec4(s / w); }`;
  const FG = `#version 300 es
  precision highp float; in vec2 v; out vec4 o; uniform sampler2D uT, uS, uS2; uniform vec2 uFit; uniform float uFade;
  void main(){ vec3 c = texture(uT, vec2(.5 + (v.x - .5) * uFit.x, .5 - (v.y - .5) * uFit.y)).rgb; float a = texture(uS, v).r, b = texture(uS2, v).r;
    c *= (1. - .62 * a) * (1. - .45 * b); float dz = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - .5; o = vec4(c + dz / 150., 1.); }`;

  /* ---------------- small matrix kit (column major) ---------------- */
  const mul = (a, b) => { const r = new Float32Array(16); for (let c = 0; c < 4; c++) for (let i = 0; i < 4; i++) { let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + i] * b[c * 4 + k]; r[c * 4 + i] = s; } return r; };
  const rotY = a => { const c = Math.cos(a), s = Math.sin(a); return new Float32Array([c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, 0, 1]); };
  const rotX = a => { const c = Math.cos(a), s = Math.sin(a); return new Float32Array([1, 0, 0, 0, 0, c, s, 0, 0, -s, c, 0, 0, 0, 0, 1]); };
  const persp = (fy, as, n, f) => { const t = 1 / Math.tan(fy / 2); return new Float32Array([t / as, 0, 0, 0, 0, t, 0, 0, 0, 0, (f + n) / (n - f), -1, 0, 0, 2 * f * n / (n - f), 0]); };
  const nrm = v => { const l = Math.hypot(...v); return v.map(x => x / l); };
  const crs = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

  // soft boxes, in mm around the piece, camera looks along -z: centre, half width, half height, power, warmth, roll
  const LIGHTS = [
    { c: [-270, 350, 250], w: 180, h: 110, p: 44, t: .85 },
    { c: [430, 90, 60], w: 46, h: 260, p: 26, t: .2 },
    { c: [-40, 470, -90], w: 320, h: 70, p: 27, t: .5 },
    { c: [-450, -60, 40], w: 36, h: 230, p: 16, t: .6 },
    { c: [210, 260, 560], w: 130, h: 70, p: 1.6, t: .5 }
  ].map(l => { const n = nrm(l.c.map(x => -x)), r = nrm(crs([0, 1, 0], n)), u = crs(n, r); return { ...l, r, u }; });

  const LOOK = { eclipse: [.70, 1.45, 1.9], flare: [.70, 1.45, 1.9], classy: [.74, 1.40, 1.7, 1.7] };       // measured against the photographs

  /* ---------------- meshes ---------------- */
  function outline(J) {          // the closed cutting line, as measured around the edge
    const P = J.edge.pts, out = [];
    P.forEach((p, i) => { if (i + 1 < P.length && P[i + 1][9] === p[9]) out.push(p); });
    return out;
  }
  function faceMesh(d, H, side, loop, rect) {
    const { gw, gh, w, h, cx, cy, z0, z1 } = d, n = gw * gh, pos = new Float32Array(n * 3), uv = new Float32Array(n * 2), use = new Uint8Array(n);
    const dx = w / (gw - 1), dy = h / (gh - 1), wx = i => cx + side * (i / (gw - 1) - .5) * w, wy = j => cy + (.5 - j / (gh - 1)) * h;
    if (rect) loop = [[-rect[0], -rect[1]], [rect[0], -rect[1]], [rect[0], rect[1]], [-rect[0], rect[1]]];
    const L = loop.length;
    for (let j = 0; j < gh; j++) {
      const y = wy(j), xs = [];
      for (let a = 0; a < L; a++) { const p = loop[a], q = loop[(a + 1) % L]; if ((p[1] > y) !== (q[1] > y)) xs.push(p[0] + (y - p[1]) / (q[1] - p[1]) * (q[0] - p[0])); }
      xs.sort((a, b) => a - b);
      for (let i = 0; i < gw; i++) {
        const k = j * gw + i, x = wx(i); let inside = false; for (let a = 0; a + 1 < xs.length; a += 2) if (x > xs[a] && x < xs[a + 1]) inside = true;
        pos[k * 3] = x; pos[k * 3 + 1] = y; pos[k * 3 + 2] = z0 + (z1 - z0) * H[k] / 65535; use[k] = inside ? 1 : 0;
      }
    }
    for (let j = 0; j < gh; j++) for (let i = 0; i < gw; i++) {      // the ring just outside is pulled onto the cutting line
      const k = j * gw + i; if (use[k]) continue; let near = false;
      for (let b = -1; b <= 1 && !near; b++) for (let a = -1; a <= 1; a++) { const u = i + a, v = j + b; if (u >= 0 && v >= 0 && u < gw && v < gh && use[v * gw + u] === 1) { near = true; break; } }
      if (!near) continue; const x = pos[k * 3], y = pos[k * 3 + 1]; let bd = 1e9, bp = null;
      for (let a = 0; a < L; a++) { const p = loop[a], q = loop[(a + 1) % L], ex = q[0] - p[0], ey = q[1] - p[1], t = clamp(((x - p[0]) * ex + (y - p[1]) * ey) / (ex * ex + ey * ey || 1), 0, 1), px = p[0] + ex * t, py = p[1] + ey * t, D = (px - x) ** 2 + (py - y) ** 2; if (D < bd) { bd = D; bp = [px, py, rect ? null : (side > 0 ? p[4] + (q[4] - p[4]) * t : p[5] + (q[5] - p[5]) * t)]; } }
      pos[k * 3] = bp[0]; pos[k * 3 + 1] = bp[1]; if (bp[2] !== null) pos[k * 3 + 2] = bp[2]; use[k] = 2;
    }
    for (let k = 0; k < n; k++) { uv[k * 2] = .5 + side * (pos[k * 3] - cx) / w; uv[k * 2 + 1] = .5 - (pos[k * 3 + 1] - cy) / h; }
    const ix = [];
    for (let j = 0; j + 1 < gh; j++) for (let i = 0; i + 1 < gw; i++) { const a = j * gw + i, b = a + 1, c = a + gw, d2 = c + 1; if (use[a] && use[b] && use[c] && use[d2] && (use[a] === 1 || use[b] === 1 || use[c] === 1 || use[d2] === 1)) ix.push(a, c, b, b, c, d2); else { const T = [[a, c, b], [b, c, d2]]; T.forEach(t => { if (t.every(q => use[q]) && t.some(q => use[q] === 1)) ix.push(...t); }); } }
    return { pos, uv, nor: null, ix: new Uint32Array(ix) };
  }
  function edgeMesh(E) {
    const P = E.pts, pos = [], uv = [], nor = [], ix = [];
    P.forEach((p, i) => { const [x, y, nx, ny, zf, zb, u, v0, v1, r] = p; pos.push(x, y, zf, x, y, zb); uv.push(u, v0, u, v1); nor.push(nx, ny, nx, ny); if (i && P[i - 1][9] === r) { const a = (i - 1) * 2, b = i * 2; ix.push(a, a + 1, b, b, a + 1, b + 1); } });
    return { pos: new Float32Array(pos), uv: new Float32Array(uv), nor: new Float32Array(nor), ix: new Uint32Array(ix) };
  }

  // the bifold: along the open mouth the rim of the cover and the rim of the inside are two rims, everywhere else they are sewn into one
  function rimMesh(E, sg, back) {
    const P = E.pts, pos = [], uv = [], nor = [], fol = [], ix = [], CT = 1.05, put = (x, y, z, u, v, nx, ny, f) => { pos.push(x, y, z); uv.push(u, v); nor.push(nx, ny); fol.push(f); return fol.length - 1; };
    let pa = null, pb = null;
    P.forEach((p, i) => {
      if (i && Math.abs(p[1] - P[i - 1][1]) > 20) { pa = pb = null; return; }      // the line closes along the spine: nothing to draw there
      const [x, y, nx, ny, zf, zb, u, v0, v1] = p, m = clamp((zf - zb - CT) / (zf - zb), .2, .9), zm = zf + (zb - zf) * m, vm = v0 + (v1 - v0) * m, open = ny > .5, a = [put(x, y, zf, u, v0, nx, ny, 0), put(x, y, zm, u, vm, nx, ny, 0)], b = [put(x + sg * 5, y, zm, u, vm, nx, ny, 1), put(x + sg * 5, y, zb, u, v1, nx, ny, 1)];
      if (pa) { ix.push(pa[0], pa[1], a[0], a[0], pa[1], a[1], pb[0], pb[1], b[0], b[0], pb[1], b[1]); if (!open || !pa.open) ix.push(pa[1], pb[0], a[1], a[1], pb[0], b[0]); }
      pa = a; pa.open = open; pb = b;
    });
    if (back) {                                  // the short rims of the cover and the lining across the spine
      const top = P.filter(p => p[3] > .9), low = P.filter(p => p[3] < -.9).reverse();
      [[top, 1], [low, -1]].forEach(([R, ny]) => [[13, 1], [8, 2]].forEach(([h, f]) => {
        const r0 = R[2], th = f === 1 ? CT : .8, z = f === 1 ? r0[5] : back, y = r0[1], n = Math.min(R.length - 1, Math.round(h * 8)); let q = null;
        for (let k = 0; k <= n; k++) { const p = R[k], s = -h + 2 * h * k / n, m = clamp(1 - th / (p[4] - p[5]), .2, .9), c = [put(s, y, z + th, p[6], p[7] + (p[8] - p[7]) * m, 0, ny, f), put(s, y, z, p[6], p[8], 0, ny, f)]; if (q) ix.push(q[0], q[1], c[0], c[0], q[1], c[1]); q = c; }
      }));
    }
    return { pos: new Float32Array(pos), uv: new Float32Array(uv), nor: new Float32Array(nor), fol: new Float32Array(fol), ix: new Uint32Array(ix) };
  }

  /* ---------------- viewer ---------------- */
  const loadImage = src => new Promise((ok, no) => { const i = new Image(); i.decoding = 'async'; i.onload = () => (i.decode ? i.decode().then(() => ok(i), () => ok(i)) : ok(i)); i.onerror = () => no(new Error('image ' + src)); i.src = src; });
  const grab = (src, kind) => fetch(src).then(r => { if (!r.ok) throw new Error(src); return r[kind](); });

  function mount(root, opt) {
    const base = opt.base || 'assets/3d/', id = opt.id, t = opt.t || (k => k), calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
    root.classList.add('v3d'); root.innerHTML = '<canvas class="v3d-canvas" tabindex="0" role="img"></canvas><div class="v3d-wait" role="status"><i></i><span></span></div><p class="v3d-hint"></p><div class="v3d-bar"></div>';
    const cv = root.querySelector('canvas'), wait = root.querySelector('.v3d-wait'), hint = root.querySelector('.v3d-hint'), bar = root.querySelector('.v3d-bar');
    const gl = cv.getContext('webgl2', { antialias: true, alpha: false, powerPreference: 'high-performance', preserveDrawingBuffer: !!opt.keep });
    if (!gl) throw new Error('webgl2');
    let J = null, parts = [], dead = false, dirty = true, raf = 0, last = 0, ready = 0, bg = null, bgSize = [4, 5];
    const look = opt.look || LOOK[id] || [1, 1, 1]; const S = { yaw: -24 * D2R, pit: 14 * D2R, vy: 0, vp: 0, zoom: 1, zt: 1, th: 0, tt: 0, px: 0, py: 0, go: null, touched: false };

    const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; };
    const prog = (v, f) => { const p = gl.createProgram(); gl.attachShader(p, sh(gl.VERTEX_SHADER, v)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, f)); gl.linkProgram(p); if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) || gl.getShaderInfoLog(gl.getAttachedShaders(p)[1]) || gl.getShaderInfoLog(gl.getAttachedShaders(p)[0])); const u = {}; return { p, u: n => (n in u ? u[n] : (u[n] = gl.getUniformLocation(p, n))) }; };
    const P = prog(VS, FS), Pb = prog(VQ, FB), Pg = prog(VQ, FG), aniso = gl.getExtension('EXT_texture_filter_anisotropic'), empty = gl.createVertexArray();
    const tex = (img, o = {}) => {
      const x = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, x); gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
      if (img) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, img); else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(o.px || [0, 0, 0, 255]));
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      if (o.mip) { gl.generateMipmap(gl.TEXTURE_2D); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR); if (o.max) gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, o.max); if (aniso) gl.texParameterf(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, gl.getParameter(aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT))); }
      else gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      return x;
    };
    const none = tex(null), SW = 160, SH = 200, tgt = () => { const x = tex(null); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, SW, SH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null); const f = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, f); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, x, 0); gl.bindFramebuffer(gl.FRAMEBUFFER, null); return { x, f }; };
    const T = [tgt(), tgt(), tgt(), tgt()];
    const part = (m, o) => {
      const va = gl.createVertexArray(); gl.bindVertexArray(va); const buf = (d, l, s) => { const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, d, gl.STATIC_DRAW); gl.enableVertexAttribArray(l); gl.vertexAttribPointer(l, s, gl.FLOAT, false, 0, 0); };
      buf(m.pos, 0, 3); buf(m.uv, 1, 2); if (m.nor) buf(m.nor, 2, 2); if (m.fol) buf(m.fol, 3, 1); const e = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, e); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, m.ix, gl.STATIC_DRAW); gl.bindVertexArray(null); return { va, n: m.ix.length, ...o };
    };

    /* ---- drawing ---- */
    const bend = th => { const K = J.bend, f = clamp(th / Math.PI, 0, 1) * (K.length - 1), i = Math.min(Math.floor(f), K.length - 2), w = f - i, r = K[i].map((a, k) => a + (K[i + 1][k] - a) * w), get = o => { const b = new Float32Array(99); for (let k = 0; k < 33; k++) { b[k * 3] = r[o + k]; b[k * 3 + 1] = r[o + 33 + k]; b[k * 3 + 2] = r[o + 66 + k]; } return b; }; return { I: get(0), c: r[32] }; };
    let FD = null, fdTex = null, fdBuf = null, fdAt = -1;
    const setFold = th => {                      // the shape of the cover at this opening, as a small table for the vertex shader
      const [na, ny, ns] = J.fold; gl.activeTexture(gl.TEXTURE3); if (!fdTex) { fdTex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, fdTex); [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER].forEach(k => gl.texParameteri(gl.TEXTURE_2D, k, gl.NEAREST)); [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T].forEach(k => gl.texParameteri(gl.TEXTURE_2D, k, gl.CLAMP_TO_EDGE)); fdBuf = new Float32Array(ny * ns * 4); }
      gl.bindTexture(gl.TEXTURE_2D, fdTex); if (fdAt === th) return; fdAt = th; const f = clamp(th / Math.PI, 0, 1) * (na - 1), i = Math.min(Math.floor(f), na - 2), w = f - i, n = fdBuf.length;
      for (let k = 0; k < n; k++) fdBuf[k] = (FD[i * n + k] + (FD[(i + 1) * n + k] - FD[i * n + k]) * w) / (k % 4 === 3 ? 10000 : 200);
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, ns, ny, 0, gl.RGBA, gl.FLOAT, fdBuf);
    };
    function draw() {
      const W = cv.width, H = cv.height, as = W / H, F = J.f, bi = !!J.bend, fy = 20 * D2R, low = clamp((600 - cv.clientHeight) / 180, 0, 1); if (!W || !H) return;      // low: a phone, where hint and buttons need the room below the piece
      const open = bi ? S.th / Math.PI : 0, wide = bi ? F.w * Math.cos(S.th / 2) * (1 - open * .5) + 100 * open : F.w, half = Math.max(wide / as, F.h * 1.0) * (bi ? .56 : .70) * (1 + .07 * low) + 4, dist = half / Math.tan(fy / 2) / S.zoom;
      const VP = mul(persp(fy, as, dist * .4, dist + 400), new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -S.px, -S.py, -dist, 1])), M = mul(rotX(S.pit), rotY(S.yaw + (bi ? ease(open) * Math.PI / 2 : 0))), B = bi ? bend(S.th) : null;
      for (let c = 0; c < 4; c++) VP[1 + 4 * c] += .13 * low / S.zoom * VP[3 + 4 * c];
      const piv = bi ? [0, 0, 50 * Math.sin(S.th / 2) + F.z1 * .5] : [F.cx, F.cy, (F.z1 + J.b.z0) / 2];
      if (bi) setFold(S.th);
      gl.useProgram(P.p); gl.uniform1i(P.u('uFold'), 3); gl.uniformMatrix4fv(P.u('uVP'), false, VP); gl.uniformMatrix4fv(P.u('uM'), false, M); gl.uniform3fv(P.u('uPiv'), piv); gl.uniform3f(P.u('uEye'), S.px, S.py, dist); gl.uniform1f(P.u('uTh'), S.th); gl.uniform1f(P.u('uC'), B ? B.c : 0); gl.uniform1f(P.u('uExp'), look[3] || 1); gl.uniform3f(P.u('uLk'), look[0], look[1], look[2]); gl.uniform1i(P.u('uTn'), 0); gl.uniform1i(P.u('uTm'), 1); gl.uniform1i(P.u('uTc'), 2);
      LIGHTS.forEach((l, i) => { gl.uniform3fv(P.u(`uLc[${i}]`), l.c); gl.uniform3fv(P.u(`uLr[${i}]`), l.r); gl.uniform3fv(P.u(`uLu[${i}]`), l.u); gl.uniform4f(P.u(`uLi[${i}]`), l.w, l.h, l.p, l.t); });
      const all = () => parts.forEach(q => {
        gl.uniform1i(P.u('uKind'), bi ? (q.edge ? 2 : 1) : 0); gl.uniform1f(P.u('uSide'), q.side); gl.uniform1f(P.u('uEdge'), q.edge ? 1 : 0); gl.uniform1i(P.u('uHasC'), q.c ? 1 : 0);
        if (bi) { gl.uniform1f(P.u('uHalf'), 8); gl.uniform3fv(P.u('uB'), B.I); }
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, q.n0 || none); gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, q.m || none); gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, q.c || none); gl.bindVertexArray(q.va); gl.drawElements(gl.TRIANGLES, q.n, gl.UNSIGNED_INT, 0);
      });
      // shadow on the suede: a near dark core and a wide soft one
      gl.disable(gl.DEPTH_TEST); gl.viewport(0, 0, SW, SH); gl.clearColor(0, 0, 0, 1);
      const cast = (to, sx, sy, z, step, times) => { gl.useProgram(P.p); gl.bindFramebuffer(gl.FRAMEBUFFER, T[to].f); gl.clear(gl.COLOR_BUFFER_BIT); gl.uniform4f(P.u('uSh'), sx, sy, z, 1); all(); gl.useProgram(Pb.p); gl.uniform1i(Pb.u('uT'), 0); gl.activeTexture(gl.TEXTURE0); gl.bindVertexArray(empty); for (let i = 0; i < times; i++) [[step / SW, 0], [0, step / SH]].forEach((d, k) => { gl.bindFramebuffer(gl.FRAMEBUFFER, T[k ? to : 3].f); gl.bindTexture(gl.TEXTURE_2D, T[k ? 3 : to].x); gl.uniform2f(Pb.u('uD'), d[0], d[1]); gl.drawArrays(gl.TRIANGLES, 0, 3); }); };
      const deep = bi ? -62 : -46; cast(0, .55, -.62, deep, 1.1, 2); cast(1, .30, -.36, deep, 2.6, 2);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, W, H); gl.clearColor(.03, .024, .02, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.useProgram(Pg.p); gl.uniform1i(Pg.u('uT'), 0); gl.uniform1i(Pg.u('uS'), 1); gl.uniform1i(Pg.u('uS2'), 2); const ia = bgSize[0] / bgSize[1], z = 1 / (1 + (S.zoom - 1) * .35); gl.uniform2f(Pg.u('uFit'), (as > ia ? 1 : as / ia) * z, (as > ia ? ia / as : 1) * z);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, bg || none); gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, T[0].x); gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, T[1].x); gl.bindVertexArray(empty); gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.useProgram(P.p); gl.uniform4f(P.u('uSh'), 0, 0, 0, 0); gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL); all(); gl.bindVertexArray(null);
    }
    function tick(now) {
      raf = 0; if (dead || !ready) return; const dt = Math.min(.05, (now - last) / 1000 || .016); last = now; let more = false;
      if (S.go) { const g = S.go, k = clamp((now - g.t0) / g.ms, 0, 1), e = ease(k); S.yaw = g.a[0] + (g.b[0] - g.a[0]) * e; S.pit = g.a[1] + (g.b[1] - g.a[1]) * e; if (k >= 1) S.go = null; more = true; dirty = true; }
      else if (!drag && (Math.abs(S.vy) > .004 || Math.abs(S.vp) > .004)) { S.yaw += S.vy * dt; S.pit = clamp(S.pit + S.vp * dt, -80 * D2R, 80 * D2R); const f = Math.exp(-dt * 3.6); S.vy *= f; S.vp *= f; more = true; dirty = true; }
      if (Math.abs(S.zt - S.zoom) > .001) { S.zoom += (S.zt - S.zoom) * (1 - Math.exp(-dt * 11)); if (S.zt === 1) { S.px *= .85; S.py *= .85; } more = true; dirty = true; }
      if (S.fold) { const k = clamp((now - S.fold.t0) / S.fold.ms, 0, 1); S.th = S.fold.a + (S.fold.b - S.fold.a) * ease(k); if (k >= 1) S.fold = null; more = true; dirty = true; }
      if (dirty) { dirty = false; draw(); } if (more) ask();
    }
    const ask = () => { if (!raf && !dead) { raf = requestAnimationFrame(tick); } };
    const redraw = () => { dirty = true; if (!raf) last = performance.now(); ask(); };
    const turn = (y, p, ms = 900) => { S.vy = S.vp = 0; const w = Math.round((S.yaw - y) / (2 * Math.PI)) * 2 * Math.PI; S.go = { t0: performance.now(), ms: calm ? 1 : ms, a: [S.yaw, S.pit], b: [y + w, p] }; redraw(); };
    const size = () => { const r = root.getBoundingClientRect(), d = Math.min(window.devicePixelRatio || 1, 2), w = Math.round(r.width * d), h = Math.round(r.height * d); if (w && h && (w !== cv.width || h !== cv.height)) { cv.width = w; cv.height = h; if (ready) { draw(); } } };
    const ro = new ResizeObserver(size); ro.observe(root); size();

    /* ---- hand ---- */
    let drag = null; const ptr = new Map(); let pinch = 0;
    const zoomTo = z => { S.zt = clamp(z, 1, 3.4); redraw(); };
    const touched = () => { if (!S.touched) { S.touched = true; hint.classList.add('gone'); } S.go = null; };
    const on = (e, k, f, o) => { e.addEventListener(k, f, o); offs.push(() => e.removeEventListener(k, f, o)); }, offs = [];
    on(cv, 'pointerdown', e => { if (!ready || (e.pointerType === 'mouse' && e.button !== 0)) return; cv.setPointerCapture(e.pointerId); ptr.set(e.pointerId, [e.clientX, e.clientY]); touched(); S.vy = S.vp = 0; drag = { x: e.clientX, y: e.clientY, t: e.timeStamp }; if (ptr.size === 2) { const [a, b] = [...ptr.values()]; pinch = Math.hypot(a[0] - b[0], a[1] - b[1]) / S.zt; } root.classList.add('held'); });
    on(cv, 'pointermove', e => {
      if (!ptr.has(e.pointerId)) return; ptr.set(e.pointerId, [e.clientX, e.clientY]);
      if (ptr.size === 2) { const [a, b] = [...ptr.values()]; zoomTo(Math.hypot(a[0] - b[0], a[1] - b[1]) / pinch); return; }
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y, dt = Math.max(1, e.timeStamp - drag.t) / 1000, g = 3.6 / cv.clientWidth / Math.sqrt(S.zoom); S.yaw += dx * g; S.pit = clamp(S.pit + dy * g, -80 * D2R, 80 * D2R); const k = .35; S.vy += (dx * g / dt - S.vy) * k; S.vp += (dy * g / dt - S.vp) * k; drag = { x: e.clientX, y: e.clientY, t: e.timeStamp }; redraw();
    });
    const up = e => { if (!ptr.delete(e.pointerId)) return; if (ptr.size) { const q = [...ptr.values()][0]; drag = { x: q[0], y: q[1], t: e.timeStamp }; return; } if (drag && e.timeStamp - drag.t > 60 || calm) S.vy = S.vp = 0; S.vy = clamp(S.vy, -7, 7); S.vp = clamp(S.vp, -4, 4); drag = null; root.classList.remove('held'); redraw(); };
    on(cv, 'pointerup', up); on(cv, 'pointercancel', up);
    on(cv, 'wheel', e => { if (!ready || !(e.ctrlKey || S.touched)) return; e.preventDefault(); zoomTo(S.zt * Math.exp(-e.deltaY * (e.ctrlKey ? .01 : .0014))); }, { passive: false });
    on(cv, 'pointerleave', () => { if (!ptr.size) S.touched = false; });
    on(cv, 'dblclick', () => zoomTo(S.zt > 1.4 ? 1 : 2.2));
    on(cv, 'keydown', e => { const s = 14 * D2R, K = { ArrowLeft: [-s, 0], ArrowRight: [s, 0], ArrowUp: [0, -s], ArrowDown: [0, s] }[e.key]; if (K) { e.preventDefault(); touched(); turnBy(K[0], K[1]); } else if (e.key === '+' || e.key === '=') zoomTo(S.zt * 1.25); else if (e.key === '-') zoomTo(S.zt / 1.25); else if (e.key === 'Home') { e.preventDefault(); reset(); } });
    const turnBy = (y, p) => { S.go = { t0: performance.now(), ms: calm ? 1 : 260, a: [S.yaw, S.pit], b: [S.yaw + y, clamp(S.pit + p, -80 * D2R, 80 * D2R)] }; redraw(); };
    const reset = () => { S.zt = 1; turn(-24 * D2R, 14 * D2R); };
    on(cv, 'webglcontextlost', e => { e.preventDefault(); fail(); });
    on(document, 'visibilitychange', () => { if (!document.hidden) redraw(); });

    /* ---- buttons ---- */
    const icon = { in: 'M12 5v14M5 12h14', out: 'M5 12h14' };
    const button = (cls, html, f) => { const b = document.createElement('button'); b.type = 'button'; b.className = 'v3d-btn ' + cls; b.innerHTML = html; b.addEventListener('click', f); bar.appendChild(b); return b; };
    const svg = d => `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="${d}"/></svg>`;
    const bF = button('', '', () => { hint.classList.add('gone'); turn(-14 * D2R, 10 * D2R); }), bB = button('', '', () => { hint.classList.add('gone'); turn(166 * D2R, 10 * D2R); });
    let bO = null, shut = false; const bOut = button('v3d-sq', svg(icon.out), () => zoomTo(S.zt / 1.45)), bIn = button('v3d-sq', svg(icon.in), () => zoomTo(S.zt * 1.45));
    const words = () => {
      cv.setAttribute('aria-label', t('viewer3d.aria')); wait.querySelector('span').textContent = t('viewer3d.loading'); hint.textContent = t('viewer3d.hint');
      bF.textContent = t('viewer3d.front'); bB.textContent = t('viewer3d.back'); bIn.setAttribute('aria-label', t('viewer3d.zoomIn')); bOut.setAttribute('aria-label', t('viewer3d.zoomOut')); if (bO) bO.textContent = t(shut ? 'viewer3d.open' : 'viewer3d.close');
    };
    words();
    const fail = () => { if (dead) return; root.classList.remove('on'); root.classList.add('bad'); wait.querySelector('span').textContent = t('viewer3d.error'); opt.onError?.(); };

    /* ---- data ---- */
    (async () => {
      const f = n => `${base}${id}-${n}`; J = await grab(`${base}${id}.json`, 'json'); const bi = !!J.bend, E = bi ? ['er', 'el'] : ['edge'], en = bi ? ['er', 'el'] : ['e'], names = ['f-n.jpg', 'b-n.jpg', 'f-m.jpg', 'b-m.jpg', ...en.flatMap(k => [k + '-n.jpg', k + '-m.jpg'])], hasC = (J.col || []);
      const [hf, hb, fd, ground, ...im] = await Promise.all([grab(f('f-h.bin'), 'arrayBuffer'), grab(f('b-h.bin'), 'arrayBuffer'), bi ? grab(f('fold.bin'), 'arrayBuffer') : null, loadImage(base + 'zemin.jpg'), ...names.map(n => loadImage(f(n))), ...hasC.map(v => loadImage(f(v + '-c.jpg')))]); if (dead) return;
      const T_ = Object.fromEntries(names.map((n, i) => [n, im[i]])), C_ = Object.fromEntries(hasC.map((v, i) => [v, im[names.length + i]])), mp = { mip: true }, loop = bi ? null : outline(J), rc = d => (bi ? [d.w / 2 - .62, d.h / 2 - .62] : null);
      if (fd) FD = new Int16Array(fd);
      bg = tex(ground, mp); bgSize = [ground.naturalWidth, ground.naturalHeight];
      for (const [v, s, h] of [['f', 1, hf], ['b', -1, hb]]) { parts.push(part(faceMesh(J[v], new Uint16Array(h), s, loop, rc(J[v])), { side: s, v, n0: tex(T_[v + '-n.jpg'], mp), m: tex(T_[v + '-m.jpg'], mp), c: C_[v] ? tex(C_[v], mp) : null })); await new Promise(r => setTimeout(r)); if (dead) return; }
      E.forEach((k, i) => parts.push(part(bi ? rimMesh(J[k], i ? -1 : 1, i ? 0 : J.lz) : edgeMesh(J[k]), { side: 1, edge: true, n0: tex(T_[en[i] + '-n.jpg'], { mip: true, max: 3 }), m: tex(T_[en[i] + '-m.jpg'], { mip: true, max: 2 }) })));
      if (bi) { S.th = S.tt = .62; bO = document.createElement('button'); bO.type = 'button'; bO.className = 'v3d-btn'; bO.addEventListener('click', () => { hint.classList.add('gone'); shut = !shut; S.fold = { t0: performance.now(), ms: calm ? 1 : 1500, a: S.th, b: shut ? Math.PI * .985 : .62 }; words(); redraw(); }); bar.insertBefore(bO, bOut); words(); }
      ready = 1; if (opt.pose) Object.assign(S, opt.pose); size(); draw(); root.classList.add('on');
      if (!calm && !opt.pose) { S.yaw = -70 * D2R; S.pit = 24 * D2R; turn(-24 * D2R, 14 * D2R, 1700); }
      const big = opt.hd !== false && gl.getParameter(gl.MAX_TEXTURE_SIZE) >= 4096 && !(navigator.connection && navigator.connection.saveData) && cv.width >= 700;
      if (big) for (const q of parts.filter(x => !x.edge)) { const i = await loadImage(f(q.v + '-n-hd.jpg')); if (dead) return; const old = q.n0; q.n0 = tex(i, mp); gl.deleteTexture(old); redraw(); await new Promise(r => setTimeout(r, 60)); }
      root.dataset.state = 'full';
    })().catch(e => { console.error('3D:', e); fail(); });

    return { destroy() { dead = true; cancelAnimationFrame(raf); ro.disconnect(); offs.forEach(f => f()); gl.getExtension('WEBGL_lose_context')?.loseContext(); root.innerHTML = ''; root.classList.remove('v3d', 'on', 'bad', 'held'); }, words, pose(o) { Object.assign(S, { go: null, vy: 0, vp: 0 }, o); if (o.zoom) S.zt = o.zoom; draw(); }, lights: LIGHTS };
  }

  return { mount, supported };
})();
