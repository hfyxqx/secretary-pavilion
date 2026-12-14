import { el, fmtTime } from '../shared.js';
import { emptyState, note, pageHeader, pill, skeleton, statusBox, table, td } from '../ui.js';
import { subscribe, type ProxyState } from '../state.js';

/**
 * 设备与工具（临时只读版，M3 会重做成真正的「设备与工具」页）。
 *
 * 这里只回答一件事：现在有哪些设备连着、哪一台掉了。
 * 只读 `state.ts` 的快照并订阅顶栏轮询：自己不发请求、不自己轮询、没有任何写操作。
 */

interface EndInfo {
  name?: string;
  lastSeen?: number;
  online?: boolean;
}

function endsOf(s: ProxyState): Array<[string, EndInfo]> {
  const raw = (s.health?.ends || {}) as Record<string, EndInfo | null | undefined>;
  return Object.entries(raw)
    .filter(([, info]) => Boolean(info))
    .map(([id, info]) => [id, info as EndInfo] as [string, EndInfo])
    // 在线排前面，其次按名字：一眼能看出是哪一台掉了
    .sort((a, b) => {
      const onlineA = a[1].online === true ? 0 : 1;
      const onlineB = b[1].online === true ? 0 : 1;
      if (onlineA !== onlineB) return onlineA - onlineB;
      return String(a[1].name || a[0]).localeCompare(String(b[1].name || b[0]), 'zh-CN');
    });
}

/** 本页画出来的全部内容（含状态文字），用来判断「画出来变没变」。 */
function stateKey(s: ProxyState): string {
  return JSON.stringify([
    s.health === null,
    endsOf(s).map(([id, info]) => [id, String(info.name ?? ''), info.online === true, fmtTime(info.lastSeen)]),
  ]);
}

function build(s: ProxyState): HTMLElement {
  const wrap = el('div');

  if (s.health === null) {
    // 还没有任何一次刷新完成：等，不算失败
    wrap.appendChild(statusBox('waiting', '正在读取设备状态…'));
    wrap.appendChild(skeleton('list', 3));
    return wrap;
  }

  const ends = endsOf(s);
  if (!ends.length) {
    wrap.appendChild(emptyState('还没有任何设备连上来。'));
    wrap.appendChild(
      note('在设备上装一个能连代理的聊天客户端，把「远程访问」里的地址和口令填进去，随便说一句话，它就会出现在这里。'),
    );
    return wrap;
  }

  const online = ends.filter(([, info]) => info.online === true).length;
  wrap.appendChild(note(`一共 ${ends.length} 台，现在在线 ${online} 台。`));

  const rows = ends.map(([id, info]) => {
    const name = el('div');
    const title = el('div', { style: 'font-weight:600' });
    title.textContent = String(info.name || id);
    name.appendChild(title);
    if (info.name && info.name !== id) {
      const sub = el('div', { class: 'muted mono', style: 'font-size:var(--fs-12);margin-top:2px' });
      sub.textContent = id;
      name.appendChild(sub);
    }
    const state = info.online === true ? pill('在线', 'ok') : pill('离线', 'off');
    return [td(name), td(state), td(fmtTime(info.lastSeen))];
  });
  wrap.appendChild(table(['设备', '状态', '最近一次联系'], rows));
  return wrap;
}

export async function renderDevices(host: HTMLElement, opts?: { file?: string; sessionId?: string }): Promise<void> {
  void opts;

  const root = el('div');
  root.appendChild(pageHeader('设备与工具', '有哪些设备在线、每台伸过来哪些工具、怎么再接一台'));
  root.appendChild(note('这一页目前只列出设备在不在线；每台设备伸过来哪些工具、怎么再接一台，要等下一阶段。'));
  const body = el('div');
  root.appendChild(body);
  host.replaceChildren(root);

  let off: (() => void) | null = null;
  let lastKey = '';
  // 顶栏每 15 秒刷新一次：这里跟着重画本页，内容没变就一棵节点都不拆
  off = subscribe((s) => {
    if (!root.isConnected) {
      // 本页已经被别的页换掉：退订，别去覆盖别人的画面
      off?.();
      off = null;
      return;
    }
    const key = stateKey(s);
    if (key === lastKey) return;
    lastKey = key;
    body.replaceChildren(build(s));
  });
}
