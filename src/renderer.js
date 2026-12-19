// WebGL2 pipeline:  source (sRGB) -> linear scene light -> lens (depth-of-field) -> film halation
//                   -> grain (log exposure) -> spectral film 3D LUT -> sRGB output.

const VERT = `#version 300 es
in vec2 aPos;
out vec2 vUv;
void main() { vUv = aPos * 0.5 + 0.5; gl_Position = vec4(aPos, 0.0, 1.0); }`;

const HEADER = `#version 300 es
precision highp float;
precision highp sampler3D;
in vec2 vUv;
out vec4 outColor;
// Uploaded images are top-down; framebuffers are bottom-up.
vec2 imgUv(vec2 uv) { return vec2(uv.x, 1.0 - uv.y); }
vec3 srgbToLin(vec3 c) { return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c)); }
vec3 linToSrgb(vec3 c) { return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c)); }
uint pcg(uvec3 v) {
  v = v * 1664525u + 1013904223u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  v ^= v >> 16u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  return v.x;
}
float rnd(vec2 p, float ch) { return float(pcg(uvec3(ivec3(ivec2(floor(p)) + 65536, int(ch))))) / 4294967295.0; }
`;

const LINEARIZE = HEADER + `
uniform sampler2D uSrc;
uniform vec3 uGain;      // white balance * stock cast * exposure
uniform float uRecover;  // highlight reconstruction strength
void main() {
  vec3 c = srgbToLin(texture(uSrc, imgUv(vUv)).rgb);
  // Display-referred images clip at 1.0; push near-clipped areas back above scene white
  // so halation and the film shoulder have real over-exposure to work with.
  float m = max(c.r, max(c.g, c.b));
  float t = smoothstep(0.7, 1.0, m);
  c *= 1.0 + uRecover * t * t;
  outColor = vec4(c * uGain, 1.0);
}`;

// Joint-bilateral refinement: snaps the low-resolution depth map to image edges.
const DEPTH_REFINE = HEADER + `
uniform sampler2D uImg;
uniform sampler2D uDepth;
uniform vec2 uStep;
void main() {
  vec3 c0 = log2(texture(uImg, vUv).rgb + 0.01);
  float acc = 0.0, ws = 0.0;
  for (int y = -4; y <= 4; y++)
    for (int x = -4; x <= 4; x++) {
      vec2 uv = vUv + vec2(x, y) * uStep;
      vec3 dc = log2(texture(uImg, uv).rgb + 0.01) - c0;
      float w = exp(-2.0 * dot(dc, dc) - float(x * x + y * y) / 8.0);
      acc += texture(uDepth, imgUv(uv)).r * w;
      ws += w;
    }
  outColor = vec4(acc / ws, 0.0, 0.0, 1.0);
}`;

const BOKEH = HEADER + `
uniform sampler2D uImg;
uniform sampler2D uDepth;   // refined relative inverse depth (1 = near), framebuffer orientation
uniform float uFocus;
uniform float uMaxCoc;      // circle-of-confusion radius in px at depth distance 1
uniform vec2 uPx;
const int NS = 192;
float cocAt(vec2 uv) { return (texture(uDepth, uv).r - uFocus) * uMaxCoc; }
void main() {
  float c0 = cocAt(vUv);
  float a0 = abs(c0);
  float w0 = 1.0 / max(a0 * a0, 1.0);
  vec3 acc = texture(uImg, vUv).rgb * w0;
  float ws = w0;
  float rot = rnd(gl_FragCoord.xy, 7.0) * 6.2831853;
  for (int i = 0; i < NS; i++) {
    float fi = float(i) + 0.5;
    float r = uMaxCoc * sqrt(fi / float(NS));
    float th = fi * 2.39996323 + rot;
    vec2 uv = vUv + vec2(cos(th), sin(th)) * r * uPx;
    float cs = cocAt(uv);
    // Scatter-as-gather: a sample contributes if its blur disc reaches this pixel.
    // Farther samples may not spread over nearer (sharper) surfaces.
    float eff = cs < c0 ? min(abs(cs), a0) : abs(cs);
    float cover = clamp(eff - r + 1.0, 0.0, 1.0);
    float w = cover / max(eff * eff, 1.0);
    acc += texture(uImg, uv).rgb * w;
    ws += w;
  }
  outColor = vec4(acc / ws, a0);
}`;

