/**
 * 换页内容形变：初始整个页面被形变成“左边缘内凹”的形状——
 * 左端上下边角形变最强，上下不对称地跟随点击项高度分布；
 * 随后形变按远近不同速度回弹衰减，页面展开为完整矩形。
 * Electron 35 需要 filterUnits=userSpaceOnUse 的 feImage 才可渲染。
 */

const SVG_NS = 'http://www.w3.org/2000/svg';
const XLINK_NS = 'http://www.w3.org/1999/xlink';
const FILTER_ID = 'sp-page-shape';
const MAP_RES = 128;
const FILTER_PAD = 40;
const MAX_SCALE = 190;

let svgHost: SVGSVGElement | null = null;
let feMap: SVGFEImageElement | null = null;
let feDisp: SVGFEDisplacementMapElement | null = null;
let svgFilter: SVGFilterElement | null = null;
let rafId = 0;
let activeWrap: HTMLElement | null = null;

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function ensureFilter(): boolean {
  if (svgHost && svgHost.isConnected && feMap && feDisp && svgFilter) return true;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', '0');
  svg.setAttribute('height', '0');
  svg.setAttribute('aria-hidden', 'true');
  svg.style.cssText = 'position:absolute;width:0;height:0;pointer-events:none;overflow:hidden';
  const defs = document.createElementNS(SVG_NS, 'defs');
  const filter = document.createElementNS(SVG_NS, 'filter');
  filter.setAttribute('id', FILTER_ID);
  filter.setAttribute('filterUnits', 'userSpaceOnUse');
  filter.setAttribute('x', `-${FILTER_PAD}`);
  filter.setAttribute('y', `-${FILTER_PAD}`);
  filter.setAttribute('width', '100');
  filter.setAttribute('height', '100');
  filter.setAttribute('color-interpolation-filters', 'sRGB');
  const map = document.createElementNS(SVG_NS, 'feImage');
  map.setAttribute('result', 'shapeMap');
  map.setAttribute('x', `-${FILTER_PAD}`);
  map.setAttribute('y', `-${FILTER_PAD}`);
  map.setAttribute('width', '100');
  map.setAttribute('height', '100');
  map.setAttribute('preserveAspectRatio', 'none');
  const disp = document.createElementNS(SVG_NS, 'feDisplacementMap');
  disp.setAttribute('in', 'SourceGraphic');
  disp.setAttribute('in2', 'shapeMap');
  disp.setAttribute('xChannelSelector', 'R');
  disp.setAttribute('yChannelSelector', 'G');
  disp.setAttribute('scale', '0');
  filter.append(map, disp);
  defs.appendChild(filter);
  svg.appendChild(defs);
  document.body.appendChild(svg);
  svgHost = svg;
  feMap = map;
  feDisp = disp;
  svgFilter = filter;
  return true;
}

function cancel(): void {
  if (rafId) window.cancelAnimationFrame(rafId);
  rafId = 0;
  if (activeWrap) {
    activeWrap.style.filter = '';
    activeWrap = null;
  }
}

function springAt(t: number): number {
  if (t <= 0) return 1;
  if (t >= 1) return 0;
  // 三次平滑曲线补集：两端速度连续归零，收尾减速更柔和，不会突然刹住
  const s = t * t * (3 - 2 * t);
  return 1 - s;
}

