import { api, el, esc, saveSettings } from '../shared.js';
import { writeClipboard } from '../clipboard.js';
import { errorState } from '../errors.js';
import {
  advanced,
  button,
  card,
  copyField,
  emptyState,
  modal,
  note,
  pageHeader,
  pill,
  setLoading,
  skeleton,
  statusBox,
  toast,
} from '../ui.js';
import { subscribe, type ProxyState } from '../state.js';
import { openTailscaleLoginQr } from './authQr.js';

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
  };
}

interface AgentConnection {
  id: string;
  name?: string;
  token?: string;
  mobilePort?: number;
  bridgePort?: number;
  confirmedAt?: string | null;
  connected?: boolean;
}

interface AgentConnPayload {
  ok?: boolean;
  connections?: AgentConnection[];
}

interface MobileStatus {
  enabled?: boolean;
  state?: string;
  ready?: boolean;
  localPort?: number;
  authUrl?: string;
  error?: string;
}

interface HandEnd {
  id: string;
  name?: string;
  mcpStatus?: string;
  tsnetMobile?: MobileStatus | null;
}

function goDevices(): void {
  window.dispatchEvent(new CustomEvent('secretary-pavilion:navigate', { detail: { page: 'devices' } }));
}

function activeRemote(access: AccessStatus): { name: string; base: string; chat: string } | null {
  if (access.tailscale.state === 'ready' && access.tailscale.remoteUrl) {
    return {
      name: 'Tailscale',
      base: `${access.tailscale.remoteUrl}/v1`,
      chat: access.tailscale.chatEndpoint,
    };
  }
  if (access.cloudflared.state === 'running' && access.cloudflared.url) {
    return {
      name: 'Cloudflare',
      base: `${access.cloudflared.url}/v1`,
      chat: access.cloudflared.chatEndpoint,
    };
  }
  return null;
}

function structKey(st: AccessStatus): unknown[] {
  const ts = st.tailscale;
  const cf = st.cloudflared;
  return [
    st.tokenSet,
    ts.state,
    ts.helperBuilding,
    ts.helperBuilt,
    ts.buildError,
    ts.error,
    ts.authUrl,
    ts.remoteUrl,
    ts.chatEndpoint,
    ts.dnsName,
    ts.ip,
    cf.state,
    cf.downloading,
    cf.downloadError,
    cf.installed,
    cf.error,
    cf.url,
    cf.chatEndpoint,
  ];
}

