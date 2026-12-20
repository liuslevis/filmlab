import { buildLUT, BW_FILTERS } from './film.js';
import { STOCKS, FORMATS } from './stocks.js';
import { FilmRenderer } from './renderer.js';
import { estimateDepth } from './depth.js';

const $ = (id) => document.getElementById(id);
const PREVIEW_LONG_SIDE = 1600;
const F_STOPS = [1.2, 1.4, 2, 2.8, 4, 5.6, 8];
const SAMPLE_URL = 'samples/1.JPG';

const state = {
  stock: 'portra400',
  bwFilter: 'none',
  format: '135',
  push: 0,
  exposure: 0,
  recover: 2,
  brightness: 0,
  saturation: 1,
  halo: 1,
  grain: 1,
  dof: false,
  aperture: 3,
  focus: 0.8,
  wb: { temp: 0, tint: 0 },
};

let renderer;
let full = null; // { bitmap, name }
let preview = null; // texture
let depth = null; // { data, width, height }
let lutKey = '';
let bypass = false;
let frame = 0;

const status = (msg) => ($('status').textContent = msg);
const stockById = (id) => STOCKS.find((s) => s.id === id);

function setupControls() {
  const stockSel = $('stock');
  for (const group of [...new Set(STOCKS.map((s) => s.group))]) {
    const og = document.createElement('optgroup');
    og.label = group;
    for (const s of STOCKS.filter((x) => x.group === group)) og.append(new Option(s.name, s.id));
    stockSel.append(og);
  }
  for (const [id, f] of Object.entries(BW_FILTERS)) $('bwFilter').append(new Option(f.name, id));
  for (const [id, f] of Object.entries(FORMATS)) $('format').append(new Option(f.name, id));

  const formatters = {
    push: (v) => (v > 0 ? `+${v}` : `${v}`) + ' 档',
    exposure: (v) => (v > 0 ? '+' : '') + v.toFixed(1),
    recover: (v) => v.toFixed(1),
    brightness: (v) => (v > 0 ? '+' : '') + v.toFixed(2),
    saturation: (v) => v.toFixed(2),
    halo: (v) => v.toFixed(2) + '×',
    grain: (v) => v.toFixed(2) + '×',
    aperture: (v) => `f/${F_STOPS[v]}`,
  };
  for (const id of ['stock', 'bwFilter', 'format', 'push', 'exposure', 'recover', 'brightness', 'saturation', 'halo', 'grain', 'aperture']) {
    const el = $(id);
    el.value = state[id];
    const out = document.querySelector(`output[for=${id}]`);
    const sync = () => {
      state[id] = el.type === 'range' ? Number(el.value) : el.value;
      if (out) out.textContent = formatters[id](state[id]);
      if (id === 'stock') $('bw-filter-row').hidden = stockById(state.stock).type !== 'bw';
      schedule();
    };
    el.addEventListener('input', sync);
    el.addEventListener('dblclick', () => {
      el.value = el.defaultValue;
      sync();
    });
    sync();
  }

  $('dof').addEventListener('change', async (e) => {
    state.dof = e.target.checked;
    $('view').classList.toggle('focusable', state.dof);
    if (state.dof && !depth) await computeDepth();
    updateFocusMarker();
    schedule();
  });

  $('view').addEventListener('click', (e) => {
    if (!state.dof || !depth) return;
    const r = e.target.getBoundingClientRect();
    const u = (e.clientX - r.left) / r.width, v = (e.clientY - r.top) / r.height;
    state.focus = sampleDepth(u, v);
    state.focusUv = [u, v];
    updateFocusMarker();
    schedule();
  });

  const cmp = $('compare');
  const hold = (on) => () => {
    bypass = on;
    schedule();
  };
  cmp.addEventListener('pointerdown', hold(true));
  for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) cmp.addEventListener(ev, hold(false));
  addEventListener('keydown', (e) => {
    if (e.code === 'Space' && !e.repeat && e.target.tagName !== 'INPUT') {
      e.preventDefault();
      hold(true)();
    }
  });
  addEventListener('keyup', (e) => e.code === 'Space' && hold(false)());

  $('file').addEventListener('change', (e) => e.target.files[0] && loadBlob(e.target.files[0], e.target.files[0].name));
  const vp = $('viewport');
  vp.addEventListener('dragover', (e) => {
    e.preventDefault();
    vp.classList.add('drag');
  });
  vp.addEventListener('dragleave', () => vp.classList.remove('drag'));
  vp.addEventListener('drop', (e) => {
    e.preventDefault();
    vp.classList.remove('drag');
    const f = e.dataTransfer.files[0];
    if (f) loadBlob(f, f.name);
  });

  $('export').addEventListener('click', exportImage);
  setupWbPad();
  addEventListener('resize', updateFocusMarker);
}