export function playPageWarp(wrap: HTMLElement, originY: number, durationMs = 560): void {
  cancel();
  if (!ensureFilter() || !feMap || !feDisp || !svgFilter) return;
  const width = Math.max(wrap.offsetWidth || 0, 320);
  const height = Math.max(wrap.scrollHeight || 0, wrap.offsetHeight || 0, window.innerHeight - 100, 480);
  const centerY = clamp(originY, 0, height);
  const regionW = width + FILTER_PAD * 2;
  const regionH = height + FILTER_PAD * 2;
  svgFilter.setAttribute('width', String(regionW));
  svgFilter.setAttribute('height', String(regionH));
  feMap.setAttribute('width', String(regionW));
  feMap.setAttribute('height', String(regionH));

  const canvas = document.createElement('canvas');
  canvas.width = MAP_RES;
  canvas.height = MAP_RES;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const img = ctx.createImageData(MAP_RES, MAP_RES);
  const data = img.data;

  const reachX = width * 0.42;
  const topDist = Math.max(1, centerY);
  const bottomDist = Math.max(1, height - centerY);
  // 按每一侧自身跨度决定幅度：短侧按比例收小保证梯度平滑，长侧幅度缓慢减小（越长越平缓）
  const ampFor = (span: number): number => {
    const r = clamp(span / height, 0.04, 1);
    return r <= 0.5 ? clamp(r / 0.5, 0.04, 1) : clamp(1 - 0.5 * ((r - 0.5) / 0.5), 0.5, 1);
  };
  const topAmp = ampFor(topDist);
  const bottomAmp = ampFor(bottomDist);
  const weights = new Float32Array(MAP_RES * MAP_RES);
  const topSide = new Uint8Array(MAP_RES);
  for (let py = 0; py < MAP_RES; py += 1) {
    const y = ((py + 0.5) / MAP_RES) * regionH - FILTER_PAD;
    topSide[py] = y < centerY ? 1 : 0;
    // 以点击高度为分界：上下两侧分别按各自跨度非线性衰减，边角最强
    const isTop = y < centerY;
    const ny = isTop ? (centerY - y) / topDist : (y - centerY) / bottomDist;
    const gy = Math.pow(clamp(ny, 0, 1), 2.2) * (isTop ? topAmp : bottomAmp);
    for (let px = 0; px < MAP_RES; px += 1) {
      const x = ((px + 0.5) / MAP_RES) * regionW - FILTER_PAD;
      const fx = x < reachX ? Math.pow(1 - clamp(Math.max(0, x) / reachX, 0, 1), 1.4) : 0;
      weights[py * MAP_RES + px] = clamp(-fx * gy, -1, 1);
    }
  }
  for (let i = 0; i < MAP_RES * MAP_RES; i += 1) {
    const o = i * 4;
    data[o + 1] = 128;
    data[o + 2] = 128;
    data[o + 3] = 255;
  }

  const paint = (topFactor: number, bottomFactor: number): void => {
    for (let py = 0; py < MAP_RES; py += 1) {
      const factor = topSide[py] ? topFactor : bottomFactor;
      const row = py * MAP_RES;
      for (let px = 0; px < MAP_RES; px += 1) {
        const offX = clamp(weights[row + px] * factor, -1, 1);
        data[(row + px) * 4] = Math.round(128 - 127 * offX);
      }
    }
    ctx.putImageData(img, 0, 0);
    const url = canvas.toDataURL('image/png');
    feMap!.setAttribute('href', url);
    feMap!.setAttributeNS(XLINK_NS, 'xlink:href', url);
  };

  // 逻辑统一：两侧都按各自跨度占比决定速度，跨度长则更慢、跨度短则更快
  const topDur = Math.max(1, durationMs * (0.85 + 0.3 * clamp(topDist / height, 0, 1)));
  const bottomDur = Math.max(1, durationMs * (0.85 + 0.3 * clamp(bottomDist / height, 0, 1)));
  const total = Math.max(topDur, bottomDur);

  paint(1, 1);
  feDisp.setAttribute('scale', String(MAX_SCALE));
  wrap.style.filter = `url(#${FILTER_ID})`;
  activeWrap = wrap;
  const start = performance.now();
  const step = (now: number): void => {
    if (activeWrap !== wrap) return;
    const elapsed = now - start;
    const topFactor = springAt(elapsed / topDur);
    const bottomFactor = springAt(elapsed / bottomDur);
    paint(topFactor, bottomFactor);
    if (elapsed < total) {
      rafId = window.requestAnimationFrame(step);
    } else {
      wrap.style.filter = '';
      rafId = 0;
      activeWrap = null;
      feDisp!.setAttribute('scale', '0');
    }
  };
  rafId = window.requestAnimationFrame(step);
}