// Removes residual sampling noise in defocused areas without touching in-focus pixels.
const BOKEH_SMOOTH = HEADER + `
uniform sampler2D uImg;     // rgb + |coc| in alpha
uniform vec2 uPx;
void main() {
  vec4 c0 = texture(uImg, vUv);
  float r = clamp(c0.a * 0.35, 0.0, 2.5);
  if (r < 0.5) { outColor = vec4(c0.rgb, 1.0); return; }
  vec3 acc = c0.rgb;
  float ws = 1.0;
  for (int y = -2; y <= 2; y++)
    for (int x = -2; x <= 2; x++) {
      if (x == 0 && y == 0) continue;
      vec4 s = texture(uImg, vUv + vec2(x, y) * 0.5 * r * uPx);
      float w = smoothstep(0.3 * c0.a, 0.8 * c0.a, s.a);
      acc += s.rgb * w;
      ws += w;
    }
  outColor = vec4(acc / ws, 1.0);
}`;

const THRESHOLD = HEADER + `
uniform sampler2D uImg;
uniform vec2 uPx;          // source texel size
uniform float uThreshold;
void main() {
  vec3 c = 0.25 * (texture(uImg, vUv + uPx * vec2(-0.5, -0.5)).rgb + texture(uImg, vUv + uPx * vec2(0.5, -0.5)).rgb
                 + texture(uImg, vUv + uPx * vec2(-0.5, 0.5)).rgb + texture(uImg, vUv + uPx * vec2(0.5, 0.5)).rgb);
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  float k = max(l - uThreshold, 0.0) / max(l, 1e-4);
  outColor = vec4(c * k, 1.0);
}`;

const BLUR = HEADER + `
uniform sampler2D uImg;
uniform vec2 uStep;
uniform float uSigma;
void main() {
  vec3 acc = vec3(0.0);
  float ws = 0.0;
  for (int i = -24; i <= 24; i++) {
    float x = float(i);
    float w = exp(-0.5 * x * x / (uSigma * uSigma));
    acc += texture(uImg, vUv + uStep * x).rgb * w;
    ws += w;
  }
  outColor = vec4(acc / ws, 1.0);
}`;

const FINAL = HEADER + `
uniform sampler2D uLens;
uniform sampler2D uHalo1;
uniform sampler2D uHalo2;
uniform sampler3D uLut;
uniform sampler2D uSrc;
uniform vec3 uHaloTint;
uniform float uHalo;
uniform float uLutMin, uLutMax, uLutSize;
uniform float uGrain;      // stops
uniform float uGrainCell;  // px per grain cluster
uniform float uSeed;
uniform float uBypass;
float vnoise(vec2 p, float ch) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = rnd(i, ch), b = rnd(i + vec2(1, 0), ch), c = rnd(i + vec2(0, 1), ch), d = rnd(i + vec2(1, 1), ch);
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y) * 2.0 - 1.0;
}
void main() {
  if (uBypass > 0.5) { outColor = vec4(texture(uSrc, imgUv(vUv)).rgb, 1.0); return; }
  vec3 c = texture(uLens, vUv).rgb;
  vec3 halo = 0.55 * texture(uHalo1, vUv).rgb + 0.45 * texture(uHalo2, vUv).rgb;
  c += halo * uHaloTint * uHalo;
  vec3 s = log2(max(c, 1e-6) / 0.18);
  if (uGrain > 0.0) {
    vec2 p = gl_FragCoord.xy / max(uGrainCell, 0.5) + uSeed;
    float nShared = vnoise(p, 0.0) + 0.5 * vnoise(p * 2.03, 4.0);
    vec3 indep = vec3(vnoise(p, 1.0), vnoise(p, 2.0), vnoise(p, 3.0));
    // Sub-pixel grains average out: noise std scales with cluster size.
    float amp = uGrain * min(1.0, uGrainCell) * 1.6;
    s += (0.6 * nShared + 0.5 * indep) * amp;
  }
  vec3 coord = clamp((s - uLutMin) / (uLutMax - uLutMin), 0.0, 1.0);
  coord = coord * (uLutSize - 1.0) / uLutSize + 0.5 / uLutSize;
  vec3 o = texture(uLut, coord).rgb;
  outColor = vec4(linToSrgb(clamp(o, 0.0, 1.0)), 1.0);
}`;

