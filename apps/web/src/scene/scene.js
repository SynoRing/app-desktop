/* Syno Ring halftone scenes: a small ray-marcher that samples a 3D scene on a
   dot lattice, in the manner of the synolabs.org hero film.
   Scenes: worn (ring on a hand), resting (ring lying on a surface), charging (ring on its dock). */
const root = globalThis;
export const SynoScene = (function () {
  var DEG = Math.PI / 180;
  var K = 0.6; // smooth-union radius between skin parts
  var hitPrim = null;

  function norm(v) {
    var l = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]) || 1;
    return [v[0] / l, v[1] / l, v[2] / l];
  }
  function cross(a, b) {
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  }
  function smooth(a, b, x) {
    var t = Math.min(1, Math.max(0, (x - a) / (b - a)));
    return t * t * (3 - 2 * t);
  }
  // Camera rotation: yaw about y, then pitch about x (positive looks from above), then roll about z.
  function camera(yaw, pitch, roll) {
    var cy = Math.cos(yaw), sy = Math.sin(yaw), cx = Math.cos(pitch), sx = Math.sin(pitch), cz = Math.cos(roll), sz = Math.sin(roll);
    return function (v) {
      var x = v[0] * cy + v[2] * sy, y = v[1], z = -v[0] * sy + v[2] * cy;
      var y2 = y * cx - z * sx, z2 = y * sx + z * cx;
      return [x * cz - y2 * sz, x * sz + y2 * cz, z2];
    };
  }

  // ---- primitives (built in world space, stored in view space) ----
  function Stage(rot, target) {
    this.rot = rot;
    this.target = target;
    this.prims = [];
  }
  Stage.prototype.pt = function (v) {
    return this.rot([v[0] - this.target[0], v[1] - this.target[1], v[2] - this.target[2]]);
  };
  // A capsule from a to b. With r2 it tapers from r at a to r2 at b; k is how softly it melts into other skin.
  Stage.prototype.cap = function (a, b, r, mat, soft, r2, k) {
    var A = this.pt(a), B = this.pt(b);
    if (r2 === undefined) r2 = r;
    this.prims.push({ t: 0, ax: A[0], ay: A[1], az: A[2], bx: B[0], by: B[1], bz: B[2], r: r, dr: r2 - r, br: Math.max(r, r2), k: k || K, mat: mat, soft: soft, fx: null });
  };
  // kind: 1 band [R, halfThickness, halfWidth, round] (axis = uy), 2 rounded cylinder [R, halfHeight, round],
  //       3 rounded box [hx, hy, hz, round], 4 dock [R, halfHeight, round, dishR, dishDepth], 5 sphere [r]
  Stage.prototype.loc = function (kind, c, uy, ux, q, mat, soft, fx) {
    var C = this.pt(c), Y = this.rot(norm(uy));
    var seed = ux || (Math.abs(uy[0]) < 0.9 ? [1, 0, 0] : [0, 0, 1]);
    var Z = norm(cross(this.rot(norm(seed)), Y));
    var X = cross(Y, Z);
    var br = kind === 1 ? q[0] + q[1] + q[2] + q[3]
      : kind === 3 ? Math.sqrt(q[0] * q[0] + q[1] * q[1] + q[2] * q[2]) + q[3]
      : kind === 5 ? q[0]
      : Math.sqrt(q[0] * q[0] + q[1] * q[1]) + q[2];
    this.prims.push({ t: kind, cx: C[0], cy: C[1], cz: C[2], X: X, Y: Y, Z: Z, q: q, br: br, k: K, mat: mat, soft: soft, fx: fx || null });
  };

  function round2(dx, dy, r) {
    var ox = dx > 0 ? dx : 0, oy = dy > 0 ? dy : 0;
    return Math.sqrt(ox * ox + oy * oy) + Math.min(Math.max(dx, dy), 0) - r;
  }
  function primDist(p, x, y, z) {
    if (p.t === 0) {
      var pax = x - p.ax, pay = y - p.ay, paz = z - p.az;
      var bax = p.bx - p.ax, bay = p.by - p.ay, baz = p.bz - p.az;
      var h = (pax * bax + pay * bay + paz * baz) / (bax * bax + bay * bay + baz * baz);
      h = h < 0 ? 0 : h > 1 ? 1 : h;
      var ex = pax - bax * h, ey = pay - bay * h, ez = paz - baz * h;
      return Math.sqrt(ex * ex + ey * ey + ez * ez) - p.r - p.dr * h;
    }
    var dx = x - p.cx, dy = y - p.cy, dz = z - p.cz, q = p.q;
    var lx = dx * p.X[0] + dy * p.X[1] + dz * p.X[2];
    var ly = dx * p.Y[0] + dy * p.Y[1] + dz * p.Y[2];
    var lz = dx * p.Z[0] + dy * p.Z[1] + dz * p.Z[2];
    if (p.t === 1) return round2(Math.abs(Math.sqrt(lx * lx + lz * lz) - q[0]) - q[1], Math.abs(ly) - q[2], q[3]);
    if (p.t === 2) return round2(Math.sqrt(lx * lx + lz * lz) - q[0], Math.abs(ly) - q[1], q[2]);
    if (p.t === 3) {
      var bx = Math.abs(lx) - q[0], by = Math.abs(ly) - q[1], bz = Math.abs(lz) - q[2];
      var ox = bx > 0 ? bx : 0, oy = by > 0 ? by : 0, oz = bz > 0 ? bz : 0;
      return Math.sqrt(ox * ox + oy * oy + oz * oz) + Math.min(Math.max(bx, Math.max(by, bz)), 0) - q[3];
    }
    if (p.t === 4) {
      var rad = Math.sqrt(lx * lx + lz * lz);
      var body = round2(rad - q[0], Math.abs(ly) - q[1], q[2]);
      var dish = round2(rad - q[3], Math.abs(ly - q[1] - q[2]) - q[4], 0.04);
      return Math.max(body, -dish);
    }
    return Math.sqrt(lx * lx + ly * ly + lz * lz) - q[0];
  }

  var cand = [];
  var nCand = 0;
  function sceneDist(x, y, z) {
    var soft = 1e9, hard = 1e9, softPrim = null, softBest = 1e9, hardPrim = null;
    for (var i = 0; i < nCand; i++) {
      var p = cand[i], d = primDist(p, x, y, z);
      if (p.soft) {
        if (d < softBest) { softBest = d; softPrim = p; }
        var k = p.k, h = k - Math.abs(soft - d);
        h = h > 0 ? h / k : 0;
        soft = Math.min(soft, d) - h * h * k * 0.25;
      } else if (d < hard) { hard = d; hardPrim = p; }
    }
    if (soft < hard) { hitPrim = softPrim; return soft; }
    hitPrim = hardPrim;
    return hard;
  }

  function hash(i, j) {
    var s = Math.sin(i * 127.1 + j * 311.7) * 43758.5453;
    return s - Math.floor(s);
  }

  // Sample the scene on a hex lattice. Fills grid.b (brightness) and grid.m (material).
  // opts.view overrides the scene's own camera; opts.plain leaves out the grain, for looking at the model itself.
  function render(scene, grid, t, opts) {
    var S = scene(t, opts && opts.view), plain = opts && opts.plain;
    var prims = S.prims, L = S.light, n = prims.length;
    var Hx = L[0], Hy = L[1], Hz = L[2] + 1;
    var hl = Math.sqrt(Hx * Hx + Hy * Hy + Hz * Hz);
    Hx /= hl; Hy /= hl; Hz /= hl;
    var scale = S.height / grid.h; // world units per lattice unit
    // The picture is sized by the canvas height. On a canvas too narrow for it, it shrinks until its width fits,
    // so that it is never cut off at the sides.
    if (S.aspect && grid.w * scale < S.height * S.aspect) scale = S.height * S.aspect / grid.w;
    var G = S.ground;
    var edgeX = grid.w / 2 * scale, edgeY = grid.h / 2 * scale;
    // Rays that pass close by a soft-edged scene leave small dots, so its outline tapers off as the film's does.
    var halo = S.soften ? grid.dx * scale * S.soften : 0;
    var k = 0;
    for (var j = 0; j < grid.rows; j++) {
      var y = (grid.h / 2 - j * grid.dy) * scale + (S.shiftY || 0);
      for (var i = 0; i < grid.cols; i++, k++) {
        var x = (-grid.w / 2 + (i + (j & 1) * 0.5) * grid.dx) * scale + (S.shiftX || 0);
        var zTop = -1e9, zBot = 1e9;
        nCand = 0;
        for (var c = 0; c < n; c++) {
          var p = prims[c], m = p.soft ? p.k : 0.05, hi, lo;
          if (m < halo) m = halo;
          if (p.t === 0) {
            var bax = p.bx - p.ax, bay = p.by - p.ay, pax = x - p.ax, pay = y - p.ay;
            var den = bax * bax + bay * bay;
            var h = den > 1e-9 ? (pax * bax + pay * bay) / den : 0;
            h = h < 0 ? 0 : h > 1 ? 1 : h;
            var ex = pax - bax * h, ey = pay - bay * h, rr = p.br + m;
            if (ex * ex + ey * ey > rr * rr) continue;
            hi = Math.max(p.az, p.bz) + p.br; lo = Math.min(p.az, p.bz) - p.br;
          } else {
            var ddx = x - p.cx, ddy = y - p.cy, br = p.br + m;
            if (ddx * ddx + ddy * ddy > br * br) continue;
            hi = p.cz + p.br; lo = p.cz - p.br;
          }
          cand[nCand++] = p;
          if (hi > zTop) zTop = hi;
          if (lo < zBot) zBot = lo;
        }
        var b = 0, mat = 0, hit = false, z = zTop + 0.05, depth = 0, near = 1e9;
        if (nCand) {
          for (var s = 0; s < 64; s++) {
            var d = sceneDist(x, y, z);
            if (d < 0.012) { hit = true; break; }
            if (d < near) near = d;
            z -= d;
            if (z < zBot - 0.1) break;
          }
        }
        if (hit) {
          var prim = hitPrim, e = 0.02;
          depth = z;
          var d1 = sceneDist(x + e, y - e, z - e), d2 = sceneDist(x - e, y - e, z + e);
          var d3 = sceneDist(x - e, y + e, z - e), d4 = sceneDist(x + e, y + e, z + e);
          var nx = d1 - d2 - d3 + d4, ny = -d1 - d2 + d3 + d4, nz = -d1 + d2 - d3 + d4;
          var nl = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
          nx /= nl; ny /= nl; nz /= nl;
          var dif = nx * L[0] + ny * L[1] + nz * L[2];
          dif = dif > 0 ? dif : 0;
          var rim = 1 - (nz > 0 ? nz : 0);
          var spec = nx * Hx + ny * Hy + nz * Hz;
          spec = spec > 0 ? spec : 0;
          mat = prim.mat;
          if (mat === 1) b = 0.13 + 0.62 * dif + 0.85 * Math.pow(spec, 22) + 0.18 * rim * rim;
          else if (mat === 2) b = 0.07 + 0.36 * dif + 0.2 * rim * rim * rim + 0.25 * Math.pow(spec, 40);
          else if (mat === 3) b = 1;
          else {
            // A weak second light from the right keeps the shaded side of the hand readable.
            var fill = nx * 0.55 + ny * 0.2 + nz * 0.81;
            b = 0.03 + 0.8 * Math.pow(dif, 1.25) + 0.16 * (fill > 0 ? fill : 0) + 0.24 * rim * rim * rim;
            if (S.skin) b *= S.skin; // held back a little, so the ring is the brightest thing on the hand
          }
          if (S.ao && mat !== 1) {
            // Creases and whatever sits close above the surface, the ring on its finger included, darken it.
            var o1 = sceneDist(x + nx * 0.25, y + ny * 0.25, z + nz * 0.25) / 0.25, o2 = sceneDist(x + nx * 0.8, y + ny * 0.8, z + nz * 0.8) / 0.8;
            var open = 0.45 * (o1 > 1 ? 1 : o1) + 0.55 * (o2 > 1 ? 1 : o2);
            b *= 1 - S.ao * (1 - (open > 0 ? open : 0));
          }
          if (prim.fx) {
            var qx = x - prim.cx, qy = y - prim.cy, qz = z - prim.cz;
            b = prim.fx(b, qx * prim.X[0] + qy * prim.X[1] + qz * prim.X[2], qx * prim.Y[0] + qy * prim.Y[1] + qz * prim.Y[2], qx * prim.Z[0] + qy * prim.Z[1] + qz * prim.Z[2]);
          }
        } else if (near < halo) {
          b = 0.2 * (1 - near / halo);
          depth = z;
        } else if (G) {
          var gz = G.p[2] - (G.n[0] * (x - G.p[0]) + G.n[1] * (y - G.p[1])) / G.n[2];
          var gx = x - G.p[0], gy = y - G.p[1], gzz = gz - G.p[2];
          b = G.fn(Math.sqrt(gx * gx + gy * gy + gzz * gzz));
          depth = gz;
        }
        if (b > 0) {
          if (S.fade) b *= S.fade(x, y, depth);
          b *= smooth(edgeX, edgeX * 0.86, Math.abs(x)) * smooth(edgeY, edgeY * 0.9, Math.abs(y));
          var hsh = hash(i, j);
          if (!plain) {
            b *= 0.8 + 0.4 * hsh;
            b *= 0.93 + 0.07 * Math.sin(t * 2.1 + hsh * 40);
            // Dim regions thin out, as the film's do.
            if (b < 0.2 && hash(j + 17, i + 3) > b * 5) b = 0;
          }
        }
        grid.b[k] = b > 1 ? 1 : b;
        grid.m[k] = mat;
      }
    }
  }

  // ---- scenes ----
  var RING = [1.1, 0.11, 0.24, 0.05]; // band: mid radius, half thickness, half width, edge rounding (cm)

  // The worn ring sits on a modelled right hand that points, in the pose of the site's first shot. The hand keeps
  // still; the view drifts a little, so the ring reads as the solid band it is. Lengths in cm, angles in degrees.
  // Hand frame: x toward the little finger (the thumb is at -x), y toward the fingertips, z out of the back of the hand.
  var HAND = {
    // base: the knuckle. len: the three bones. rad: at the knuckle, the two joints and the tip.
    // curl: how far each joint is bent toward the palm. lean: sideways, toward the little finger.
    fingers: [
      { base: [-2.6, 9.0, 0.05], lean: -3, len: [4.3, 2.55, 2.0], rad: [0.98, 0.92, 0.81, 0.7], curl: [9, 9, 6] },
      { base: [-0.65, 9.3, 0.2], lean: -1, len: [4.7, 2.9, 2.1], rad: [1.02, 0.95, 0.84, 0.72], curl: [72, 100, 62] },
      { base: [1.25, 8.8, 0.05], lean: 1, len: [4.3, 2.7, 2.1], rad: [0.96, 0.88, 0.78, 0.67], curl: [78, 100, 62] },
      { base: [2.95, 7.9, -0.35], lean: 4, len: [3.4, 2.0, 1.9], rad: [0.86, 0.78, 0.69, 0.59], curl: [82, 98, 60] },
    ],
    // Where each finger's palm bone starts, at the wrist.
    carpus: [[-1.9, 0.9, 0], [-0.6, 0.9, 0.1], [0.7, 0.8, 0.05], [1.9, 0.7, -0.1]],
    // The thumb lies under the index finger, along the curled middle finger: its root, two joints and tip.
    thumb: { at: [[-2.2, 2.6, -2.0], [-3.6, 6.0, -3.2], [-3.2, 8.8, -3.9], [-2.7, 10.3, -5.5]], rad: [1.6, 1.22, 1.1, 0.92] },
    // The ring, 45% of the way along the index finger's first bone. Drawn a little wider than the ring lying on the
    // table, so that it stays legible at this scale: half thickness, half width, edge rounding.
    ringAt: 0.45, band: [0.12, 0.32, 0.06],
    look: [-2.2, 8.6, -1.9],
  };
  function worn(t, view) {
    var v = view || [32 + 8 * Math.sin(t * 0.45), 13 + 2.5 * Math.sin(t * 0.33 + 1), -5, 14.5];
    var cam = camera(v[0] * DEG, v[1] * DEG, v[2] * DEG);
    // With no turn of the camera the hand is seen from the thumb's side: fingers to the left, back of the hand up.
    var st = new Stage(function (p) { return cam([-p[1], p[2], -p[0]]); }, HAND.look);
    var F = HAND.fingers, T = HAND.thumb, f;

    // Forearm, flattened, bent back a little at the wrist.
    st.cap([-1.2, 0.9, -0.5], [-1.4, -15, 1.6], 1.8, 0, true, 2.2, 0.9);
    st.cap([1.2, 0.9, -0.5], [1.4, -15, 1.6], 1.75, 0, true, 2.1, 0.9);
    // Palm: a slab, a bone to each knuckle, the ball of the thumb, the web between thumb and index, the heel of the hand.
    st.loc(3, [0.15, 4.7, -0.4], [0, 1, 0], [1, 0, 0], [2.3, 2.9, 0.2, 0.95], 0, true);
    for (f = 0; f < 4; f++) st.cap(HAND.carpus[f], F[f].base, 1.1, 0, true, F[f].rad[0] + 0.05, 0.6);
    st.cap(T.at[0], T.at[1], T.rad[0], 0, true, T.rad[1], 0.6);
    st.cap([-2.5, 3.6, -1.1], [-2.9, 7.0, -1.3], 1.25, 0, true, 0.95, 0.6);
    st.cap([2.3, 1.4, -1.0], [2.8, 6.2, -1.0], 1.35, 0, true, 1.0, 0.6);
    st.cap([-0.4, 2.0, -1.2], [0.2, 6.6, -0.9], 1.2, 0, true, 0.9, 0.6);

    st.cap(T.at[1], T.at[2], T.rad[1], 0, true, T.rad[2], 0.3);
    st.cap(T.at[2], T.at[3], T.rad[2], 0, true, T.rad[3], 0.3);
    for (f = 0; f < 4; f++) {
      var p = F[f].base, bend = 0, lean = F[f].lean * DEG;
      for (var g = 0; g < 3; g++) {
        bend += F[f].curl[g] * DEG;
        var d = [Math.sin(lean) * Math.cos(bend), Math.cos(lean) * Math.cos(bend), -Math.sin(bend)], len = F[f].len[g];
        var q = [p[0] + d[0] * len, p[1] + d[1] * len, p[2] + d[2] * len];
        st.cap(p, q, F[f].rad[g], 0, true, F[f].rad[g + 1], 0.3);
        if (f === 0 && g === 0) {
          // The band's inner face sits just inside the skin, so the finger fills it.
          var along = len * HAND.ringAt, B = HAND.band, skin = F[0].rad[0] + (F[0].rad[1] - F[0].rad[0]) * HAND.ringAt;
          st.loc(1, [p[0] + d[0] * along, p[1] + d[1] * along, p[2] + d[2] * along], d, null, [skin - 0.02 + B[0] + B[2], B[0], B[1], B[2]], 1, false,
            function (b) { return 0.3 + 0.8 * b; });
        }
        p = q;
      }
    }

    var wrist = st.pt([0, 0, 0]), up = st.rot([0, 1, 0]);
    return {
      prims: st.prims, light: norm([-0.5, 0.62, 0.6]), height: v[3], aspect: 1.2, ground: null, ao: 0.75, soften: 0.8, skin: 0.92,
      // The forearm dissolves the further it runs from the wrist.
      fade: function (x, y, z) {
        return smooth(-7.5, -1, (x - wrist[0]) * up[0] + (y - wrist[1]) * up[1] + (z - wrist[2]) * up[2]);
      },
    };
  }

  function resting(t) {
    var rot = camera(0, 40 * DEG, -16 * DEG);
    var st = new Stage(rot, [0, 0.25, 0]);
    st.loc(1, [0, RING[2] + RING[3], 0], [0, 1, 0], null, RING, 1, false);
    var a = t * 0.4, breath = 0.55 + 0.45 * Math.sin(t * 0.8);
    return {
      prims: st.prims, light: norm(rot(norm([Math.cos(a), 0.8, Math.sin(a)]))), height: 5.6, aspect: 0.92,
      ground: {
        p: st.pt([0, 0, 0]), n: rot([0, 1, 0]),
        fn: function (rho) {
          if (rho < 0.9) return 0.05;
          var w = 0.5 + 0.5 * Math.cos(rho * 4.4 - t * 0.9);
          return (0.1 + 0.34 * breath) * Math.exp(-(rho - 1.2) / 1.5) * w * w * w;
        },
      },
      fade: null,
    };
  }

  function charging(t) {
    var rot = camera((24 + 12 * Math.sin(t * 0.3)) * DEG, 37 * DEG, -12 * DEG);
    var st = new Stage(rot, [0, 0.7, 0]);
    var top = 1.4, dish = 0.2;
    st.loc(4, [0, 0.7, 0], [0, 1, 0], null, [2.5, 0.55, 0.15, 1.5, dish], 2, false);
    st.loc(1, [0, top - dish * 2 + RING[2] + RING[3], 0], [0, 1, 0], [1, 0, 0], RING, 1, false, function (b, lx, ly, lz) {
      // A band of light travels round the ring while it charges.
      var w = 0.5 + 0.5 * Math.cos(Math.atan2(lz, lx) - t * 1.9);
      return b * (0.5 + 0.5 * w) + 0.55 * w * w * w * w * w * w;
    });
    var cable = [[-0.4, 0.55, -2.5], [-0.7, 0.3, -3.8], [-1.6, 0.2, -5.2], [-3.2, 0.2, -6.4], [-5.6, 0.2, -7.2], [-9, 0.2, -7.6]];
    for (var s = 1; s < cable.length; s++) st.cap(cable[s - 1], cable[s], 0.19, 2, false);
    var pulse = 0.5 + 0.5 * Math.sin(t * 2.2);
    st.loc(5, [1.0, 0.75, 2.46], [0, 1, 0], null, [0.17], 3, false, function () { return 0.55 + 0.45 * pulse; });
    return {
      prims: st.prims, light: norm([-0.5, 0.62, 0.6]), height: 9.6, aspect: 0.92,
      ground: {
        p: st.pt([0, 0, 0]), n: rot([0, 1, 0]),
        fn: function (rho) {
          if (rho < 2.75) return 0;
          var w = 0.5 + 0.5 * Math.cos(rho * 2.8 - t * 2.4);
          return 0.5 * Math.exp(-(rho - 2.75) / 2.0) * w * w * w * w;
        },
      },
      // The cable and the ripples dissolve before they reach the frame.
      fade: function (x, y) { return 1 - smooth(3.3, 5.0, Math.sqrt(x * x + y * y * 0.8)); },
    };
  }

  var SCENES = { worn: worn, resting: resting, charging: charging };

  // The site's spectrum: .hero-art::after in synolabs.org's style.css.
  var STOPS = [[0.14, 255, 255, 255], [0.28, 169, 242, 211], [0.42, 143, 220, 247], [0.58, 122, 168, 255], [0.76, 243, 163, 216], [0.94, 255, 133, 99]];
  function spectrum(u) {
    if (u <= STOPS[0][0]) return STOPS[0].slice(1);
    for (var i = 1; i < STOPS.length; i++) {
      if (u <= STOPS[i][0]) {
        var a = STOPS[i - 1], b = STOPS[i], k = (u - a[0]) / (b[0] - a[0]);
        return [a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k, a[3] + (b[3] - a[3]) * k];
      }
    }
    return STOPS[STOPS.length - 1].slice(1);
  }

  function makeGrid(w, h, pitch) {
    var dy = pitch * 0.866, cols = Math.ceil(w / pitch) + 1, rows = Math.ceil(h / dy) + 1;
    return { w: w, h: h, dx: pitch, dy: dy, cols: cols, rows: rows, b: new Float32Array(cols * rows), m: new Uint8Array(cols * rows) };
  }

  // Each dot: x, y, radius, alpha and colour, for whatever surface draws it.
  function eachDot(grid, fn) {
    var k = 0, rMax = grid.dx * 0.47;
    for (var j = 0; j < grid.rows; j++) {
      var y = j * grid.dy;
      for (var i = 0; i < grid.cols; i++, k++) {
        var b = grid.b[k];
        if (b < 0.035) continue;
        var x = (i + (j & 1) * 0.5) * grid.dx;
        fn(x, y, rMax * (0.14 + 0.86 * Math.pow(b, 0.62)), 0.38 + 0.62 * b, grid.m[k], x / grid.w);
      }
    }
  }

  function mount(canvas, name) {
    var scene = SCENES[name] || worn;
    var fine = scene === worn ? 170 : 150; // the hand is drawn on a finer lattice, to keep the ring legible
    // Changing scene: the dots of the old picture shrink away in a scattered order, then those of the new one grow.
    // `shown` runs from 1 (all there) to 0 (all gone); `next` is the scene waiting for the old one to be gone.
    var shown = 1, next = null, onSwitch = null;
    function switchNow() {
      scene = next;
      fine = scene === worn ? 170 : 150;
      grid = null;
      next = null;
      if (onSwitch) onSwitch();
      onSwitch = null;
    }
    var ctx = canvas.getContext('2d');
    var grid = null, ratio = 1, raf = 0, playing = false, seen = true, clock = 2.4, last = 0, gap = 45, tones = [], whites = [];
    function fit() {
      var w = canvas.clientWidth, h = canvas.clientHeight;
      if (!w || !h) return false;
      ratio = Math.min(2, root.devicePixelRatio || 1);
      if (grid && grid.w === w && grid.h === h && canvas.width === Math.round(w * ratio)) return true;
      canvas.width = Math.round(w * ratio);
      canvas.height = Math.round(h * ratio);
      grid = makeGrid(w, h, Math.max(6.5, w / fine));
      tones = []; whites = [];
      for (var i = 0; i <= 64; i++) {
        var c = spectrum(i / 64);
        tones.push('rgb(' + Math.round(c[0]) + ',' + Math.round(c[1]) + ',' + Math.round(c[2]) + ')');
        whites.push('rgb(' + Math.round(c[0] * 0.3 + 178) + ',' + Math.round(c[1] * 0.3 + 178) + ',' + Math.round(c[2] * 0.3 + 178) + ')');
      }
      return true;
    }
    function paint() {
      if (!fit()) return;
      render(scene, grid, clock);
      if (shown < 1) {
        for (var q = 0, row = 0; row < grid.rows; row++) {
          for (var col = 0; col < grid.cols; col++, q++) {
            if (!grid.b[q]) continue;
            // Each dot has its own moment to go, spread over the first two thirds of the change.
            var part = shown * 1.6 - hash(col + 5, row + 11) * 0.6;
            grid.b[q] *= part <= 0 ? 0 : part >= 1 ? 1 : part * part;
          }
        }
      }
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      ctx.clearRect(0, 0, grid.w, grid.h);
      eachDot(grid, function (x, y, r, alpha, mat, u) {
        var idx = Math.round(Math.min(1, Math.max(0, u)) * 64);
        ctx.globalAlpha = alpha;
        ctx.fillStyle = mat === 1 || mat === 3 ? whites[idx] : tones[idx];
        ctx.beginPath();
        ctx.arc(x, y, r, 0, 6.2832);
        ctx.fill();
      });
    }
    function frame(now) {
      raf = root.requestAnimationFrame(frame);
      if (!seen || root.document.hidden || now - last < (shown < 1 || next ? 30 : gap)) return;
      var step = Math.min(0.12, (now - last) / 1000);
      clock += step;
      last = now;
      if (next) {
        shown -= step / 0.4;
        if (shown <= 0) { shown = 0; switchNow(); }
      } else if (shown < 1) {
        shown = Math.min(1, shown + step / 0.6);
      }
      paint();
      // Keep the drawing to about a third of the time available.
      gap = Math.max(45, Math.min(120, (root.performance.now() - now) * 3));
    }
    var watcher = null;
    if (root.IntersectionObserver) {
      watcher = new root.IntersectionObserver(function (entries) { seen = entries[entries.length - 1].isIntersecting; });
      watcher.observe(canvas);
    }
    var sizer = null;
    if (root.ResizeObserver) {
      sizer = new root.ResizeObserver(function () { if (!playing) paint(); });
      sizer.observe(canvas);
    }
    paint();
    return {
      // Change to another scene. `switched` is called at the moment the old picture is gone, which is when the
      // page may resize the canvas for the new one.
      show: function (name, switched) {
        var target = SCENES[name] || worn;
        if (target === scene && !next) return;
        next = target === scene ? null : target;
        onSwitch = next ? switched : null;
        if (!next) return;
        if (!playing) {
          // Nothing is moving (paused, or the system asks for less motion): change at once.
          shown = 1;
          switchNow();
          root.requestAnimationFrame(paint);
        }
      },
      play: function () {
        if (playing) return;
        playing = true;
        last = root.performance.now();
        raf = root.requestAnimationFrame(frame);
      },
      pause: function () {
        playing = false;
        root.cancelAnimationFrame(raf);
      },
      destroy: function () {
        playing = false;
        root.cancelAnimationFrame(raf);
        if (watcher) watcher.disconnect();
        if (sizer) sizer.disconnect();
      },
    };
  }

  var api = { mount: mount, scenes: SCENES, render: render, makeGrid: makeGrid, eachDot: eachDot, spectrum: spectrum };
  return api;
})();