function setupWbPad() {
  const pad = $('wbpad');
  const ctx = pad.getContext('2d');
  const draw = () => {
    const { width: w, height: h } = pad;
    const gx = ctx.createLinearGradient(0, 0, w, 0);
    gx.addColorStop(0, '#5b7fd0');
    gx.addColorStop(0.5, '#808080');
    gx.addColorStop(1, '#d9a050');
    ctx.fillStyle = gx;
    ctx.fillRect(0, 0, w, h);
    const gy = ctx.createLinearGradient(0, 0, 0, h);
    gy.addColorStop(0, 'rgba(200,80,200,.45)');
    gy.addColorStop(0.5, 'rgba(128,128,128,0)');
    gy.addColorStop(1, 'rgba(80,200,90,.45)');
    ctx.fillStyle = gy;
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = '#0005';
    ctx.beginPath();
    ctx.moveTo(w / 2, 0);
    ctx.lineTo(w / 2, h);
    ctx.moveTo(0, h / 2);
    ctx.lineTo(w, h / 2);
    ctx.stroke();
    const x = ((state.wb.temp + 1) / 2) * w, y = ((1 - state.wb.tint) / 2) * h;
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(x, y, 6, 0, Math.PI * 2);
    ctx.stroke();
  };
  const set = (e) => {
    const r = pad.getBoundingClientRect();
    const clamp = (v) => Math.max(-1, Math.min(1, v));
    state.wb.temp = clamp(((e.clientX - r.left) / r.width) * 2 - 1);
    state.wb.tint = clamp(1 - ((e.clientY - r.top) / r.height) * 2);
    draw();
    schedule();
  };
  pad.addEventListener('pointerdown', (e) => {
    pad.setPointerCapture(e.pointerId);
    set(e);
  });
  pad.addEventListener('pointermove', (e) => e.buttons && set(e));
  pad.addEventListener('dblclick', () => {
    state.wb = { temp: 0, tint: 0 };
    draw();
    schedule();
  });
  draw();
}

function sampleDepth(u, v) {
  const { data, width, height } = depth;
  const cx = Math.round(u * (width - 1)), cy = Math.round(v * (height - 1));
  const vals = [];
  for (let dy = -3; dy <= 3; dy++)
    for (let dx = -3; dx <= 3; dx++) {
      const x = Math.min(width - 1, Math.max(0, cx + dx)), y = Math.min(height - 1, Math.max(0, cy + dy));
      vals.push(data[y * width + x]);
    }
  vals.sort((a, b) => a - b);
  return vals[vals.length >> 1];
}

function updateFocusMarker() {
  const m = $('focus-marker');
  m.hidden = !(state.dof && depth && state.focusUv);
  if (m.hidden) return;
  const view = $('view').getBoundingClientRect(), vp = $('viewport').getBoundingClientRect();
  m.style.left = `${view.left - vp.left + state.focusUv[0] * view.width}px`;
  m.style.top = `${view.top - vp.top + state.focusUv[1] * view.height}px`;
}

async function computeDepth() {
  if (!full) return;
  const t0 = performance.now();
  status('正在加载本地深度模型（Depth Anything V2，首次会下载并缓存）…');
  try {
    const files = {};
    depth = await estimateDepth(full.bitmap, (p) => {
      if (p.status === 'progress' && p.total) {
        files[p.file] = [p.loaded, p.total];
        const [l, t] = Object.values(files).reduce((a, [x, y]) => [a[0] + x, a[1] + y], [0, 0]);
        status(`下载深度模型 ${(l / 1e6).toFixed(1)} / ${(t / 1e6).toFixed(1)} MB`);
      }
    });
    renderer.setDepth(depth.data, depth.width, depth.height);
    // Default focus: the nearest prominent subject (90th percentile of inverse depth).
    const sorted = Float32Array.from(depth.data).sort();
    state.focus = sorted[Math.floor(sorted.length * 0.9)];
    state.focusUv = null;
    status(`深度估计完成（${depth.device}，${((performance.now() - t0) / 1000).toFixed(1)}s）。点击画面重新对焦。`);
  } catch (e) {
    console.error(e);
    status('深度模型加载失败：' + (e.message || e));
    state.dof = false;
    $('dof').checked = false;
  }
}

