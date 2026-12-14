import { api, el, esc, page, saveSettings } from './shared.js';
import { bigButton, copyLine, ghostButton, statusBox } from './wizard/run.js';
import { subscribe } from './state.js';

interface AccessStatus {
  tokenSet: boolean;
  tailscale: {
    helperBuilt: boolean;
    helperBuilding: boolean;
    buildError: string;
    state: 'disabled' | 'starting' | 'auth_required' | 'ready' | 'error';
    running: boolean;
    ip: string;
    dnsName: string;
    authUrl: string;
    remoteUrl: string;
    chatEndpoint: string;
    error: string;
    logs: string[];
  };
  cloudflared: {
    installed: boolean;
    downloading: boolean;
    downloadError: string;
    state: 'stopped' | 'starting' | 'running' | 'error';
    running: boolean;
    mode: 'quick' | 'named';
    url: string;
    chatEndpoint: string;
    error: string;
    logs: string[];
  };
}

export async function renderAccessPage(main: HTMLElement): Promise<void> {
  const root = page('远程访问', '出门在外也能连上代理：默认用内置 Tailscale，也可以用 Cloudflare 临时地址');
  const host = el('div');
  root.appendChild(host);
  main.replaceChildren(root);
  await mountAccessPanel(host);
}

export async function mountAccessPanel(host: HTMLElement): Promise<void> {
  let lastKey = '';

  const structKey = (st: AccessStatus): string =>
    JSON.stringify({
      tokenSet: st.tokenSet,
      ts: [
        st.tailscale.state,
        st.tailscale.helperBuilding,
        st.tailscale.helperBuilt,
        st.tailscale.error,
        st.tailscale.authUrl,
        st.tailscale.remoteUrl,
        st.tailscale.chatEndpoint,
        st.tailscale.dnsName,
        st.tailscale.ip,
      ],
      cf: [
        st.cloudflared.state,
        st.cloudflared.downloading,
        st.cloudflared.installed,
        st.cloudflared.error,
        st.cloudflared.url,
        st.cloudflared.chatEndpoint,
      ],
    });

  const paint = (st: AccessStatus, force = false): void => {
    if (!host.isConnected) return;
    const key = structKey(st);
    if (!force && key === lastKey) return;
    // 重建卡片前保住正在输入的授权密钥：后台轮询不得清空输入框
    const typing = host.querySelector<HTMLInputElement>('input[type="password"]');
    const draft = typing?.value ?? '';
    const wasFocused = Boolean(typing && document.activeElement === typing);
    host.replaceChildren();
    host.appendChild(tokenCard(st, redraw));
    host.appendChild(tailscaleCard(st, redraw));
    host.appendChild(cloudflareCard(st, redraw));
    if (draft) {
      const next = host.querySelector<HTMLInputElement>('input[type="password"]');
      if (next) {
        next.value = draft;
        if (wasFocused) next.focus();
      }
    }
    lastKey = key;
  };

  const redraw = async (): Promise<void> => {
    const r = await api<AccessStatus>('/v1/admin/access');
    if (!r.ok) {
      host.replaceChildren(statusBox('err', r.error || '读取远程访问状态失败'));
      lastKey = '';
      return;
    }
    paint(r.data as AccessStatus, true);
  };

  await redraw();
  // 单点轮询：跟随 state.ts（基础 15s；通道准备中自动提速到 3s），页面不再自己起定时器
  const unsub = subscribe((s) => {
    if (!host.isConnected) {
      unsub();
      return;
    }
    const st = s.access as AccessStatus | null;
    if (st) paint(st);
  });
}