export class FilmRenderer {
  constructor(canvas) {
    const gl = canvas.getContext('webgl2', { antialias: false, preserveDrawingBuffer: true, premultipliedAlpha: false });
    if (!gl) throw new Error('当前浏览器不支持 WebGL2');
    if (!gl.getExtension('EXT_color_buffer_float')) throw new Error('当前浏览器不支持浮点渲染目标 (EXT_color_buffer_float)');
    gl.getExtension('OES_texture_float_linear');
    this.gl = gl;
    this.canvas = canvas;
    this.maxSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    this.programs = {
      linearize: this.#program(LINEARIZE),
      depthRefine: this.#program(DEPTH_REFINE),
      bokeh: this.#program(BOKEH),
      bokehSmooth: this.#program(BOKEH_SMOOTH),
      threshold: this.#program(THRESHOLD),
      blur: this.#program(BLUR),
      final: this.#program(FINAL),
    };
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    this.targets = new Map();
    this.depthTex = null;
    this.lutTex = null;
  }

  #program(fs) {
    const gl = this.gl;
    const compile = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const p = gl.createProgram();
    gl.attachShader(p, compile(gl.VERTEX_SHADER, VERT));
    gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs));
    gl.bindAttribLocation(p, 0, 'aPos');
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const uniforms = {};
    const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) {
      const info = gl.getActiveUniform(p, i);
      uniforms[info.name] = gl.getUniformLocation(p, info.name);
    }
    return { p, uniforms };
  }

  #texture(w, h, internal, format, type, data = null, filter = this.gl.LINEAR) {
    const gl = this.gl;
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, format, type, data);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }

  #target(key, w, h, internal = this.gl.RGBA16F) {
    const gl = this.gl;
    const id = `${key}:${w}x${h}`;
    let t = this.targets.get(id);
    if (!t) {
      const format = gl.RGBA;
      const type = internal === gl.RGBA8 ? gl.UNSIGNED_BYTE : gl.HALF_FLOAT;
      const tex = this.#texture(w, h, internal, format, type);
      const fb = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      t = { tex, fb, w, h };
      this.targets.set(id, t);
    }
    return t;
  }

  releaseTargets(predicate) {
    for (const [id, t] of this.targets) {
      if (predicate(t)) {
        this.gl.deleteTexture(t.tex);
        this.gl.deleteFramebuffer(t.fb);
        this.targets.delete(id);
      }
    }
  }

  createImageTexture(source) {
    const gl = this.gl;
    const t = this.#texture(1, 1, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source);
    return { tex: t, w: source.width, h: source.height };
  }

  deleteImageTexture(img) {
    if (img) this.gl.deleteTexture(img.tex);
  }

  setDepth(data, w, h) {
    const gl = this.gl;
    if (this.depthTex) gl.deleteTexture(this.depthTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    this.depthTex = this.#texture(w, h, gl.R16F, gl.RED, gl.FLOAT, data);
    this.depthSize = [w, h];
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
  }

  setLUT(lut) {
    const gl = this.gl;
    if (!this.lutTex) this.lutTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_3D, this.lutTex);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA16F, lut.size, lut.size, lut.size, 0, gl.RGBA, gl.FLOAT, lut.data);
    for (const p of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_3D, p, gl.LINEAR);
    for (const p of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.texParameteri(gl.TEXTURE_3D, p, gl.CLAMP_TO_EDGE);
    this.lut = lut;
  }

  #draw(prog, target, uniforms, textures) {
    const gl = this.gl;
    const { p, uniforms: loc } = this.programs[prog];
    gl.useProgram(p);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.fb : null);
    gl.viewport(0, 0, target ? target.w : this.canvas.width, target ? target.h : this.canvas.height);
    let unit = 0;
    for (const [name, [kind, tex]] of Object.entries(textures)) {
      if (!(name in loc)) continue;
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(kind === '3d' ? gl.TEXTURE_3D : gl.TEXTURE_2D, tex);
      gl.uniform1i(loc[name], unit++);
    }
    for (const [name, v] of Object.entries(uniforms)) {
      if (!(name in loc)) continue;
      if (typeof v === 'number') gl.uniform1f(loc[name], v);
      else if (v.length === 2) gl.uniform2fv(loc[name], v);
      else gl.uniform3fv(loc[name], v);
    }
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  /**
   * Renders `img` (from createImageTexture) with `s` settings.
   * If `output` is 'canvas' draws to the canvas (resized to the image), otherwise returns an RGBA8 target.
   */
  render(img, s, output = 'canvas') {
    const gl = this.gl;
    const { w, h } = img;
    const long = Math.max(w, h);
    const tag = output === 'canvas' ? 'p' : 'x';

    const lin = this.#target(`${tag}lin`, w, h);
    this.#draw('linearize', lin, { uGain: s.gain, uRecover: s.recover }, { uSrc: ['2d', img.tex] });

    let lens = lin;
    if (s.dof && this.depthTex && s.maxCocFrac > 0) {
      const depth = this.#target(`${tag}depth`, w, h);
      this.#draw(
        'depthRefine',
        depth,
        { uStep: [0.75 / this.depthSize[0], 0.75 / this.depthSize[1]] },
        { uImg: ['2d', lin.tex], uDepth: ['2d', this.depthTex] }
      );
      const blurred = this.#target(`${tag}bokeh`, w, h);
      this.#draw(
        'bokeh',
        blurred,
        { uFocus: s.focus, uMaxCoc: s.maxCocFrac * long, uPx: [1 / w, 1 / h] },
        { uImg: ['2d', lin.tex], uDepth: ['2d', depth.tex] }
      );
      lens = depth; // refined depth is no longer needed; reuse its memory
      this.#draw('bokehSmooth', lens, { uPx: [1 / w, 1 / h] }, { uImg: ['2d', blurred.tex] });
    }

    // Halation is computed at reduced resolution; sigma kept around 8 texels.
    const sigmaPx = Math.max(1, s.haloRadius * long);
    const down = Math.max(1, Math.round(sigmaPx / 8));
    const hw = Math.max(1, Math.round(w / down)), hh = Math.max(1, Math.round(h / down));
    const sig = sigmaPx / down;
    const hA = this.#target(`${tag}hA`, hw, hh), hB = this.#target(`${tag}hB`, hw, hh), hC = this.#target(`${tag}hC`, hw, hh);
    this.#draw('threshold', hA, { uPx: [1 / w, 1 / h], uThreshold: s.haloThreshold }, { uImg: ['2d', lens.tex] });
    this.#draw('blur', hB, { uStep: [1 / hw, 0], uSigma: sig }, { uImg: ['2d', hA.tex] });
    this.#draw('blur', hA, { uStep: [0, 1 / hh], uSigma: sig }, { uImg: ['2d', hB.tex] }); // hA = narrow halo
    this.#draw('blur', hB, { uStep: [2.5 / hw, 0], uSigma: sig }, { uImg: ['2d', hA.tex] });
    this.#draw('blur', hC, { uStep: [0, 2.5 / hh], uSigma: sig }, { uImg: ['2d', hB.tex] }); // hC = wide tail

    let out = null;
    if (output === 'canvas') {
      if (this.canvas.width !== w || this.canvas.height !== h) {
        this.canvas.width = w;
        this.canvas.height = h;
      }
    } else {
      out = this.#target('out', w, h, gl.RGBA8);
    }
    const lut = this.lut;
    this.#draw(
      'final',
      out,
      {
        uHaloTint: s.haloTint,
        uHalo: s.halo,
        uLutMin: lut.min,
        uLutMax: lut.max,
        uLutSize: lut.size,
        uGrain: s.grain,
        uGrainCell: long / s.grainsAcross,
        uSeed: s.seed || 0,
        uBypass: s.bypass ? 1 : 0,
      },
      {
        uLens: ['2d', lens.tex],
        uHalo1: ['2d', hA.tex],
        uHalo2: ['2d', hC.tex],
        uLut: ['3d', this.lutTex],
        uSrc: ['2d', img.tex],
      }
    );
    return out;
  }

  /** Reads an RGBA8 target into an ImageData (top-down). */
  readTarget(t) {
    const gl = this.gl;
    const px = new Uint8ClampedArray(t.w * t.h * 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb);
    gl.readPixels(0, 0, t.w, t.h, gl.RGBA, gl.UNSIGNED_BYTE, px);
    const row = t.w * 4;
    const flipped = new Uint8ClampedArray(px.length);
    for (let y = 0; y < t.h; y++) flipped.set(px.subarray(y * row, (y + 1) * row), (t.h - 1 - y) * row);
    return new ImageData(flipped, t.w, t.h);
  }
}
