export interface ToastOptions {
  error?: boolean;
  action?: { label: string; onClick: () => void };
  sticky?: boolean;
}

let host: HTMLElement | null = null;
let timer: number | null = null;

function ensureHost(): HTMLElement {
  if (host && document.body.contains(host)) return host;
  host = document.createElement('div');
  host.className = 'toast';
  // 提示是「结果通知」：读屏软件要能播报，但不该抢走焦点
  host.setAttribute('aria-live', 'polite');
  document.body.appendChild(host);
  return host;
}

export function showToast(message: string, opts: ToastOptions = {}): void {
  const box = ensureHost();
  box.replaceChildren();
  const text = document.createElement('span');
  text.textContent = message;
  box.appendChild(text);

  if (opts.action) {
    const btn = document.createElement('button');
    btn.textContent = opts.action.label;
    btn.addEventListener('click', () => {
      opts.action?.onClick();
      hide();
    });
    box.appendChild(btn);
  }

  const close = document.createElement('button');
  close.className = 'x';
  close.textContent = '×';
  close.addEventListener('click', hide);
  box.appendChild(close);

  box.className = `toast show${opts.error ? ' error' : ''}`;
  if (timer) window.clearTimeout(timer);
  const ms = opts.sticky ? 0 : opts.error ? 6000 : 2600;
  if (ms > 0) timer = window.setTimeout(hide, ms);
}

function hide(): void {
  if (host) host.className = 'toast';
  if (timer) {
    window.clearTimeout(timer);
    timer = null;
  }
}
