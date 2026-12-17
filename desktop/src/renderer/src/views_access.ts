import { api, el, esc, page, saveSettings } from './shared.js';
import { bigButton, copyLine, ghostButton, statusBox } from './wizard/run.js';
import { subscribe } from './state.js';
import { advanced, modal } from './ui.js';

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
    host.appendChild(summaryBar(st));
    host.appendChild(tokenCard(st, redraw));
    host.appendChild(tailscaleCard(st, redraw));
    host.appendChild(cloudflareCard(st, redraw));
    host.appendChild(mobileGuideCard(st));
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

function summaryBar(st: AccessStatus): HTMLElement {
  const tsOn = st.tailscale.state === 'ready';
  const cfOn = st.cloudflared.state === 'running';
  let text = '远程通道未开启';
  if (tsOn && cfOn) text = 'Tailscale 已就绪 · Cloudflare 已开启（建议只保留一个通道）';
  else if (tsOn) text = 'Tailscale 已就绪';
  else if (cfOn) text = st.cloudflared.mode === 'named' ? 'Cloudflare 命名隧道已开启' : 'Cloudflare 临时地址已开启';
  const box = statusBox(tsOn || cfOn ? 'ok' : 'waiting', text);
  box.style.marginBottom = '12px';
  return box;
}

function showGeneratedToken(card: HTMLElement, token: string, redraw: () => Promise<void>): void {
  card.replaceChildren();
  card.appendChild(el('h3', {}, '访问口令（只显示这一次）'));
  card.appendChild(copyLine('口令', token, '已自动保存到代理配置与管理端本机设置；请记录在你的密码管理里。'));
  const ok = ghostButton('我已保存，继续');
  card.appendChild(el('div', { class: 'row', style: 'margin-top:10px' }, ''));
  card.lastChild?.appendChild(ok);
  ok.addEventListener('click', () => void redraw());
}

function tokenCard(st: AccessStatus, redraw: () => Promise<void>): HTMLElement {
  const card = el('div', { class: 'card' });
  card.appendChild(el('h3', {}, '访问口令'));
  if (st.tokenSet) {
    card.appendChild(
      el(
        'div',
        { class: 'muted', style: 'font-size:12.5px;line-height:1.7' },
        '已设置。客户端连接远程地址时，需要携带这个口令（Bearer）。口令只在生成的那一次显示；如需更换可点下面的「重设口令」。',
      ),
    );
    const row = el('div', { class: 'row', style: 'margin-top:10px' });
    const btn = ghostButton('重设口令');
    row.appendChild(btn);
    card.appendChild(row);
    const out = el('div', { style: 'margin-top:8px' });
    card.appendChild(out);
    btn.addEventListener('click', async () => {
      const confirmed = await modal({
        title: '重设访问口令？',
        body: '重设后所有已连接的远程客户端都会立即失效，需要用新口令重新连接；原口令将无法找回。管理端本机会自动保存新口令。',
        confirmLabel: '重设口令',
        cancelLabel: '取消',
        danger: true,
      });
      if (!confirmed) return;
      btn.disabled = true;
      btn.textContent = '生成中…';
      const r = await api<{ token?: string }>('/v1/admin/access/token/generate', 'POST');
      if (!r.ok || !r.data?.token) {
        btn.disabled = false;
        btn.textContent = '重设口令';
        out.replaceChildren(statusBox('err', r.error || '重设失败'));
        return;
      }
      saveSettings({ token: r.data.token });
      showGeneratedToken(card, r.data.token, redraw);
    });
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
    showGeneratedToken(card, r.data.token, redraw);
  });
  return card;
}

function stateTag(text: string, kind: 'ok' | 'off' | 'warn' | 'err'): HTMLElement {
  const cls = kind === 'ok' ? 'tag ok' : 'tag off';
  return el('span', { class: cls, style: kind === 'err' ? 'color:var(--err)' : kind === 'warn' ? 'color:var(--warn)' : '' }, text);
}

