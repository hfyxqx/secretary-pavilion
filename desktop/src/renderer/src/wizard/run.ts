import { api, el, esc } from '../shared.js';
import { writeClipboard } from '../clipboard.js';
import { button as uiButton, statusBox as uiStatusBox } from '../ui.js';

export async function copyText(text: string): Promise<boolean> {
  return writeClipboard(text);
}

export function copyLine(label: string, value: string, note?: string): HTMLElement {
  const wrap = el('div');
  wrap.appendChild(el('label', {}, esc(label)));
  const line = el('div', { class: 'copy-line' });
  const input = el('input', { readonly: 'readonly' });
  input.value = value;
  const btn = el('button', {}, '复制');
  btn.addEventListener('click', async () => {
    const ok = await copyText(value);
    btn.textContent = ok ? '已复制' : '复制失败';
    setTimeout(() => {
      btn.textContent = '复制';
    }, 1500);
  });
  line.appendChild(input);
  line.appendChild(btn);
  wrap.appendChild(line);
  if (note) wrap.appendChild(el('div', { class: 'muted', style: 'font-size:12px' }, esc(note)));
  return wrap;
}

export function statusBox(kind: 'ok' | 'err' | 'waiting', text: string): HTMLElement {
  return uiStatusBox(kind, text);
}

let activePoll: number | null = null;
let pollToken = 0;

export function startPoll(fn: () => Promise<boolean>, ms = 3000): void {
  stopPoll();
  const token = ++pollToken;
  const tick = async () => {
    if (token !== pollToken) return;
    try {
      const stop = await fn();
      // 轮询回调里可能已经切到下一步并启动了新轮询（如连接成功 → 进入截取提示词），
      // 这时旧的 token 已失效，绝不能把新的定时器停掉。
      if (stop && token === pollToken) stopPoll();
    } catch {
      // 下一轮继续
    }
  };
  tick();
  activePoll = window.setInterval(tick, ms);
}

export function stopPoll(): void {
  pollToken += 1;
  if (activePoll) {
    window.clearInterval(activePoll);
    activePoll = null;
  }
}

export interface SetupStatus {
  setup: { completed: boolean; steps: Record<string, boolean> };
  ends: Record<string, { name: string; online: boolean; lastSeen?: number }>;
  clients?: Record<string, { lastSeen: number; count?: number }>;
  authFails?: Record<string, number>;
  captureEnds: Record<string, { hash: string; capturedAt: number; length: number }>;
  keepEnds: string[];
  unifiedReady: boolean;
}

export async function fetchStatus(): Promise<SetupStatus | null> {
  const r = await api<SetupStatus>('/v1/admin/setup');
  return r.ok ? r.data : null;
}

export async function markStep(steps: Record<string, boolean>, completed?: boolean): Promise<void> {
  await api('/v1/admin/setup', 'POST', completed === undefined ? { steps } : { steps, completed });
}

export function stepActions(...nodes: HTMLElement[]): HTMLElement {
  const row = el('div', { class: 'step-actions' });
  for (const n of nodes) row.appendChild(n);
  return row;
}

export function bigButton(label: string): HTMLButtonElement {
  return uiButton(label, 'primary');
}

export function ghostButton(label: string): HTMLButtonElement {
  return uiButton(label, 'ghost');
}

export interface WizardClientConfig {
  baseUrl: string;
  chatEndpoint: string;
  token: string;
}

export interface EngineSelection {
  provider: string;
  mem0Base: string;
  info: { id?: string; label?: string; ready: boolean; error?: string; details?: Record<string, any> };
  docs: Array<Record<string, any>>;
  environment?: string;
}

export interface WizardCtx {
  panel: HTMLElement;
  clientCfg: WizardClientConfig;
  state: { firstEnd?: string; secondEnd?: string; engine?: EngineSelection };
  goNext: (steps?: number) => void;
  goTo: (key: string) => void;
  refreshStatus: () => Promise<SetupStatus | null>;
  onDone: (next?: { page?: string; testbench?: boolean }) => void;
  /** 先退出引导去逛管理台（不标记完成；概览页会留「继续引导」入口） */
  exit: () => void;
}
