import { api, el } from '../shared.js';
import {
  bigButton,
  copyLine,
  fetchStatus,
  ghostButton,
  markStep,
  startPoll,
  statusBox,
  stepActions,
  type WizardCtx,
} from './run.js';

export function renderStepConnect(ctx: WizardCtx, mode: 'first' | 'second'): void {
  const p = ctx.panel;
  p.replaceChildren();
  const isFirst = mode === 'first';
  p.appendChild(el('h2', { class: 'step-title' }, isFirst ? '连上第一台设备' : '接入第二台设备（可选）'));
  p.appendChild(
    el(
      'p',
      { class: 'step-lead' },
      isFirst
        ? '打开你常用的 agent 客户端（电脑或手机），把「模型接口」改成下面的地址，再把访问口令填进去。改好后保持客户端打开。'
        : '在第二台设备上做同样的事：同一个接口地址、同一个访问口令。弄好后保持连接。不想接第二台也可以直接跳过。',
    ),
  );

  p.appendChild(copyLine('模型接口地址（完整路径）', ctx.clientCfg.chatEndpoint, '如果客户端要求填「Base URL/基础地址」，用下面那条。'));
  p.appendChild(copyLine('基础地址（Base URL）', `${ctx.clientCfg.baseUrl}/v1`, '有的客户端会自己补 /chat/completions，就填这条。两条只填一条，错了客户端会连不上。'));
  p.appendChild(
    copyLine(
      '访问口令',
      ctx.clientCfg.token || '（未设置，可留空）',
      ctx.clientCfg.token ? '如果客户端要求 Bearer，就填在对应栏里。' : undefined,
    ),
  );

  const probeRow = el('div', { class: 'row', style: 'margin-top:10px' });
  const probeBtn = ghostButton('本机自检这条地址');
  const probeOut = el('span', { class: 'muted', style: 'font-size:12px' });
  probeRow.appendChild(probeBtn);
  probeRow.appendChild(probeOut);
  p.appendChild(probeRow);
  probeBtn.addEventListener('click', async () => {
    probeBtn.setAttribute('disabled', 'disabled');
    probeOut.textContent = '检测中…';
    const r = await api<{ ok: boolean; status?: number; url?: string; error?: string }>('/v1/admin/setup/probe', 'POST');
    probeBtn.removeAttribute('disabled');
    if (r.ok && r.data?.ok) probeOut.textContent = `地址和口令都正常（HTTP ${r.data.status}）`;
    else probeOut.textContent = `自检失败：${r.data?.error || `HTTP ${r.data?.status}`}`;
  });
  p.appendChild(
    el(
      'div',
      { class: 'muted', style: 'font-size:12px;margin-top:10px' },
      '提示：客户端设置里如果有「记忆」或「自定义系统提示词」开关，先保持默认即可，下一步我们会处理。',
    ),
  );

  const statusHost = el('div');
  p.appendChild(statusHost);
  const waitBtn = bigButton(isFirst ? '我改好了，开始检测' : '开始检测第二台设备');
  const skipBtn = ghostButton('跳过这一步');
  const actions = stepActions(waitBtn);
  if (!isFirst) actions.appendChild(skipBtn);
  p.appendChild(actions);

  if (!isFirst) {
    skipBtn.addEventListener('click', async () => {
      stopAll();
      await markStep({ end2: true });
      ctx.goNext();
    });
  }

  let stopped = false;
  const stopAll = () => {
    stopped = true;
  };

  const beginWatch = async () => {
    if (stopped) return;
    waitBtn.disabled = true;
    waitBtn.textContent = '自动检测中…';
    statusHost.replaceChildren(statusBox('waiting', '正在等待客户端连上来…请确认客户端已经指向上面的地址并保存。'));
    startPoll(async () => {
      if (stopped) return true;
      const status = await fetchStatus();
      if (!status) return false;
      const now = Date.now();
      const onlineIds = Object.entries(status.ends || {})
        .filter(([, e]) => e.online)
        .map(([id]) => id);
      const recentClientIds = Object.entries(status.clients || {})
        .filter(([, c]) => now - (c.lastSeen || 0) < 10 * 60 * 1000)
        .map(([id]) => id);
      const candidates = [...onlineIds, ...recentClientIds.filter((id) => !onlineIds.includes(id))];
      const authFailTotal = Object.values(status.authFails || {}).reduce((a, b) => a + b, 0);
      if (authFailTotal > 0 && candidates.length === 0) {
        statusHost.replaceChildren(
          statusBox('err', `有 ${authFailTotal} 次请求被口令拦截（未通过鉴权）：请在客户端里填写上面显示的访问口令，保存后再发一句话。`),
        );
      }
      if (isFirst) {
        if (candidates.length >= 1) {
          const id = candidates[0];
          ctx.state.firstEnd = id;
          await markStep({ end1: true });
          const via = onlineIds.includes(id) ? '' : '（已收到它发来的对话请求）';
          statusHost.replaceChildren(statusBox('ok', `已连接：${id}${via}。接下来我们保存它带来的「自我介绍」（系统提示词）。`));
          const next = bigButton('下一步');
          actions.replaceChildren(next);
          next.addEventListener('click', () => ctx.goNext());
          return true;
        }
      } else {
        const second = candidates.find((id) => id !== ctx.state.firstEnd);
        if (second) {
          ctx.state.secondEnd = second;
          statusHost.replaceChildren(statusBox('ok', `第二台已连接：${second}。可以单独标注它的系统提示词，或直接跳过。`));
          const row = el('div', { class: 'row', style: 'margin-top:10px' });
          const label = bigButton('去标注它的提示词');
          const skip = ghostButton('这台的提示词不用，跳过');
          row.appendChild(label);
          row.appendChild(skip);
          actions.replaceChildren();
          statusHost.appendChild(row);
          label.addEventListener('click', async () => {
            ctx.state.firstEnd = second;
            await markStep({ capture: false, review: false });
            ctx.goTo('capture');
          });
          skip.addEventListener('click', async () => {
            await markStep({ end2: true });
            ctx.goNext();
          });
          return true;
        }
      }
      return false;
    });
  };

  waitBtn.addEventListener('click', () => void beginWatch());
  void beginWatch();
}
