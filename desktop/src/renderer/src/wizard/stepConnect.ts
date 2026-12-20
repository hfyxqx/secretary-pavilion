import { api, el } from '../shared.js';
import {
  bigButton,
  copyLine,
  fetchStatus,
  ghostButton,
  startPoll,
  statusBox,
  stopPoll,
  stepActions,
  type WizardCtx,
} from './run.js';

const ALL_STEPS = { intro: true, model: true, consciousness: true, engineView: true, import: true, connect: true };

export function renderStepConnect(ctx: WizardCtx): void {
  const p = ctx.panel;
  p.replaceChildren();

  const drawConnect = (): void => {
    p.replaceChildren();
    const tip = el('div', { class: 'status-box waiting', style: 'margin-bottom:12px' }, '本次连接先在局域网里测试；远程连接（Tailscale / Cloudflare）在引导结束后的管理台「远程访问」里再配置。');
    p.appendChild(tip);
    p.appendChild(el('h2', { class: 'step-title' }, '连接第一台 agent 客户端'));
    p.appendChild(
      el(
        'p',
        { class: 'step-lead' },
        '打开你常用的 agent 客户端（电脑或手机），把「模型接口」改成下面的地址，再把访问口令填进去。改好后保持客户端打开。',
      ),
    );

    const setupHost = el('div');
    p.appendChild(setupHost);
    const credentialsHost = el('div');
    p.appendChild(credentialsHost);
    const statusHost = el('div');
    p.appendChild(statusHost);
    const actions = stepActions();
    p.appendChild(actions);
    actions.appendChild(el('span', { class: 'muted', style: 'font-size:12px' }, '连上后会自动进入下一步。'));

    let waitingStarted = false;
    const startWaiting = (): void => {
      if (waitingStarted) return;
      waitingStarted = true;
      statusHost.replaceChildren(statusBox('waiting', '正在等待客户端连上来…请确认客户端已经指向上面的地址并保存。'));
      startPoll(async () => {
        if (!p.isConnected) return true;
        const status = await fetchStatus();
        if (!status) return false;
        const now = Date.now();
        const onlineIds = Object.entries(status.ends || {})
          .filter(([, e]) => e.online)
          .map(([id]) => id);
        const recentClientIds = Object.entries(status.clients || {})
          .filter(([, c]) => now - (c.lastSeen || 0) < 10 * 60 * 1000)
          .map(([id]) => id);
        // 已有截取记录（例如刷新/重启后回到本步）也算候选，直接进入保存提示词界面
        const captureIds = Object.keys(status.captureEnds || {});
        const candidates = [...new Set([...onlineIds, ...recentClientIds, ...captureIds])];
        const authFailTotal = Object.values(status.authFails || {}).reduce((a, b) => a + b, 0);
        if (authFailTotal > 0 && candidates.length === 0) {
          statusHost.replaceChildren(
            statusBox('err', `有 ${authFailTotal} 次请求被口令拦截（未通过鉴权）：请在客户端里填写上面显示的专属口令，保存后再发一句话。`),
          );
        }
        if (!candidates.length) {
          if (authFailTotal === 0) statusHost.replaceChildren(statusBox('waiting', '正在等待客户端连上来…请确认客户端已经指向上面的地址并保存。'));
          return false;
        }
        const id = candidates[0];
        ctx.state.firstEnd = id;
        stopPoll();
        drawCapture(id);
        return true;
      }, 3000);
    };

    const showCredentials = (conn: { id: string; token: string }): void => {
      credentialsHost.replaceChildren();
      credentialsHost.appendChild(
        el(
          'div',
          { class: 'status-box ok', style: 'margin-bottom:10px' },
          `已为「${conn.id}」生成专属连接。下面的专属口令只给这一台 agent 用，不是管理端口令，也不能访问管理界面。`,
        ),
      );
      credentialsHost.appendChild(copyLine('模型接口地址（完整路径）', ctx.clientCfg.chatEndpoint, '如果客户端要求填「Base URL/基础地址」，用下面那条。'));
      credentialsHost.appendChild(copyLine('基础地址（Base URL）', `${ctx.clientCfg.baseUrl}/v1`, '有的客户端会自己补 /chat/completions，就填这条。两条只填一条，错了客户端会连不上。'));
      credentialsHost.appendChild(copyLine('专属口令', conn.token, '如果客户端要求 Bearer，就填在对应栏里；之后在「Agent 与工具」里也能看到这条连接。'));

      const probeRow = el('div', { class: 'row', style: 'margin-top:10px' });
      const probeBtn = ghostButton('本机自检这条地址');
      const probeOut = el('span', { class: 'muted', style: 'font-size:12px' });
      probeRow.appendChild(probeBtn);
      probeRow.appendChild(probeOut);
      credentialsHost.appendChild(probeRow);
      probeBtn.addEventListener('click', async () => {
        probeBtn.disabled = true;
        probeOut.textContent = '检测中…';
        const r = await api<{ ok: boolean; status?: number; url?: string; error?: string }>('/v1/admin/setup/probe', 'POST');
        probeBtn.disabled = false;
        if (r.ok && r.data?.ok) probeOut.textContent = `地址和口令都正常（HTTP ${r.data.status}）`;
        else probeOut.textContent = `自检失败：${r.data?.error || `HTTP ${r.data?.status}`}`;
      });
      startWaiting();
    };

    const nameField = el('div');
    nameField.appendChild(el('label', {}, '给这台 agent 起个名字（会为TA生成专属连接与专属口令）'));
    const nameInput = el('input', { type: 'text', placeholder: '例如：我的手机 / Hermes' });
    nameInput.value = 'my-agent';
    nameField.appendChild(nameInput);
    const genBtn = bigButton('生成专属连接');
    const genRow = el('div', { class: 'step-actions' });
    genRow.appendChild(genBtn);
    setupHost.appendChild(nameField);
    setupHost.appendChild(genRow);
    genBtn.addEventListener('click', async () => {
      genBtn.disabled = true;
      genBtn.textContent = '生成中…';
      const name = nameInput.value.trim() || 'my-agent';
      const slug = name
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40);
      const id = slug || `agent-${Date.now().toString(36).slice(-4)}`;
      const r = await api<{ ok?: boolean; connection?: { id: string; name?: string; token: string }; error?: string }>(
        '/v1/admin/agent-connections',
        'POST',
        { id, name },
      );
      if (!r.ok || r.data?.ok === false || !r.data?.connection?.token) {
        genBtn.disabled = false;
        genBtn.textContent = '生成专属连接';
        statusHost.replaceChildren(statusBox('err', r.data?.error || r.error || '生成专属连接失败'));
        return;
      }
      nameInput.disabled = true;
      genBtn.remove();
      showCredentials(r.data.connection);
    });
  };

  const drawCapture = (endId: string): void => {
    p.replaceChildren();
    p.appendChild(el('h2', { class: 'step-title' }, '试发一条消息，截取系统提示词'));
    p.appendChild(
      el(
        'p',
        { class: 'step-lead' },
        `已连接：${endId}。现在请在刚才的 agent 客户端里发一条测试消息（如果客户端能设置系统提示词，请填一段再发）；代理会截取TA发来的系统提示词，展示给你看。`,
      ),
    );
    const statusHost = el('div');
    statusHost.appendChild(statusBox('waiting', '等待客户端发来带系统提示词的消息…'));
    p.appendChild(statusHost);

    const capHost = el('div');
    p.appendChild(capHost);

    const noPromptRow = el('div', { class: 'row', style: 'margin-top:10px' });
    const noPromptBtn = ghostButton('客户端没有系统提示词，直接完成');
    noPromptRow.appendChild(noPromptBtn);
    p.appendChild(noPromptRow);
    let finalShown = false;

    const skipNoPrompt = async (): Promise<void> => {
      if (finalShown) return;
      finalShown = true;
      stopPoll();
      await showFinal();
    };
    noPromptBtn.addEventListener('click', () => void skipNoPrompt());

    const showFinal = async (): Promise<void> => {
      finalShown = true;
      stopPoll();
      p.replaceChildren();
      const hero = el('div', { class: 'done-hero' });
      hero.appendChild(el('div', { class: 'big' }, '✓'));
      hero.appendChild(el('h2', { class: 'step-title', style: 'margin:0' }, '引导结束'));
      hero.appendChild(el('p', { class: 'step-lead', style: 'margin-top:10px' }, '引导结束，可以在 agent 客户端尝试对话了。之后所有配置与维护都在管理台里。'));
      p.appendChild(hero);
      const actions = stepActions();
      const complete = async (next?: { page?: string; testbench?: boolean }): Promise<void> => {
        await api('/v1/admin/setup', 'POST', { steps: ALL_STEPS, completed: true });
        document.body.classList.remove('wizard-mode');
        ctx.onDone(next);
      };
      const tryBtn = bigButton('试一句');
      const secondBtn = ghostButton('接第二台设备');
      const enter = bigButton('进入管理台');
      actions.appendChild(tryBtn);
      actions.appendChild(secondBtn);
      actions.appendChild(enter);
      p.appendChild(actions);
      const runComplete = async (btn: HTMLButtonElement, next?: { page?: string; testbench?: boolean }): Promise<void> => {
        btn.disabled = true;
        const old = btn.textContent;
        btn.textContent = '正在进入…';
        try {
          await complete(next);
        } catch {
          btn.disabled = false;
          btn.textContent = old || '进入管理台';
        }
      };
      tryBtn.addEventListener('click', () => void runComplete(tryBtn, { testbench: true }));
      secondBtn.addEventListener('click', () => void runComplete(secondBtn, { page: 'devices' }));
      enter.addEventListener('click', () => void runComplete(enter));
    };

    const showCaptured = (content: string, software: string): void => {
      capHost.replaceChildren();
      capHost.appendChild(el('div', { class: 'row', style: 'margin-bottom:6px' }));
      capHost.appendChild(el('h3', { style: 'margin:0 0 6px' }, '截取到的系统提示词'));
      capHost.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-bottom:6px' }, software ? `来自 ${software}` : '来自客户端'));
      const pre = el('div', { class: 'pre', style: 'max-height:240px;white-space:pre-wrap' });
      pre.textContent = content;
      capHost.appendChild(pre);

      const row = stepActions();
      const save = bigButton('保存系统提示词');
      const skip = ghostButton('客户端没带系统提示词，跳过保存');
      row.appendChild(save);
      row.appendChild(skip);
      capHost.appendChild(row);
      capHost.appendChild(el('div', { class: 'muted', style: 'font-size:11.5px;margin-top:8px' }, '保存后会按软件分节记入核心文档 tools.md，供模型区分不同 agent 软件。'));
      const out = el('div');
      capHost.appendChild(out);

      save.addEventListener('click', async () => {
        save.disabled = true;
        save.textContent = '保存中…';
        const r = await api<{ ok: boolean; title?: string; error?: string }>('/v1/admin/onboarding/prompts/save', 'POST', {
          end: endId,
          content,
          software,
        });
        if (!r.ok || r.data?.ok === false) {
          save.disabled = false;
          save.textContent = '保存系统提示词';
          out.replaceChildren(statusBox('err', r.data?.error || r.error || '保存失败'));
          return;
        }
        out.replaceChildren(statusBox('ok', `已保存到 tools.md 的「${r.data?.title || software || endId}」分节。`));
        await showFinal();
      });
      skip.addEventListener('click', () => void showFinal());
    };

    let shown = false;
    startPoll(async () => {
      if (!p.isConnected) return true;
      const status = await fetchStatus();
      if (!status) return false;
      const captureEnd = status.captureEnds?.[endId] ? endId : Object.keys(status.captureEnds || {})[0];
      if (!captureEnd) return false;
      const info = await api<{ captures?: Record<string, { content: string; software?: string }> }>('/v1/admin/prompts');
      const cap = info.data?.captures?.[captureEnd];
      if (!cap?.content) return false;
      if (!shown && ctx.state.firstEnd !== captureEnd) {
        ctx.state.firstEnd = captureEnd;
      }
      shown = true;
      showCaptured(cap.content, cap.software || '');
      return true;
    }, 2500);
  };

  drawConnect();
}
