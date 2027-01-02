import vm from 'node:vm';

// DOMPoint, DOMRect, DOMQuad and DOMMatrix (CSSWG Geometry Interfaces), written as page code
export const GEOMETRY = new vm.Script(`(() => {
  const num = (v, or) => (v === undefined ? or : Number(v));
  const fields = (Class, names, writable) => {
    for (const n of names) Object.defineProperty(Class.prototype, n, {
      get() { return this._v[n]; }, set: writable ? function (v) { this._v[n] = Number(v); } : undefined, configurable: true, enumerable: true,
    });
  };
  const hidden = (o, value) => Object.defineProperty(o, '_v', { value, writable: true });
  const json = (o, names) => Object.fromEntries(names.map((n) => [n, o[n]]));

  // ---- Points
  const P = ['x', 'y', 'z', 'w'];
  class DOMPointReadOnly {
    constructor(x = 0, y = 0, z = 0, w = 1) { hidden(this, { x: Number(x), y: Number(y), z: Number(z), w: Number(w) }); }
    static fromPoint(p = {}) { return new this(num(p.x, 0), num(p.y, 0), num(p.z, 0), num(p.w, 1)); }
    matrixTransform(m) { return DOMMatrixReadOnly.fromMatrix(m).transformPoint(this); }
    toJSON() { return json(this, P); }
  }
  class DOMPoint extends DOMPointReadOnly {}
  fields(DOMPointReadOnly, P); fields(DOMPoint, P, true);

  // ---- Rectangles
  const R = ['x', 'y', 'width', 'height'];
  class DOMRectReadOnly {
    constructor(x = 0, y = 0, width = 0, height = 0) { hidden(this, { x: Number(x), y: Number(y), width: Number(width), height: Number(height) }); }
    static fromRect(r = {}) { return new this(num(r.x, 0), num(r.y, 0), num(r.width, 0), num(r.height, 0)); }
    get top() { return Math.min(this.y, this.y + this.height); }
    get right() { return Math.max(this.x, this.x + this.width); }
    get bottom() { return Math.max(this.y, this.y + this.height); }
    get left() { return Math.min(this.x, this.x + this.width); }
    toJSON() { return json(this, [...R, 'top', 'right', 'bottom', 'left']); }
  }
  class DOMRect extends DOMRectReadOnly {}
  fields(DOMRectReadOnly, R); fields(DOMRect, R, true);

  class DOMQuad {
    constructor(p1, p2, p3, p4) { hidden(this, [p1, p2, p3, p4].map((p) => DOMPoint.fromPoint(p))); }
    static fromRect(r = {}) { const { x, y, width: w, height: h } = DOMRect.fromRect(r); return new DOMQuad({ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }); }
    static fromQuad(q = {}) { return new DOMQuad(q.p1, q.p2, q.p3, q.p4); }
    get p1() { return this._v[0]; } get p2() { return this._v[1]; } get p3() { return this._v[2]; } get p4() { return this._v[3]; }
    getBounds() {
      const xs = this._v.map((p) => p.x), ys = this._v.map((p) => p.y), x = Math.min(...xs), y = Math.min(...ys);
      return new DOMRect(x, y, Math.max(...xs) - x, Math.max(...ys) - y);
    }
    toJSON() { return json(this, ['p1', 'p2', 'p3', 'p4']); }
  }

  // ---- Matrices: 16 numbers, column by column (m11 m12 m13 m14 m21 ...)
  const M = []; for (let c = 1; c <= 4; c++) for (let r = 1; r <= 4; r++) M.push('m' + c + r);
  const ALIAS = { a: 'm11', b: 'm12', c: 'm21', d: 'm22', e: 'm41', f: 'm42' };
  const FLAT = ['m13', 'm14', 'm23', 'm24', 'm31', 'm32', 'm34', 'm43'];
  const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const times = (a, b) => { // a * b
    const out = [];
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) { let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k]; out.push(s); }
    return out;
  };
  const move = (x, y, z) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];
  const size = (x, y, z) => [x, 0, 0, 0, 0, y, 0, 0, 0, 0, z, 0, 0, 0, 0, 1];
  const flat = (a, b, c, d, e, f) => [a, b, 0, 0, c, d, 0, 0, 0, 0, 1, 0, e, f, 0, 1];
  const RAD = Math.PI / 180;
  const turn = (x, y, z, angle) => {
    const length = Math.hypot(x, y, z);
    if (!length) return IDENTITY;
    x /= length; y /= length; z /= length;
    const s = Math.sin(angle * RAD), c = Math.cos(angle * RAD), t = 1 - c;
    return [t * x * x + c, t * x * y + s * z, t * x * z - s * y, 0, t * x * y - s * z, t * y * y + c, t * y * z + s * x, 0, t * x * z + s * y, t * y * z - s * x, t * z * z + c, 0, 0, 0, 0, 1];
  };
  const inverse = (m) => {
    // Gauss-Jordan
    const a = [0, 1, 2, 3].map((r) => [0, 1, 2, 3].map((c) => m[c * 4 + r]).concat([0, 1, 2, 3].map((c) => (c === r ? 1 : 0))));
    for (let i = 0; i < 4; i++) {
      let p = i;
      for (let r = i + 1; r < 4; r++) if (Math.abs(a[r][i]) > Math.abs(a[p][i])) p = r;
      if (!a[p][i] || !Number.isFinite(a[p][i])) return null;
      [a[i], a[p]] = [a[p], a[i]];
      const d = a[i][i];
      for (let c = 0; c < 8; c++) a[i][c] /= d;
      for (let r = 0; r < 4; r++) if (r !== i) { const f = a[r][i]; if (f) for (let c = 0; c < 8; c++) a[r][c] -= f * a[i][c]; }
    }
    const out = [];
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) out.push(a[r][c + 4]);
    return out;
  };
  const syntax = (text) => new DOMException("Failed to construct 'DOMMatrix': Failed to parse '" + text + "'.", 'SyntaxError');
  // A CSS transform list; lengths in pixels only, as there is no element to measure others with
  const parse = (text) => {
    let m = IDENTITY, is2D = true;
    const rest = text.trim().replace(/\\/\\*[^]*?\\*\\//g, '').replace(/([a-z0-9]+)\\(([^()]*)\\)\\s*/gi, (_all, name, args) => {
      const v = args.split(/\\s*,\\s*/).map((s) => {
        const hit = /^\\s*([+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:e[+-]?\\d+)?)([a-z%]*)\\s*$/i.exec(s);
        const unit = hit && hit[2].toLowerCase();
        if (!hit || !['', 'px', 'deg', 'rad', 'grad', 'turn', 'pt', 'pc', 'in', 'cm', 'mm', 'q'].includes(unit)) throw syntax(text);
        return hit[1] * ({ rad: 180 / Math.PI, grad: 0.9, turn: 360, pt: 96 / 72, pc: 16, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, q: 96 / 101.6 }[unit] || 1);
      });
      const n = name.toLowerCase(), [x, y, z] = v;
      const need = (...counts) => { if (!counts.includes(v.length)) throw syntax(text); };
      const deep = (value) => { is2D = false; return value; };
      switch (n) {
        case 'matrix': need(6); m = times(m, flat(...v)); break;
        case 'matrix3d': need(16); m = times(m, deep(v)); break;
        case 'translate': need(1, 2); m = times(m, move(x, y || 0, 0)); break;
        case 'translatex': need(1); m = times(m, move(x, 0, 0)); break;
        case 'translatey': need(1); m = times(m, move(0, x, 0)); break;
        case 'translatez': need(1); m = times(m, deep(move(0, 0, x))); break;
        case 'translate3d': need(3); m = times(m, deep(move(x, y, z))); break;
        case 'scale': need(1, 2); m = times(m, size(x, v.length > 1 ? y : x, 1)); break;
        case 'scalex': need(1); m = times(m, size(x, 1, 1)); break;
        case 'scaley': need(1); m = times(m, size(1, x, 1)); break;
        case 'scalez': need(1); m = times(m, deep(size(1, 1, x))); break;
        case 'scale3d': need(3); m = times(m, deep(size(x, y, z))); break;
        case 'rotate': need(1); m = times(m, turn(0, 0, 1, x)); break;
        case 'rotatez': need(1); m = times(m, deep(turn(0, 0, 1, x))); break;
        case 'rotatex': need(1); m = times(m, deep(turn(1, 0, 0, x))); break;
        case 'rotatey': need(1); m = times(m, deep(turn(0, 1, 0, x))); break;
        case 'rotate3d': need(4); m = times(m, deep(turn(x, y, z, v[3]))); break;
        case 'skew': need(1, 2); m = times(m, flat(1, Math.tan((y || 0) * RAD), Math.tan(x * RAD), 1, 0, 0)); break;
        case 'skewx': need(1); m = times(m, flat(1, 0, Math.tan(x * RAD), 1, 0, 0)); break;
        case 'skewy': need(1); m = times(m, flat(1, Math.tan(x * RAD), 0, 1, 0, 0)); break;
        case 'perspective': need(1); m = times(m, deep([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, x ? -1 / x : 0, 0, 0, 0, 1])); break;
        default: throw syntax(text);
      }
      return '';
    });
    if (rest.trim() && rest.trim() !== 'none') throw syntax(text);
    return { m, is2D };
  };
  const set = (o, m, is2D) => { o._v.m = [...m]; o._v.is2D = is2D; return o; };
  const result = (o, m, is2D) => set(new DOMMatrix(), m, o._v.is2D && is2D);
  class DOMMatrixReadOnly {
    constructor(init) {
      hidden(this, { m: [...IDENTITY], is2D: true });
      if (init === undefined) return;
      if (typeof init === 'object' && init !== null && typeof init[Symbol.iterator] === 'function') {
        const v = Array.from(init, Number);
        if (v.length !== 6 && v.length !== 16) throw new TypeError("Failed to construct '" + new.target.name + "': The sequence must contain 6 elements for a 2D matrix or 16 elements for a 3D matrix.");
        set(this, v.length === 6 ? flat(...v) : v, v.length === 6);
      } else { const { m, is2D } = parse(String(init)); set(this, m, is2D); }
    }
    static fromMatrix(o = {}) {
      const at = (long, short, or) => {
        if (o[long] !== undefined && o[short] !== undefined && !Object.is(Number(o[long]), Number(o[short])) && Number(o[long]) !== Number(o[short])) throw new TypeError("Failed to execute 'fromMatrix' on '" + this.name + "': The '" + short + "' property should equal the '" + long + "' property.");
        return num(o[long] !== undefined ? o[long] : o[short], or);
      };
      const v = M.map((name, i) => { const short = Object.keys(ALIAS).find((k) => ALIAS[k] === name); return short ? at(name, short, IDENTITY[i]) : num(o[name], IDENTITY[i]); });
      const deep = FLAT.some((n) => Number(o[n] || 0) !== 0) || (o.m33 !== undefined && Number(o.m33) !== 1) || (o.m44 !== undefined && Number(o.m44) !== 1);
      if (o.is2D === true && deep) throw new TypeError("Failed to execute 'fromMatrix' on '" + this.name + "': The is2D member is set to true but the input matrix is a 3d matrix.");
      return set(new this(), v, o.is2D === undefined ? !deep : !!o.is2D);
    }
    static fromFloat32Array(a) { return new this(a); }
    static fromFloat64Array(a) { return new this(a); }
    get is2D() { return this._v.is2D; }
    get isIdentity() { return this._v.m.every((v, i) => v === IDENTITY[i]); }
    multiply(o) { const b = DOMMatrixReadOnly.fromMatrix(o); return result(this, times(this._v.m, b._v.m), b._v.is2D); }
    translate(x = 0, y = 0, z = 0) { return result(this, times(this._v.m, move(Number(x), Number(y), Number(z))), !Number(z)); }
    scale(x = 1, y, z = 1, ox = 0, oy = 0, oz = 0) {
      y = y === undefined ? x : y;
      return result(this, times(times(times(this._v.m, move(ox, oy, oz)), size(Number(x), Number(y), Number(z))), move(-ox, -oy, -oz)), Number(z) === 1 && !Number(oz));
    }
    scaleNonUniform(x = 1, y = 1) { return this.scale(x, y); }
    scale3d(s = 1, ox = 0, oy = 0, oz = 0) { return this.scale(s, s, s, ox, oy, oz); }
    rotate(x = 0, y, z) {
      if (y === undefined && z === undefined) { z = x; x = 0; y = 0; }
      x = Number(x); y = num(y, 0); z = num(z, 0);
      return result(this, times(times(times(this._v.m, turn(0, 0, 1, z)), turn(0, 1, 0, y)), turn(1, 0, 0, x)), !x && !y);
    }
    rotateFromVector(x = 0, y = 0) { return this.rotate(x || y ? Math.atan2(y, x) / RAD : 0); }
    rotateAxisAngle(x = 0, y = 0, z = 0, angle = 0) { return result(this, times(this._v.m, turn(Number(x), Number(y), Number(z), Number(angle))), !Number(x) && !Number(y)); }
    skewX(a = 0) { return result(this, times(this._v.m, flat(1, 0, Math.tan(a * RAD), 1, 0, 0)), true); }
    skewY(a = 0) { return result(this, times(this._v.m, flat(1, Math.tan(a * RAD), 0, 1, 0, 0)), true); }
    flipX() { return result(this, times(this._v.m, size(-1, 1, 1)), true); }
    flipY() { return result(this, times(this._v.m, size(1, -1, 1)), true); }
    inverse() { const m = inverse(this._v.m); return m ? result(this, m, true) : result(this, new Array(16).fill(NaN), false); }
    transformPoint(p) {
      const { x, y, z, w } = DOMPointReadOnly.fromPoint(p), m = this._v.m;
      return new DOMPoint(...[0, 1, 2, 3].map((r) => m[r] * x + m[4 + r] * y + m[8 + r] * z + m[12 + r] * w));
    }
    toFloat32Array() { return new Float32Array(this._v.m); }
    toFloat64Array() { return new Float64Array(this._v.m); }
    toString() {
      if (!this._v.m.every(Number.isFinite)) throw new DOMException("Failed to execute 'toString' on '" + this.constructor.name + "': " + this.constructor.name + ' cannot be serialized with NaN or Infinity values.', 'InvalidStateError');
      return this.is2D ? 'matrix(' + ['a', 'b', 'c', 'd', 'e', 'f'].map((k) => this[k]).join(', ') + ')' : 'matrix3d(' + this._v.m.join(', ') + ')';
    }
    toJSON() { return json(this, [...Object.keys(ALIAS), ...M, 'is2D', 'isIdentity']); }
  }
  class DOMMatrix extends DOMMatrixReadOnly {
    multiplySelf(o) { return into(this, this.multiply(o)); }
    preMultiplySelf(o) { return into(this, DOMMatrixReadOnly.fromMatrix(o).multiply(this)); }
    invertSelf() { return into(this, this.inverse()); }
    setMatrixValue(text) { const { m, is2D } = parse(String(text)); return set(this, m, is2D); }
  }
  const into = (o, r) => set(o, r._v.m, r._v.is2D);
  for (const n of ['translate', 'scale', 'scale3d', 'rotate', 'rotateFromVector', 'rotateAxisAngle', 'skewX', 'skewY']) DOMMatrix.prototype[n + 'Self'] = { [n + 'Self'](...args) { return into(this, this[n](...args)); } }[n + 'Self'];
  for (const Class of [DOMMatrixReadOnly, DOMMatrix]) {
    const at = (key, name) => {
      const i = M.indexOf(name);
      Object.defineProperty(Class.prototype, key, {
        get() { return this._v.m[i]; },
        set: Class === DOMMatrix ? function (v) { v = Number(v); this._v.m[i] = v; if (v !== IDENTITY[i] && (FLAT.includes(name) || name === 'm33' || name === 'm44')) this._v.is2D = false; } : undefined, configurable: true, enumerable: true,
      });
    };
    for (const name of M) at(name, name);
    for (const [k, name] of Object.entries(ALIAS)) at(k, name);
  }
  const all = { DOMPointReadOnly, DOMPoint, DOMRectReadOnly, DOMRect, DOMQuad, DOMMatrixReadOnly, DOMMatrix };
  for (const [name, Class] of Object.entries(all)) {
    Object.defineProperty(Class.prototype, Symbol.toStringTag, { value: name, configurable: true });
    for (const key of Object.getOwnPropertyNames(Class.prototype)) { const d = Object.getOwnPropertyDescriptor(Class.prototype, key); if (key !== 'constructor' && d.configurable) Object.defineProperty(Class.prototype, key, { ...d, enumerable: true }); }
  }
  return { ...all, WebKitCSSMatrix: DOMMatrix };
})()`, { filename: 'orbis-geometry.js' });