function tokenCard(st: AccessStatus, redraw: () => Promise<void>): HTMLElement {
  const card = el('div', { class: 'card' });
  card.appendChild(el('h3', {}, '访问口令'));
  if (st.tokenSet) {
    card.appendChild(el('div', { class: 'muted', style: 'font-size:12.5px' }, '已设置。客户端连接远程地址时，需要携带这个口令（Bearer）。这个口令只在生成的那一次显示，生成之后代理不会再把它明文给出来；「设置」页里的「访问口令」是管理端自己连代理用的，不是查看或重设这个口令的地方。'));
    return card;
  }
  card.appendChild(
    el('div', { class: 'muted', style: 'font-size:12.5px;line-height:1.7' }, '远程访问必须先有口令，防止别人不请自来。点一下生成，只显示这一次，请立刻复制保存。'),
  );
  const row = el('div', { class: 'row', style: 'margin-top:10px' });
  const btn = bigButton('生成访问口令');
  row.appendChild(btn);
  card.appendChild(row);
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    btn.textContent = '生成中…';
    const r = await api<{ token?: string }>('/v1/admin/access/token/generate', 'POST');
    btn.disabled = false;
    btn.textContent = '生成访问口令';
    if (!r.ok || !r.data?.token) {
      row.appendChild(statusBox('err', r.error || '生成失败'));
      return;
    }
    saveSettings({ token: r.data.token });
    card.replaceChildren();
    card.appendChild(el('h3', {}, '访问口令（只显示这一次）'));
    card.appendChild(copyLine('口令', r.data.token, '已自动保存到代理配置与管理端本机设置；请记录在你的密码管理里。'));
    const ok = ghostButton('我已保存，继续');
    card.appendChild(el('div', { class: 'row', style: 'margin-top:10px' }, ''));
    card.lastChild?.appendChild(ok);
    ok.addEventListener('click', () => void redraw());
  });
  return card;
}

function stateTag(text: string, kind: 'ok' | 'off' | 'warn' | 'err'): HTMLElement {
  const cls = kind === 'ok' ? 'tag ok' : 'tag off';
  return el('span', { class: cls, style: kind === 'err' ? 'color:var(--err)' : kind === 'warn' ? 'color:var(--warn)' : '' }, text);
}

function tailscaleCard(st: AccessStatus, redraw: () => Promise<void>): HTMLElement {
  const ts = st.tailscale;
  const card = el('div', { class: 'card' });
  const head = el('div', { class: 'row' });
  head.appendChild(el('h3', { style: 'margin:0' }, 'Tailscale（推荐）'));
  const label = ts.state === 'ready' ? '已就绪' : ts.helperBuilding ? '准备中' : ts.state === 'auth_required' ? '待登录' : ts.state === 'error' ? '出错' : ts.state === 'starting' ? '启动中' : '未启用';
  head.appendChild(stateTag(label, ts.state === 'ready' ? 'ok' : ts.state === 'error' ? 'err' : ts.state === 'disabled' ? 'off' : 'warn'));
  card.appendChild(head);
  card.appendChild(
    el(
      'div',
      { class: 'muted', style: 'font-size:12.5px;line-height:1.7;margin-top:6px' },
      '内置 Tailscale，不需要在电脑上装 VPN 客户端。手机/平板装 Tailscale（或 NovaScale 这类内置客户端）登录同一账号，就能直接访问代理。',
    ),
  );

  if (ts.state === 'ready' && ts.remoteUrl) {
    card.appendChild(copyLine('远程接口地址', ts.chatEndpoint));
    card.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-top:4px' }, `节点：${esc(ts.dnsName || ts.ip)}。把它填进手机客户端的模型接口，口令填 Bearer。`));
    const row = el('div', { class: 'row', style: 'margin-top:10px' });
    const off = ghostButton('停用');
    row.appendChild(off);
    card.appendChild(row);
    off.addEventListener('click', async () => {
      await api('/v1/admin/access/tsnet/disable', 'POST');
      await redraw();
    });
    return card;
  }

  if (ts.state === 'auth_required' && ts.authUrl) {
    card.appendChild(statusBox('waiting', '需要登录一次 Tailscale 账号，登录后会自动就绪。'));
    card.appendChild(copyLine('登录链接（浏览器打开）', ts.authUrl));
    const row = el('div', { class: 'row', style: 'margin-top:10px' });
    const open = bigButton('打开登录页面');
    row.appendChild(open);
    card.appendChild(row);
    open.addEventListener('click', () => window.open(ts.authUrl, '_blank'));
    return card;
  }

  if (ts.helperBuilding) {
    card.appendChild(statusBox('waiting', '首次使用正在准备内置组件（下载编译，约几分钟），完成后会自动继续。'));
    return card;
  }

  if (ts.state === 'error') {
    card.appendChild(statusBox('err', ts.error || '启动失败'));
  }
  if (!ts.helperBuilt) {
    card.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-top:8px' }, '首次启用会自动准备内置组件。'));
  }

  card.appendChild(el('label', {}, '授权密钥（可选，有的话免登录）'));
  const keyInput = el('input', { type: 'password', placeholder: 'tskey-auth-…（可留空走网页登录）' });
  card.appendChild(keyInput);

  const row = el('div', { class: 'row', style: 'margin-top:10px' });
  const btn = bigButton('启用内置 Tailscale');
  row.appendChild(btn);
  card.appendChild(row);
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    btn.textContent = '正在启用…';
    const key = keyInput.value.trim();
    const r = await api('/v1/admin/access/tsnet/enable', 'POST', key ? { authKey: key } : {});
    btn.disabled = false;
    btn.textContent = '启用内置 Tailscale';
    if (!r.ok) {
      row.appendChild(statusBox('err', r.error || '启用失败'));
      return;
    }
    await redraw();
  });
  return card;
}

