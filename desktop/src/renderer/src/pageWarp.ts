/**
 * 换页局部弯曲：用内联 SVG feDisplacementMap 把左侧上下内容朝点击位置轻轻拉弯再拉直。
 * 只在左侧约半屏内生效，往右衰减为 0（中右侧完全不变形）。
 */

const SVG_NS = 'http://www.w3.org/2000/svg';
const XLINK_NS = 'http://www.w3.org/1999/xlink';
const FILTER_ID = 'sp-page-warp';
const MAP_RES = 96;
const MAX_SCALE = 140;

let svgHost: SVGSVGElement | null = null;
let feMap: SVGFEImageElement | null = null;
let feDisp: SVGFEDisplacementMapElement | null = null;
let rafId = 0;
let activeWrap: HTMLElement | null = null;
let lastMapKey = '';

function ensureFilter(): boolean {
  if (svgHost && svgHost.isConnected && feMap && feDisp) return true;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', '0');
  svg.setAttribute('height', '0');
  svg.setAttribute('aria-hidden', 'true');
  svg.style.cssText = 'position:absolute;width:0;height:0;pointer-events:none;overflow:hidden';
  const defs = document.createElementNS(SVG_NS, 'defs');
  const filter = document.createElementNS(SVG_NS, 'filter');
  filter.setAttribute('id', FILTER_ID);
  filter.setAttribute('filterUnits', 'objectBoundingBox');
  filter.setAttribute('x', '0%');
  filter.setAttribute('y', '0%');
  filter.setAttribute('width', '100%');
  filter.setAttribute('height', '100%');
  filter.setAttribute('color-interpolation-filters', 'sRGB');

  const map = document.createElementNS(SVG_NS, 'feImage');
  map.setAttribute('result', 'warpMap');
  map.setAttribute('x', '0');
  map.setAttribute('y', '0');
  map.setAttribute('width', '100%');
  map.setAttribute('height', '100%');
  map.setAttribute('preserveAspectRatio', 'none');

  const disp = document.createElementNS(SVG_NS, 'feDisplacementMap');
  disp.setAttribute('in', 'SourceGraphic');
  disp.setAttribute('in2', 'warpMap');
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
  return true;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

/** 生成位移贴图：R 通道 = 水平（正→内容向左），G 通道 = 垂直（上负下正→内容向点击高度收拢） */
function buildMapUrl(centerY: number): string {
  const key = centerY.toFixed(3);
  if (key === lastMapKey) return (feMap?.getAttribute('href') || '') as string;
  const size = MAP_RES;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';
  const img = ctx.createImageData(size, size);
  const data = img.data;
  for (let py = 0; py < size; py += 1) {
    const v = (py + 0.5) / size;
    for (let px = 0; px < size; px += 1) {
      const u = (px + 0.5) / size;
      // 左侧最强，到内容宽度约 55% 时衰减为 0，中右侧完全不变形
      const fx = u < 0.55 ? Math.pow(1 - u / 0.55, 1.5) : 0;
      const dx = clamp(fx * 0.2, -1, 1);
      const dy = clamp((v - centerY) * 2.6 * fx, -1, 1);
      const o = (py * size + px) * 4;
      data[o] = Math.round(128 + 127 * dx);
      data[o + 1] = Math.round(128 + 127 * dy);
      data[o + 2] = 128;
      data[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  const url = canvas.toDataURL('image/png');
  lastMapKey = key;
  return url;
}

function cancelWarp(): void {
  if (rafId) window.cancelAnimationFrame(rafId);
  rafId = 0;
  if (activeWrap) {
    activeWrap.style.filter = '';
    activeWrap = null;
  }
}

/** 在 wrap 上播放一次左侧局部弯曲（约 0.9s 缓动拉直）。 */
export function playPageWarp(wrap: HTMLElement, centerRatio: number, durationMs = 1050): void {
  cancelWarp();
  if (!ensureFilter() || !feMap || !feDisp) return;
  const centerY = clamp(centerRatio, 0.12, 0.88);
  const url = buildMapUrl(centerY);
  if (!url) return;
  feMap.setAttribute('href', url);
  feMap.setAttributeNS(XLINK_NS, 'xlink:href', url);
  feDisp.setAttribute('scale', String(MAX_SCALE));
  wrap.style.filter = `url(#${FILTER_ID})`;
  activeWrap = wrap;
  const start = performance.now();
  const step = (now: number): void => {
    if (activeWrap !== wrap) return;
    const t = Math.min(1, (now - start) / durationMs);
    // smoothstep：前段保持弯曲态，后段再慢慢拉直
    const eased = t * t * (3 - 2 * t);
    feDisp!.setAttribute('scale', (MAX_SCALE * (1 - eased)).toFixed(2));
    if (t < 1) {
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
