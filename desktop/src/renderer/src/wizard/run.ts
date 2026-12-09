import { api, el, esc } from '../shared.js';

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // file:// 下 clipboard API 可能不可用，走兜底
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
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
  return el('div', { class: `status-box ${kind}` }, esc(text));
}

let activePoll: number | null = null;

export function startPoll(fn: () => Promise<boolean>, ms = 3000): void {
  stopPoll();
  const tick = async () => {
    try {
      const stop = await fn();
      if (stop) stopPoll();
    } catch {
      // 下一轮继续
    }
  };
  tick();
  activePoll = window.setInterval(tick, ms);
}

export function stopPoll(): void {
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
  return el('button', { class: 'btn' }, esc(label));
}

export function ghostButton(label: string): HTMLButtonElement {
  return el('button', { class: 'btn ghost' }, esc(label));
}

export interface WizardClientConfig {
  baseUrl: string;
  chatEndpoint: string;
  token: string;
}

export interface WizardCtx {
  panel: HTMLElement;
  clientCfg: WizardClientConfig;
  state: { firstEnd?: string; secondEnd?: string };
  goNext: (steps?: number) => void;
  goTo: (key: string) => void;
  refreshStatus: () => Promise<SetupStatus | null>;
}