function settings(forExport) {
  const stock = stockById(state.stock);
  const t = state.wb.temp, n = state.wb.tint;
  let wb = [Math.pow(2, 0.45 * t), Math.pow(2, -0.3 * n), Math.pow(2, -0.45 * t)];
  const y = 0.2126 * wb[0] + 0.7152 * wb[1] + 0.0722 * wb[2];
  wb = wb.map((v) => v / y);
  const cast = stock.cast || [1, 1, 1];
  const ev = Math.pow(2, state.exposure);
  const pushGrain = 1 + 0.35 * Math.max(0, state.push) - 0.1 * Math.max(0, -state.push);
  const fmt = FORMATS[state.format];
  return {
    gain: wb.map((v, i) => v * cast[i] * ev),
    recover: state.recover,
    dof: state.dof && !!depth,
    focus: state.focus,
    maxCocFrac: 0.045 / F_STOPS[state.aperture],
    halo: stock.halation.strength * state.halo,
    haloRadius: stock.halation.radius,
    haloThreshold: 1.0,
    haloTint: stock.type === 'bw' ? [1, 1, 1] : [1.0, 0.3, 0.06],
    grain: stock.grain * pushGrain * state.grain * (state.format === '120' ? 0.75 : 1),
    grainsAcross: fmt.grainsAcross,
    seed: 17.0,
    bypass: bypass && !forExport,
  };
}

function ensureLUT() {
  const key = [state.stock, state.push, state.brightness, state.saturation, state.bwFilter].join('|');
  if (key === lutKey) return;
  const t0 = performance.now();
  renderer.setLUT(
    buildLUT(stockById(state.stock), { push: state.push, brightness: state.brightness, saturation: state.saturation, bwFilter: state.bwFilter })
  );
  lutKey = key;
  console.debug(`LUT ${(performance.now() - t0).toFixed(0)}ms`);
}

function schedule() {
  if (!renderer || !preview || frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    ensureLUT();
    renderer.render(preview, settings(false));
    updateFocusMarker();
  });
}

async function loadBlob(blob, name) {
  status(`正在载入 ${name}…`);
  const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
  const maxSide = renderer.maxSize;
  let src = bitmap;
  if (Math.max(bitmap.width, bitmap.height) > maxSide) {
    const s = maxSide / Math.max(bitmap.width, bitmap.height);
    src = await createImageBitmap(bitmap, { resizeWidth: Math.round(bitmap.width * s), resizeHeight: Math.round(bitmap.height * s), resizeQuality: 'high' });
  }
  full = { bitmap: src, name };

  const s = Math.min(1, PREVIEW_LONG_SIDE / Math.max(src.width, src.height));
  const c = document.createElement('canvas');
  c.width = Math.round(src.width * s);
  c.height = Math.round(src.height * s);
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, c.width, c.height);
  renderer.deleteImageTexture(preview);
  preview = renderer.createImageTexture(c);
  renderer.releaseTargets(() => true);

  depth = null;
  state.focusUv = null;
  status(`${name} · ${src.width}×${src.height}`);
  if (state.dof) await computeDepth();
  schedule();
}

async function exportImage() {
  if (!full) return;
  const btn = $('export');
  btn.disabled = true;
  status('正在以原始分辨率冲扫…');
  await new Promise((r) => setTimeout(r, 30));
  try {
    ensureLUT();
    const tex = renderer.createImageTexture(full.bitmap);
    const target = renderer.render(tex, settings(true), 'export');
    const img = renderer.readTarget(target);
    renderer.deleteImageTexture(tex);
    renderer.releaseTargets(() => true);
    const c = document.createElement('canvas');
    c.width = img.width;
    c.height = img.height;
    c.getContext('2d').putImageData(img, 0, 0);
    const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.95));
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${full.name.replace(/\.[^.]+$/, '')}_${state.stock}.jpg`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    status(`已导出 ${img.width}×${img.height}（不含 EXIF/GPS）`);
  } catch (e) {
    console.error(e);
    status('导出失败：' + (e.message || e));
  } finally {
    btn.disabled = false;
    schedule();
  }
}

async function init() {
  try {
    renderer = new FilmRenderer($('view'));
  } catch (e) {
    status(e.message);
    return;
  }
  setupControls();
  try {
    const res = await fetch(SAMPLE_URL);
    if (!res.ok) throw new Error(res.statusText);
    await loadBlob(await res.blob(), SAMPLE_URL.split('/').pop());
  } catch {
    status('拖入或打开一张照片开始。');
  }
}

window.__filmlab = { state, schedule, get depth() { return depth; } };
init();
