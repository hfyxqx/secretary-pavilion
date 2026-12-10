import { api, el, esc } from '../shared.js';
import { bigButton, markStep, statusBox, stepActions, type WizardCtx } from './run.js';

export function renderStepModel(ctx: WizardCtx): void {
  const p = ctx.panel;
  p.replaceChildren();
  p.appendChild(el('h2', { class: 'step-title' }, '让代理连上「大脑」'));
  p.appendChild(
    el(
      'p',
      { class: 'step-lead' },
      '代理需要一个大模型来思考。填入你平时用的模型服务信息，点一下测试，确认能通即可。密钥只保存在你本机。',
    ),
  );

  p.appendChild(el('label', {}, '模型服务地址'));
  const baseInput = el('input', { placeholder: '例如 https://api.deepseek.com/v1' });
  baseInput.value = '';
  p.appendChild(baseInput);

  p.appendChild(el('label', {}, '密钥（API Key）'));
  const keyInput = el('input', { type: 'password', placeholder: '粘贴你的密钥' });
  p.appendChild(keyInput);

  p.appendChild(el('label', {}, '模型名称'));
  const modelInput = el('input', { placeholder: '例如 deepseek-chat' });
  p.appendChild(modelInput);

  let box: HTMLElement | null = null;
  const showBox = (kind: 'ok' | 'err' | 'waiting', text: string) => {
    if (box) box.replaceWith((box = statusBox(kind, text)));
    else {
      box = statusBox(kind, text);
      p.insertBefore(box, actions);
    }
  };

  const testBtn = bigButton('保存并测试');
  testBtn.disabled = true;
  const actions = stepActions(testBtn);
  p.appendChild(actions);

  Promise.all([api('/v1/admin/config')]).then(([cfg]) => {
    const up = cfg.data?.config?.upstream;
    if (up) {
      if (!baseInput.value && up.baseUrl) baseInput.value = up.baseUrl;
      if (!modelInput.value && up.model) modelInput.value = up.model;
    }
    testBtn.disabled = false;
  });

  testBtn.addEventListener('click', async () => {
    const baseUrl = baseInput.value.trim();
    const apiKey = keyInput.value.trim();
    const model = modelInput.value.trim();
    if (!baseUrl || !model) {
      showBox('err', '请先填写服务地址和模型名称');
      return;
    }
    testBtn.disabled = true;
    testBtn.textContent = '测试中…';
    showBox('waiting', '正在连接模型服务…');
    const save = await api('/v1/admin/config', 'PUT', {
      upstream: { baseUrl, model, ...(apiKey ? { apiKey } : {}) },
    });
    if (!save.ok) {
      showBox('err', save.error || '保存失败');
      testBtn.disabled = false;
      testBtn.textContent = '保存并测试';
      return;
    }
    const r = await api<{ ok: boolean; latencyMs?: number; error?: string; sample?: string }>('/v1/admin/llm/test', 'POST', {
      baseUrl,
      model,
      ...(apiKey ? { apiKey } : {}),
    });
    testBtn.disabled = false;
    testBtn.textContent = '重新测试';
    if (r.ok && r.data?.ok) {
      showBox('ok', `连接成功（${r.data.latencyMs ?? '?'} 毫秒），代理已经能思考了。`);
      await markStep({ model: true });
      const next = bigButton('下一步');
      actions.appendChild(next);
      next.addEventListener('click', () => ctx.goNext());
    } else {
      showBox('err', `没连上：${r.data?.error || r.error || '未知原因'}。请检查地址、密钥与模型名称后重试。`);
    }
  });
}