function mobileGuideCard(st: AccessStatus): HTMLElement {
  const card = el('div', { class: 'card' });
  card.appendChild(el('h3', { style: 'margin:0 0 8px' }, '手机连接步骤'));

  const ts = st.tailscale;
  const cf = st.cloudflared;
  const tsReady = ts.state === 'ready' && Boolean(ts.remoteUrl);
  const cfReady = cf.state === 'running' && Boolean(cf.url);
  if (!tsReady && !cfReady) {
    card.appendChild(statusBox('waiting', '还没有可用的远程通道：先在本页启用 Tailscale 或 Cloudflare；就绪后这里会显示对应地址和手机连接步骤。'));
    return card;
  }

  const useTs = tsReady;
  const channelName = useTs ? 'Tailscale' : 'Cloudflare';
  const endpoint = useTs ? ts.chatEndpoint : cf.chatEndpoint;
  const baseUrl = useTs ? `${ts.remoteUrl}/v1` : `${cf.url}/v1`;
  card.appendChild(
    el(
      'div',
      { class: 'muted', style: 'font-size:12.5px;line-height:1.7;margin-bottom:10px' },
      `当前按「${channelName}」通道指引${tsReady && cfReady ? '；Cloudflare 也处于开启状态，建议只保留一个通道' : ''}。`,
    ),
  );
  if (!st.tokenSet) {
    card.appendChild(statusBox('waiting', '还没有访问口令：先到本页「访问口令」卡片生成一个，手机连接时要用。'));
  }

  const ol = el('ol', { style: 'padding-left:18px;font-size:12.5px;line-height:1.8;margin:0' });
  ol.appendChild(
    el(
      'li',
      {},
      useTs
        ? '手机准备：安装 Tailscale（或 NovaScale 这类内置 Tailscale 客户端），用和电脑端授权的同一个 Tailscale 账号登录。'
        : '手机准备：不用安装额外 App，手机用普通移动网络或 Wi-Fi 就能访问；这个公网地址每次重启会变，用完记得关闭隧道。',
    ),
  );

  const addrLi = el('li', {}, '在手机上的 agent 客户端里打开「模型 / API 设置」，把地址填成下面其中一条（只填一条）：');
  addrLi.appendChild(copyLine('模型接口地址（完整路径）', endpoint));
  addrLi.appendChild(
    copyLine('基础地址（Base URL）', baseUrl, '有的客户端会自己补 /chat/completions，就填这条；两条只填一条。'),
  );
  ol.appendChild(addrLi);

  ol.appendChild(
    el(
      'li',
      {},
      st.tokenSet
        ? '访问口令：在客户端的 API Key / 访问口令栏里填电脑上设置的那个口令（Bearer）。如果忘了，可在本页「访问口令」卡片点「重设口令」。'
        : '访问口令：先到本页「访问口令」卡片生成并保存，再填进客户端的 API Key / 访问口令栏（Bearer）。',
    ),
  );
  ol.appendChild(
    el('li', {}, '保持手机联网，在客户端里发一句「你好」；回到管理端「设备与工具」，看到这台设备在线或有最近联系记录，即表示接通。'),
  );
  card.appendChild(ol);
  return card;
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
    card.appendChild(copyLine('模型接口地址（完整路径）', ts.chatEndpoint));
    card.appendChild(copyLine('基础地址（Base URL）', `${ts.remoteUrl}/v1`, '有的客户端会自己补 /chat/completions，就填这条；两条只填一条。'));
    card.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-top:4px' }, `节点：${esc(ts.dnsName || ts.ip)}。`));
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
    card.appendChild(copyLine('模型接口地址（完整路径）', cf.chatEndpoint));
    card.appendChild(copyLine('基础地址（Base URL）', `${cf.url}/v1`, '有的客户端会自己补 /chat/completions，就填这条；两条只填一条。'));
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

  const adv = advanced('高级：使用 Cloudflare 命名隧道');
  adv.body.appendChild(
    el(
      'div',
      { class: 'muted', style: 'font-size:12px;line-height:1.7' },
      '已有 Cloudflare 后台生成的隧道 Token 时，可以直接用命名隧道启动（地址固定，不随重启变化）。',
    ),
  );
  const tokenIn = el('input', { type: 'password', placeholder: '粘贴命名隧道 Token', autocomplete: 'off' });
  adv.body.appendChild(tokenIn);
  const namedOut = el('div', { style: 'margin-top:8px' });
  const namedBtn = ghostButton('用命名隧道启动');
  namedBtn.style.marginTop = '8px';
  adv.body.appendChild(namedBtn);
  adv.body.appendChild(namedOut);
  namedBtn.addEventListener('click', async () => {
    const token = tokenIn.value.trim();
    if (!token) {
      namedOut.replaceChildren(statusBox('err', '先粘贴命名隧道 Token'));
      return;
    }
    namedBtn.disabled = true;
    namedBtn.textContent = '正在启动…';
    const r = await api<{ ok?: boolean; error?: string }>('/v1/admin/access/cloudflared/start', 'POST', {
      mode: 'named',
      token,
    });
    namedBtn.disabled = false;
    namedBtn.textContent = '用命名隧道启动';
    if (!r.ok) {
      namedOut.replaceChildren(statusBox('err', r.error || '启动失败'));
      return;
    }
    namedOut.replaceChildren(statusBox('ok', '命名隧道启动中，就绪后状态会自动更新。'));
    await redraw();
  });
  card.appendChild(adv.root);
  return card;
}