function cloudflareCard(st: AccessStatus, redraw: () => Promise<void>): HTMLElement {
  const cf = st.cloudflared;
  const card = el('div', { class: 'card' });
  const head = el('div', { class: 'row' });
  head.appendChild(el('h3', { style: 'margin:0' }, 'Cloudflare 临时地址'));
  const label = cf.state === 'running' ? '已开启' : cf.state === 'starting' ? '启动中' : cf.state === 'error' ? '出错' : cf.downloading ? '准备中' : '未开启';
  head.appendChild(stateTag(label, cf.state === 'running' ? 'ok' : cf.state === 'error' ? 'err' : cf.state === 'stopped' && !cf.downloading ? 'off' : 'warn'));
  card.appendChild(head);
  card.appendChild(
    el(
      'div',
      { class: 'muted', style: 'font-size:12.5px;line-height:1.7;margin-top:6px' },
      '给一个公网临时地址（地址每次启动都会变），适合临时出门用；不需要 Cloudflare 账号。用完记得关闭。',
    ),
  );

  if (cf.state === 'running' && cf.url) {
    card.appendChild(copyLine('公网接口地址', cf.chatEndpoint));
    card.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-top:4px' }, '这是公网地址，务必配合访问口令使用。'));
    const row = el('div', { class: 'row', style: 'margin-top:10px' });
    const off = ghostButton('关闭隧道');
    row.appendChild(off);
    card.appendChild(row);
    off.addEventListener('click', async () => {
      await api('/v1/admin/access/cloudflared/stop', 'POST');
      await redraw();
    });
    return card;
  }

  if (cf.state === 'error') card.appendChild(statusBox('err', cf.error || '启动失败'));
  if (cf.downloading) {
    card.appendChild(statusBox('waiting', '正在下载 cloudflared，完成后会自动继续启动。'));
  }

  const row = el('div', { class: 'row', style: 'margin-top:10px' });
  const btn = bigButton('开启临时地址');
  row.appendChild(btn);
  card.appendChild(row);
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    btn.textContent = '正在启动…';
    const r = await api<{ ok?: boolean; pendingDownload?: boolean; url?: string; error?: string }>(
      '/v1/admin/access/cloudflared/start',
      'POST',
      { mode: 'quick' },
    );
    btn.disabled = false;
    btn.textContent = '开启临时地址';
    if (!r.ok) {
      row.appendChild(statusBox('err', r.error || '启动失败'));
      return;
    }
    await redraw();
  });
  return card;
}