export async function renderAccessPage(host: HTMLElement, opts?: { file?: string; sessionId?: string }): Promise<void> {
  void opts;
  let access: AccessStatus | null = null;
  let accessError: { ok: boolean; status: number; error?: string } | null = null;
  let accessLoading = true;
  let conns: AgentConnPayload | null = null;
  let connsError = '';
  let agentsLoading = true;
  let hands = new Map<string, HandEnd>();
  let freshToken = '';
  let lastKey = '';
  const expandedAgents = new Set<string>();
  // 远程通道首次准备（编译 tsnet / 下载 cloudflared）完成后自动续上刚才那一步
  let wantTs: { authKey?: string } | null = null;
  let wantCf: { mode: 'quick' | 'named'; token?: string } | null = null;
  let prevTsBuilding = false;
  let prevCfDownloading = false;

  const tryAutoContinue = (): void => {
    if (!access) return;
    const ts = access.tailscale;
    const cf = access.cloudflared;
    if (wantTs && prevTsBuilding && !ts.helperBuilding) {
      const opts = wantTs;
      wantTs = null;
      if (ts.helperBuilt && !ts.buildError && ts.state !== 'starting' && ts.state !== 'ready') {
        void api('/v1/admin/access/tsnet/enable', 'POST', opts.authKey ? { authKey: opts.authKey } : {}).then(() => redraw());
      }
    }
    if (wantCf && prevCfDownloading && !cf.downloading) {
      const payload = wantCf;
      wantCf = null;
      if (cf.installed && !cf.downloadError && cf.state === 'stopped') {
        void api('/v1/admin/access/cloudflared/start', 'POST', payload).then(() => redraw());
      }
    }
    prevTsBuilding = ts.helperBuilding;
    prevCfDownloading = cf.downloading;
  };

  const redraw = async (): Promise<void> => {
    accessLoading = true;
    const r = await api<AccessStatus>('/v1/admin/access');
    if (!host.isConnected) return;
    accessLoading = false;
    if (!r.ok || !r.data) {
      accessError = { ok: false, status: r.status, error: r.error || '读取远程访问状态失败' };
      if (r.status !== 401) toast(accessError.error || '读取远程访问状态失败', { error: true });
      paint(true);
      return;
    }
    accessError = null;
    access = r.data;
    paint(true);
  };

  const loadAgents = async (): Promise<void> => {
    agentsLoading = true;
    connsError = '';
    const [cc, mh] = await Promise.all([
      api<AgentConnPayload>('/v1/admin/agent-connections'),
      api<{ ends?: HandEnd[] }>('/v1/admin/mcp-hands'),
    ]);
    if (!host.isConnected) return;
    agentsLoading = false;
    if (!cc.ok || !cc.data) {
      connsError = cc.error || '读取 agent 连接密钥失败';
    } else {
      conns = cc.data;
    }
    if (mh.ok && mh.data?.ends) {
      const next = new Map<string, HandEnd>();
      for (const e of mh.data.ends) next.set(e.id, e);
      hands = next;
    }
    paint(true);
  };

  const generateToken = async (btn: HTMLButtonElement): Promise<void> => {
    setLoading(btn, '生成中…');
    const r = await api<{ token?: string }>('/v1/admin/access/token/generate', 'POST');
    setLoading(btn, null);
    if (!r.ok || !r.data?.token) {
      toast(r.error || '生成口令失败', { error: true });
      return;
    }
    saveSettings({ token: r.data.token });
    freshToken = r.data.token;
    access = { ...(access as AccessStatus), tokenSet: true };
    paint(true);
  };

  const adminTokenCard = (st: AccessStatus): HTMLElement => {
    const box = card('管理口令（全局）');
    box.appendChild(
      note('管理端和引导页用这个口令；agent 客户端优先用该 agent 自己的专属密钥，全局口令也可以作为兼容口令直接连代理。'),
    );
    if (freshToken) {
      box.appendChild(
        copyField('新口令（只显示这一次）', freshToken, '已自动保存到代理配置与管理端本机设置；请记录到你的密码管理里。'),
      );
      const row = el('div', { class: 'row', style: 'margin-top:10px' });
      row.appendChild(
        button('我已保存，继续', 'primary', () => {
          freshToken = '';
          paint(true);
        }),
      );
      box.appendChild(row);
      return box;
    }
    if (!st.tokenSet) {
      box.appendChild(note('还没设置全局口令。远程通道开启前建议先生成一个；生成后只显示这一次。'));
      const row = el('div', { class: 'row', style: 'margin-top:10px' });
      const btn = button('生成访问口令', 'primary');
      btn.addEventListener('click', () => void generateToken(btn));
      row.appendChild(btn);
      box.appendChild(row);
      return box;
    }
    box.appendChild(
      note('已设置。重设后管理端旧口令立即失效（管理端本机会自动保存新口令）；各 agent 的专属密钥不受影响。'),
    );
    const row = el('div', { class: 'row', style: 'margin-top:10px' });
    const btn = button('重设口令', 'ghost', async () => {
      const confirmed = await modal({
        title: '重设管理口令？',
        body: '重设后管理端需要用新口令重新连接，原口令无法找回；各 agent 的专属密钥不受影响。管理端本机会自动保存新口令。',
        confirmLabel: '重设口令',
        cancelLabel: '取消',
        danger: true,
      });
      if (!confirmed) return;
      await generateToken(btn);
    });
    row.appendChild(btn);
    box.appendChild(row);
    return box;
  };

  const remoteAgentsCard = (st: AccessStatus): HTMLElement => {
    const box = card('远程接入信息（按 agent）');
    box.appendChild(
      note('每个 agent 有自己的专属密钥和远程地址：正在用哪个 agent 客户端，就填那个 agent 的那一份；密钥互不通用。'),
    );
    if (!conns) {
      if (connsError && !agentsLoading) {
        box.appendChild(statusBox('err', `读取 agent 连接信息失败：${connsError}`));
        box.appendChild(button('重试', 'ghost', () => void loadAgents()));
      } else {
        box.appendChild(skeleton('detail', 2));
      }
      return box;
    }
    const list = Array.isArray(conns.connections) ? conns.connections : [];
    if (!list.length) {
      box.appendChild(emptyState('还没有为 agent 生成连接密钥。', { label: '去接入 agent', onClick: goDevices }));
      return box;
    }
    const remote = activeRemote(st);
    for (const c of list) {
      const item = el('div', { class: 'list-item', style: 'cursor:default;margin-top:10px' });
      const head = el('div', {
        class: 'row',
        style: 'justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px',
      });
      head.appendChild(el('div', { style: 'font-weight:600;font-size:13px' }, esc(`${c.name || c.id}（${c.id}）`)));
      const tags = el('div', { class: 'row', style: 'align-items:center;gap:6px' });
      const h = hands.get(c.id);
      if (h?.mcpStatus === 'connected') tags.appendChild(pill('桥接已连接', 'ok'));
      const tm = h?.tsnetMobile;
      if (tm?.enabled) {
        tags.appendChild(
          tm.ready
            ? pill('远程助手已就绪', 'ok')
            : tm.state === 'auth_required'
              ? pill('远程助手待登录', 'warn')
              : tm.state === 'error'
                ? pill('远程助手出错', 'err')
                : pill('远程助手启动中', 'off'),
        );
      }
      head.appendChild(tags);
      item.appendChild(head);

      const settled = Boolean(c.confirmedAt || c.connected || h?.mcpStatus === 'connected');
      if (settled && !expandedAgents.has(c.id)) {
        item.appendChild(
          el('div', { class: 'muted', style: 'font-size:12px;margin-top:4px' }, '已接入，远程地址与专属密钥默认收起。'),
        );
        const toggleRow = el('div', { class: 'row', style: 'margin-top:8px;flex-wrap:wrap' });
        toggleRow.appendChild(
          button('显示远程接入信息', 'ghost', () => {
            expandedAgents.add(c.id);
            paint(true);
          }),
        );
        item.appendChild(toggleRow);
        box.appendChild(item);
        continue;
      }

      if (remote) {
        item.appendChild(
          copyField(
            `远程地址（${remote.name}，Base URL）`,
            remote.base,
            '填进这个 agent 客户端的「模型 / API 设置」；客户端会自己补 /chat/completions。',
          ),
        );
        item.appendChild(
          copyField('完整端点（chat/completions）', remote.chat, '客户端要求填完整 Chat Completions URL 时用这条。'),
        );
        item.appendChild(copyField('专属密钥（Bearer）', c.token || '', '只属于这个 agent 的专属密钥。'));
      } else {
        item.appendChild(
          note('还没有可用的远程通道：先在下面启用「内置 Tailscale」或「Cloudflare 临时地址」，这里就会出现远程地址。', 'warn'),
        );
      }

      if (tm?.enabled) {
        if (tm.ready) {
          const local = `http://127.0.0.1:${tm.localPort ?? c.mobilePort ?? 18787}/v1`;
          item.appendChild(
            copyField(
              '手机本机地址（填在手机客户端里）',
              local,
              '手机上的远程助手已就绪；在手机客户端里填这条地址，密钥仍是上面的专属密钥，手机不需要装 Tailscale App。',
            ),
          );
        } else if (tm.state === 'auth_required' && tm.authUrl) {
          const authUrl = tm.authUrl;
          item.appendChild(statusBox('waiting', '手机端远程助手还需要用 Tailscale 登录一次。'));
          const row = el('div', { class: 'row', style: 'margin-top:8px;flex-wrap:wrap' });
          row.appendChild(button('手机扫码登录', 'ghost', () => openTailscaleLoginQr(c.name || c.id, authUrl, c.id)));
          row.appendChild(button('电脑浏览器登录', 'ghost', () => window.open(authUrl, '_blank')));
          item.appendChild(row);
          item.appendChild(
            note('登录页打不开时：到「Agent 与工具」这个 agent 的卡片点「推送远程助手」，填 Tailscale 授权密钥重新推送即可免扫码登录。'),
          );
        } else if (tm.state === 'error') {
          item.appendChild(statusBox('err', `手机端远程助手出错：${tm.error || '到「Agent 与工具」对应行查看'}`));
        } else {
          item.appendChild(note(`手机端远程助手：${tm.state || '启动中'}，就绪后会显示手机本机地址。`));
        }
      } else if (h?.mcpStatus === 'connected') {
        item.appendChild(
          note('手机端不想装 Tailscale？在「Agent 与工具」这个 agent 的卡片里点「推送远程助手」，之后这里会显示手机本机地址。'),
        );
      } else {
        item.appendChild(
          note('要用手机远程访问这个 agent：先在「Agent 与工具」这个 agent 的卡片里「安装桥接…」，再「推送远程助手」；手机就不用装 Tailscale App。'),
        );
      }

      const copyRow = el('div', { class: 'row', style: 'margin-top:8px;flex-wrap:wrap' });
      if (settled) {
        copyRow.appendChild(
          button('收起远程接入信息', 'ghost', () => {
            expandedAgents.delete(c.id);
            paint(true);
          }),
        );
      }
      copyRow.appendChild(
        button('复制这个 agent 的远程接入信息', 'ghost', async () => {
          const lines = [`Agent：${c.name || c.id}（${c.id}）`];
          if (remote) {
            lines.push(`远程地址（Base URL）：${remote.base}`);
            lines.push(`完整端点：${remote.chat}`);
            lines.push(`专属密钥（Bearer）：${c.token || ''}`);
          }
          if (tm?.ready) lines.push(`手机本机地址：http://127.0.0.1:${tm.localPort ?? c.mobilePort ?? 18787}/v1`);
          if (!remote && !tm?.ready) lines.push('（还没有可用的远程通道或手机端助手）');
          const ok = await writeClipboard(lines.join('\n'));
          toast(ok ? '远程接入信息已复制' : '复制失败', { error: !ok });
        }),
      );
      item.appendChild(copyRow);
      box.appendChild(item);
    }
    return box;
  };

  const tailscaleCard = (st: AccessStatus): HTMLElement => {
    const ts = st.tailscale;
    const box = card();
    const head = el('div', { class: 'row', style: 'justify-content:space-between;align-items:center;margin-bottom:8px' });
    head.appendChild(el('h3', { style: 'margin:0;font-size:14px' }, '内置 Tailscale（推荐）'));
    const label =
      ts.state === 'ready'
        ? '已就绪'
        : ts.helperBuilding
          ? '准备中'
          : ts.state === 'auth_required'
            ? '待登录'
            : ts.state === 'error'
              ? '出错'
              : ts.state === 'starting'
                ? '启动中'
                : '未启用';
    head.appendChild(
      pill(label, ts.state === 'ready' ? 'ok' : ts.state === 'error' ? 'err' : ts.state === 'disabled' ? 'off' : 'warn'),
    );
    box.appendChild(head);
    box.appendChild(
      note('内置 Tailscale，电脑不需要装 VPN 客户端。手机/平板装 Tailscale（或 NovaScale 这类内置客户端）登录同一账号后，就能用上面按 agent 的远程地址访问；也可以推送手机端 tsnet 助手，手机不装 Tailscale App。'),
    );

    if (ts.state === 'ready' && ts.remoteUrl) {
      box.appendChild(
        copyField('通道地址（Base URL）', `${ts.remoteUrl}/v1`, '给没列在上面的通用客户端用；列表里的 agent 直接用各自那一份。'),
      );
      box.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-top:4px' }, esc(`节点：${ts.dnsName || ts.ip}。`)));
      const row = el('div', { class: 'row', style: 'margin-top:10px' });
      const stopBtn = button('停用', 'ghost');
      stopBtn.addEventListener('click', async () => {
        const ok = await modal({
          title: '停用内置 Tailscale？',
          body: '停用后在外面的手机/电脑会暂时连不上代理，已生成的专属密钥仍然有效，随时可以再启用。',
          confirmLabel: '停用',
          cancelLabel: '取消',
        });
        if (!ok) return;
        setLoading(stopBtn, '停用中…');
        const r = await api('/v1/admin/access/tsnet/disable', 'POST');
        setLoading(stopBtn, null);
        if (!r.ok) toast(r.error || '停用失败', { error: true });
        await redraw();
      });
      row.appendChild(stopBtn);
      box.appendChild(row);
      return box;
    }

    if (ts.state === 'auth_required' && ts.authUrl) {
      box.appendChild(statusBox('waiting', '需要登录一次 Tailscale 账号，登录后会自动就绪。'));
      box.appendChild(copyField('登录链接（浏览器打开）', ts.authUrl));
      const row = el('div', { class: 'row', style: 'margin-top:10px' });
      row.appendChild(button('打开登录页面', 'ghost', () => window.open(ts.authUrl, '_blank')));
      row.appendChild(button('手机扫码登录', 'primary', () => openTailscaleLoginQr('内置 Tailscale', ts.authUrl)));
      box.appendChild(row);

      box.appendChild(
        el('label', { style: 'display:block;margin-top:12px' }, '登录页打不开？改用授权密钥登录'),
      );
      const keyInput = el('input', {
        type: 'password',
        placeholder: 'tskey-auth-…（在 Tailscale 后台 Settings → Keys 生成）',
        autocomplete: 'off',
        'data-wp-key': 'tsnet-authkey-login',
      });
      box.appendChild(keyInput);
      const keyRow = el('div', { class: 'row', style: 'margin-top:8px' });
      const keyBtn = button('用授权密钥登录', 'ghost', async () => {
        const key = keyInput.value.trim();
        if (!key) {
          toast('先粘贴授权密钥（tskey-auth-…）', { error: true });
          return;
        }
        setLoading(keyBtn, '正在登录…');
        const r = await api<{ ok?: boolean; pendingBuild?: boolean; error?: string }>('/v1/admin/access/tsnet/enable', 'POST', { authKey: key });
        setLoading(keyBtn, null);
        if (!r.ok) {
          toast(r.error || '授权密钥登录失败', { error: true });
          return;
        }
        if (r.data?.pendingBuild) wantTs = { authKey: key };
        await redraw();
      });
      keyRow.appendChild(keyBtn);
      box.appendChild(keyRow);
      box.appendChild(note('需要去 Tailscale 后台 Settings → Keys 生成授权密钥（建议选 reusable）；不用打开登录页也能完成登录。'));
      return box;
    }

    if (ts.helperBuilding) {
      box.appendChild(statusBox('waiting', '首次使用正在准备内置组件（下载编译，约几分钟），完成后会自动继续。'));
      return box;
    }
    if (ts.buildError) box.appendChild(statusBox('err', `内置组件准备失败：${ts.buildError}`));

    if (ts.state === 'error') box.appendChild(statusBox('err', ts.error || '启动失败'));
    if (!ts.helperBuilt) {
      box.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-top:8px' }, '首次启用会自动准备内置组件。'));
    }

    box.appendChild(el('label', {}, '授权密钥（可选，有的话免登录）'));
    const keyInput = el('input', {
      type: 'password',
      placeholder: 'tskey-auth-…（可留空走网页登录）',
      autocomplete: 'off',
      'data-wp-key': 'tsnet-authkey-enable',
    });
    box.appendChild(keyInput);
    const row = el('div', { class: 'row', style: 'margin-top:10px' });
    const btn = button('启用内置 Tailscale', 'primary', async () => {
      setLoading(btn, '正在启用…');
      const key = keyInput.value.trim();
      const r = await api<{ ok?: boolean; pendingBuild?: boolean; error?: string }>(
        '/v1/admin/access/tsnet/enable',
        'POST',
        key ? { authKey: key } : {},
      );
      setLoading(btn, null);
      if (!r.ok) {
        toast(r.error || '启用失败', { error: true });
        return;
      }
      if (r.data?.pendingBuild) wantTs = key ? { authKey: key } : {};
      await redraw();
    });
    row.appendChild(btn);
    box.appendChild(row);
    return box;
  };

  const cloudflareCard = (st: AccessStatus): HTMLElement => {
    const cf = st.cloudflared;
    const box = card();
    const head = el('div', { class: 'row', style: 'justify-content:space-between;align-items:center;margin-bottom:8px' });
    head.appendChild(el('h3', { style: 'margin:0;font-size:14px' }, 'Cloudflare 临时地址'));
    const label =
      cf.state === 'running'
        ? '已开启'
        : cf.state === 'starting'
          ? '启动中'
          : cf.state === 'error'
            ? '出错'
            : cf.downloading
              ? '准备中'
              : '未开启';
    head.appendChild(
      pill(label, cf.state === 'running' ? 'ok' : cf.state === 'error' ? 'err' : cf.state === 'stopped' && !cf.downloading ? 'off' : 'warn'),
    );
    box.appendChild(head);
    box.appendChild(
      note('给一个公网临时地址（每次启动都会变），适合临时出门用；不需要 Cloudflare 账号。用完记得关闭。'),
    );

    if (cf.state === 'running' && cf.url) {
      box.appendChild(copyField('通道地址（Base URL）', `${cf.url}/v1`, '公网地址，务必配合专属密钥或管理口令使用。'));
      const row = el('div', { class: 'row', style: 'margin-top:10px' });
      const closeBtn = button('关闭隧道', 'ghost');
      closeBtn.addEventListener('click', async () => {
        const ok = await modal({
          title: '关闭 Cloudflare 临时地址？',
          body: '关闭后这个临时公网地址马上失效，在外面的客户端会暂时连不上；需要时再点「开启临时地址」会得到一个新地址。',
          confirmLabel: '关闭隧道',
          cancelLabel: '取消',
        });
        if (!ok) return;
        setLoading(closeBtn, '关闭中…');
        const r = await api('/v1/admin/access/cloudflared/stop', 'POST');
        setLoading(closeBtn, null);
        if (!r.ok) toast(r.error || '关闭失败', { error: true });
        await redraw();
      });
      row.appendChild(closeBtn);
      box.appendChild(row);
      return box;
    }

    if (cf.state === 'error') box.appendChild(statusBox('err', cf.error || '启动失败'));
    if (cf.downloadError) box.appendChild(statusBox('err', `cloudflared 下载失败：${cf.downloadError}`));
    if (cf.downloading) box.appendChild(statusBox('waiting', '正在下载 cloudflared，完成后会自动继续启动。'));

    const row = el('div', { class: 'row', style: 'margin-top:10px' });
    const btn = button('开启临时地址', 'primary', async () => {
      setLoading(btn, '正在启动…');
      const r = await api<{ ok?: boolean; pendingDownload?: boolean; url?: string; error?: string }>(
        '/v1/admin/access/cloudflared/start',
        'POST',
        { mode: 'quick' },
      );
      setLoading(btn, null);
      if (!r.ok) {
        toast(r.error || '启动失败', { error: true });
        return;
      }
      if (r.data?.pendingDownload) wantCf = { mode: 'quick' };
      await redraw();
    });
    row.appendChild(btn);
    box.appendChild(row);

    const adv = advanced('高级：使用 Cloudflare 命名隧道');
    adv.body.appendChild(
      note('已有 Cloudflare 后台生成的隧道 Token 时，可以直接用命名隧道启动（地址固定，不随重启变化）。'),
    );
    const tokenIn = el('input', {
      type: 'password',
      placeholder: '粘贴命名隧道 Token',
      autocomplete: 'off',
      'data-wp-key': 'cf-named-token',
    });
    adv.body.appendChild(tokenIn);
    const namedBtn = button('用命名隧道启动', 'ghost', async () => {
      const token = tokenIn.value.trim();
      if (!token) {
        toast('先粘贴命名隧道 Token', { error: true });
        return;
      }
      setLoading(namedBtn, '正在启动…');
      const r = await api<{ ok?: boolean; pendingDownload?: boolean; error?: string }>('/v1/admin/access/cloudflared/start', 'POST', {
        mode: 'named',
        token,
      });
      setLoading(namedBtn, null);
      if (!r.ok) {
        toast(r.error || '启动失败', { error: true });
        return;
      }
      if (r.data?.pendingDownload) wantCf = { mode: 'named', token };
      toast('命名隧道启动中，就绪后状态会自动更新');
      await redraw();
    });
    namedBtn.style.marginTop = '8px';
    adv.body.appendChild(namedBtn);
    box.appendChild(adv.root);
    return box;
  };

  const guideCard = (): HTMLElement => {
    const box = card('手机 / 远程客户端怎么接');
    const ol = el('ol', { style: 'padding-left:18px;font-size:12.5px;line-height:1.8;margin:0' });
    ol.appendChild(el('li', {}, '远程通道：在本页启用「内置 Tailscale」或「Cloudflare 临时地址」。'));
    ol.appendChild(
      el(
        'li',
        {},
        '客户端配置：打开对应 agent 的模型 / API 设置，填「远程接入信息（按 agent）」里对应 agent 的远程地址和专属密钥；Tailscale 通道手机装 Tailscale 或 NovaScale，Cloudflare 通道不用额外 App。',
      ),
    );
    ol.appendChild(
      el(
        'li',
        {},
        '手机不装 Tailscale：到「Agent 与工具」对应 agent 卡片「安装桥接…」→「推送远程助手」→ 完成一次 Tailscale 登录；助手就绪后在本页拿这个 agent 的手机本机地址，填进手机客户端即可。',
      ),
    );
    ol.appendChild(el('li', {}, '在客户端发一句「你好」，回「Agent 与工具」看到这个 agent 在线即为接通。'));
    box.appendChild(ol);
    return box;
  };

  function paint(force = false): void {
    if (!host.isConnected) return;
    if (access) tryAutoContinue();
    const key = JSON.stringify([
      access ? structKey(access) : null,
      accessError ? [accessError.status, accessError.error || ''] : null,
      accessLoading,
      connsError,
      agentsLoading,
      conns
        ? (conns.connections || []).map((c) => [
            c.id,
            c.name || '',
            c.token || '',
            c.mobilePort || 0,
            Boolean(c.confirmedAt || c.connected),
          ])
        : null,
      [...expandedAgents].sort(),
      [...hands.entries()].map(([id, h]) => [
        id,
        h.mcpStatus || '',
        h.tsnetMobile?.state || '',
        h.tsnetMobile?.ready || false,
        h.tsnetMobile?.localPort || 0,
        h.tsnetMobile?.authUrl || '',
      ]),
      freshToken,
    ]);
    if (!force && key === lastKey) return;

    const oldInputs = Array.from(body.querySelectorAll<HTMLInputElement>('input[type="password"][data-wp-key]'));
    const drafts = new Map(oldInputs.filter((i) => i.value).map((i) => [i.getAttribute('data-wp-key') || '', i.value]));
    const focusedKey =
      document.activeElement instanceof HTMLInputElement ? document.activeElement.getAttribute('data-wp-key') : null;

    body.replaceChildren();
    if (!access) {
      if (accessError && !accessLoading) {
        body.appendChild(errorState(accessError, () => void redraw()));
      } else {
        body.appendChild(skeleton('detail', 4));
      }
      lastKey = key;
      return;
    }
    const remote = activeRemote(access);
    const summary = statusBox(
      remote ? 'ok' : 'waiting',
      remote ? `远程通道已就绪（${remote.name}）` : '远程通道未开启',
    );
    summary.style.marginBottom = '12px';
    body.appendChild(summary);
    const tsReady = access.tailscale.state === 'ready';
    const cfRunning = access.cloudflared.state === 'running';
    if (tsReady && cfRunning) {
      body.appendChild(note('Tailscale 和 Cloudflare 两个远程通道现在同时开着：平时建议只留一个，另一个关掉更安全、也不容易搞混用哪条地址。', 'warn'));
    }
    body.appendChild(remoteAgentsCard(access));
    body.appendChild(tailscaleCard(access));
    body.appendChild(cloudflareCard(access));
    body.appendChild(adminTokenCard(access));
    body.appendChild(guideCard());

    const nextInputs = Array.from(body.querySelectorAll<HTMLInputElement>('input[type="password"][data-wp-key]'));
    nextInputs.forEach((inp) => {
      const k = inp.getAttribute('data-wp-key') || '';
      const draft = drafts.get(k);
      if (draft) inp.value = draft;
    });
    if (focusedKey) nextInputs.find((inp) => inp.getAttribute('data-wp-key') === focusedKey)?.focus();
    lastKey = key;
  }

  const root = el('div');
  root.appendChild(pageHeader('远程访问', '出门在外也能连上代理：按 agent 拿远程地址和专属密钥'));
  const body = el('div');
  body.appendChild(skeleton('detail', 4));
  root.appendChild(body);
  host.replaceChildren(root);

  let unsub: (() => void) | null = null;
  unsub = subscribe((s: ProxyState) => {
    if (!host.isConnected) {
      unsub?.();
      unsub = null;
      return;
    }
    if (s.access) {
      access = s.access as AccessStatus;
      accessError = null;
      accessLoading = false;
      paint();
    }
  });
  void redraw();
  void loadAgents();
}
