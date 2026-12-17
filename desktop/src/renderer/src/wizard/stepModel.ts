import { api, el, esc } from '../shared.js';
import { bigButton, ghostButton, markStep, statusBox, stepActions, type WizardCtx } from './run.js';

interface UpstreamRow {
  id?: string;
  name?: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  keySet?: boolean;
  apiKeyEnv?: string;
  forceModel?: boolean;
  extraHeaders?: Record<string, string>;
}

interface UpstreamsAnswer {
  ok?: boolean;
  defaultId?: string;
  upstreams?: Array<{ id: string; name?: string; baseUrl: string; model: string; apiKey?: string; keySet?: boolean; apiKeyEnv?: string; forceModel?: boolean; extraHeaders?: Record<string, string> }>;
  error?: string;
}

const PRESETS = [
  { label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { label: 'OpenCode Go', baseUrl: 'https://opencode.ai/inference/go/v1', model: '' },
  { label: '本机 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5' },
];

function buildApiCard(ctx: WizardCtx, row: UpstreamRow, opts: { isDefault: boolean; onRemove?: () => void }) {
  const card = el('div', { class: `api-card${opts.isDefault ? ' default' : ''}` });
  const head = el('div', { class: 'api-card-head' });
  head.appendChild(el('span', { class: 'api-card-title' }, opts.isDefault ? '默认主 API' : '备用 API'));
  if (opts.isDefault) head.appendChild(el('span', { class: 'tag ok' }, '必填 · 后续流程都用它'));
  if (!opts.isDefault && row.keySet) head.appendChild(el('span', { class: 'tag' }, '已存密钥'));
  if (opts.onRemove) {
    const rm = ghostButton('移除');
    rm.style.marginLeft = 'auto';
    rm.style.padding = '3px 10px';
    rm.style.fontSize = '11px';
    rm.addEventListener('click', opts.onRemove);
    head.appendChild(rm);
  }
  card.appendChild(head);

  if (opts.isDefault) {
    const presetRow = el('div', { class: 'chip-row' });
    for (const preset of PRESETS) {
      const chip = el('button', { class: 'chip', type: 'button', title: preset.baseUrl }, esc(preset.label));
      chip.addEventListener('click', () => {
        row.baseUrl = preset.baseUrl;
        row.model = preset.model;
        baseIn.value = preset.baseUrl;
        modelIn.value = preset.model;
        baseIn.dispatchEvent(new Event('input'));
        modelIn.dispatchEvent(new Event('input'));
      });
      presetRow.appendChild(chip);
    }
    card.appendChild(presetRow);
  }

  const baseIn = el('input', { placeholder: '例如 https://api.deepseek.com/v1', spellcheck: 'false' });
  baseIn.value = row.baseUrl || '';
  baseIn.addEventListener('input', () => {
    row.baseUrl = baseIn.value;
  });
  card.appendChild(el('label', {}, '模型服务地址'));
  card.appendChild(baseIn);

  const modelIn = el('input', { placeholder: '例如 deepseek-chat', spellcheck: 'false' });
  modelIn.value = row.model || '';
  modelIn.addEventListener('input', () => {
    row.model = modelIn.value;
  });
  card.appendChild(el('label', {}, '模型名称'));
  card.appendChild(modelIn);

  const keyIn = el('input', { type: 'password', placeholder: row.keySet ? '已保存（留空沿用）' : '粘贴你的密钥（本机服务可留空）', autocomplete: 'off' });
  keyIn.value = row.apiKey || '';
  keyIn.addEventListener('input', () => {
    row.apiKey = keyIn.value;
  });
  card.appendChild(el('label', {}, '密钥（API Key）'));
  card.appendChild(keyIn);

  const out = el('div');
  const testBtn = ghostButton('测试这个 API');
  testBtn.style.marginTop = '10px';
  testBtn.addEventListener('click', async () => {
    out.replaceChildren();
    const baseUrl = row.baseUrl.trim();
    const model = row.model.trim();
    if (!baseUrl || !model) {
      out.appendChild(statusBox('err', '先填写服务地址和模型名称'));
      return;
    }
    testBtn.disabled = true;
    testBtn.textContent = '测试中…';
    const payload: Record<string, unknown> = { baseUrl, model };
    if (row.apiKey.trim()) payload.apiKey = row.apiKey.trim();
    else if (row.id) payload.id = row.id;
    const r = await api<{ ok?: boolean; latencyMs?: number; sample?: string; error?: string }>('/v1/admin/llm/test', 'POST', payload, {
      timeoutMs: 25000,
    });
    testBtn.disabled = false;
    testBtn.textContent = '测试这个 API';
    if (r.ok && r.data?.ok) out.appendChild(statusBox('ok', `连接成功（${r.data.latencyMs ?? '?'} 毫秒）`));
    else out.appendChild(statusBox('err', `没连上：${r.data?.error || r.error || '未知原因'}`));
  });
  card.appendChild(testBtn);
  card.appendChild(out);
  return { card, baseIn, modelIn, keyIn };
}

export function renderStepModel(ctx: WizardCtx): void {
  const p = ctx.panel;
  p.replaceChildren();
  p.appendChild(el('h2', { class: 'step-title' }, '让代理连上「大脑」'));
  p.appendChild(
    el(
      'p',
      { class: 'step-lead' },
      '代理需要一个大模型来思考。填一个真实可用的模型服务作为默认主 API；之后所有流程都会用它。密钥只保存在你本机。想多用几家，可以点下面的「一次性多存几个」。',
    ),
  );

  let entries: UpstreamRow[] = [{ baseUrl: '', model: '', apiKey: '' }];
  let loaded = false;
  const cardsHost = el('div');
  p.appendChild(cardsHost);

  const extraArea = el('div', { class: 'api-extra-area', style: 'display:none' });
  p.appendChild(extraArea);
  let extrasOpen = false;
  let extraCount = 0;

  const moreBtn = ghostButton('一次性多存几个');
  const moreRow = el('div', { class: 'row', style: 'margin-top:6px' });
  moreRow.appendChild(moreBtn);
  p.appendChild(moreRow);

  let box: HTMLElement | null = null;
  const actions = stepActions();
  const saveBtn = bigButton('保存并测试默认 API');
  saveBtn.disabled = true;
  actions.appendChild(saveBtn);
  p.appendChild(actions);

  const nextRow = el('div', { class: 'step-actions', style: 'display:none' });
  const nextBtn = bigButton('下一步');
  nextRow.appendChild(nextBtn);
  p.appendChild(nextRow);
  const snapshot = (): string =>
    JSON.stringify(entries.map((r) => ({ name: r.name || '', baseUrl: r.baseUrl.trim(), model: r.model.trim(), apiKey: r.apiKey.trim() })));
  let baseline = '';
  nextBtn.addEventListener('click', () => {
    if (snapshot() !== baseline) {
      showBox('err', '还有未保存的改动，请先点「保存并测试默认 API」。');
      return;
    }
    ctx.goNext();
  });

  const showBox = (kind: 'ok' | 'err' | 'waiting', text: string) => {
    if (box) box.replaceWith((box = statusBox(kind, text)));
    else {
      box = statusBox(kind, text);
      p.insertBefore(box, actions);
    }
  };

  let defaultCardRefs: ReturnType<typeof buildApiCard> | null = null;

  const drawExtras = (): void => {
    extraArea.replaceChildren();
    for (let i = 1; i < entries.length; i += 1) {
      const idx = i;
      const row = entries[idx];
      const built = buildApiCard(ctx, row, {
        isDefault: false,
        onRemove: () => {
          entries.splice(idx, 1);
          drawExtras();
        },
      });
      extraArea.appendChild(built.card);
    }
    const plus = el('button', { class: 'api-plus', type: 'button', title: '再加一个 API' }, '＋');
    plus.addEventListener('click', () => {
      entries.push({ baseUrl: '', model: '', apiKey: '' });
      extraCount += 1;
      drawExtras();
    });
    extraArea.appendChild(plus);
    extraArea.appendChild(el('div', { class: 'muted', style: 'font-size:11.5px;margin-top:4px' }, '点「＋」可继续添加，想存几个存几个；留空的卡片保存时会忽略。'));
  };

  const drawDefault = (): void => {
    cardsHost.replaceChildren();
    defaultCardRefs = buildApiCard(ctx, entries[0], { isDefault: true });
    cardsHost.appendChild(defaultCardRefs.card);
  };

  moreBtn.addEventListener('click', () => {
    extrasOpen = !extrasOpen;
    extraArea.style.display = extrasOpen ? '' : 'none';
    moreBtn.textContent = extrasOpen ? '收起多存' : '一次性多存几个';
    if (extrasOpen && entries.length === 1) {
      entries.push({ baseUrl: '', model: '', apiKey: '' });
      extraCount += 1;
    }
    if (extrasOpen) drawExtras();
  });

  const isBlank = (row: UpstreamRow) => !row.id && !row.baseUrl.trim() && !row.model.trim() && !row.apiKey.trim() && !row.name;

  saveBtn.addEventListener('click', async () => {
    const def = entries[0];
    if (!def.baseUrl.trim() || !def.model.trim()) {
      showBox('err', '请先填写默认主 API 的服务地址和模型名称');
      return;
    }
    const extras = entries.slice(1).filter((r) => !isBlank(r));
    for (let i = 0; i < extras.length; i += 1) {
      if (!extras[i].baseUrl.trim() || !extras[i].model.trim()) {
        showBox('err', `第 ${i + 1} 个备用 API 需要同时填写服务地址和模型名称（不需要可以移除或留空）`);
        return;
      }
    }
    const payload = [def, ...extras].map((r, i) => {
      const out: Record<string, unknown> = {
        baseUrl: r.baseUrl.trim(),
        model: r.model.trim(),
        name: r.name || (i === 0 ? '默认主 API' : `备用 API ${i}`),
      };
      if (r.id) out.id = r.id;
      if (r.apiKey.trim()) out.apiKey = r.apiKey.trim();
      if (r.apiKeyEnv !== undefined) out.apiKeyEnv = r.apiKeyEnv;
      if (r.forceModel !== undefined) out.forceModel = r.forceModel;
      if (r.extraHeaders) out.extraHeaders = r.extraHeaders;
      return out;
    });
    saveBtn.disabled = true;
    saveBtn.textContent = '保存中…';
    showBox('waiting', '正在保存并测试默认主 API…');
    const saved = await api<UpstreamsAnswer>('/v1/admin/upstreams', 'PUT', { upstreams: payload, defaultId: payload[0]?.id });
    if (!saved.ok || saved.data?.ok === false) {
      saveBtn.disabled = false;
      saveBtn.textContent = '保存并测试默认 API';
      showBox('err', saved.data?.error || saved.error || '保存失败');
      return;
    }
    const list = saved.data?.upstreams || [];
    entries = list.map((u) => ({
      id: u.id,
      name: u.name,
      baseUrl: u.baseUrl,
      model: u.model,
      apiKey: '',
      keySet: u.keySet,
      apiKeyEnv: u.apiKeyEnv,
      forceModel: u.forceModel,
      extraHeaders: u.extraHeaders,
    }));
    drawDefault();
    if (extrasOpen) drawExtras();

    const defaultId = saved.data?.defaultId || list[0]?.id;
    const test = await api<{ ok?: boolean; latencyMs?: number; sample?: string; error?: string }>('/v1/admin/llm/test', 'POST', defaultId ? { id: defaultId } : {
      baseUrl: def.baseUrl.trim(),
      model: def.model.trim(),
      ...(def.apiKey.trim() ? { apiKey: def.apiKey.trim() } : {}),
    }, { timeoutMs: 25000 });
    saveBtn.disabled = false;
    saveBtn.textContent = '保存并测试默认 API';
    if (test.ok && test.data?.ok) {
      showBox('ok', `默认主 API 连接成功（${test.data.latencyMs ?? '?'} 毫秒）${list.length > 1 ? `，已存 ${list.length} 个 API` : ''}。代理已经能思考了。`);
      baseline = snapshot();
      await markStep({ model: true });
      nextRow.style.display = '';
    } else {
      showBox('err', `已保存，但默认主 API 没连上：${test.data?.error || test.error || '未知原因'}。请检查地址、密钥与模型名称后重试。`);
    }
  });

  void (async () => {
    const r = await api<UpstreamsAnswer>('/v1/admin/upstreams');
    if (r.ok && r.data?.upstreams?.length) {
      entries = r.data.upstreams.map((u) => ({
        id: u.id,
        name: u.name,
        baseUrl: u.baseUrl,
        model: u.model,
        apiKey: '',
        keySet: u.keySet ?? Boolean(u.apiKey),
        apiKeyEnv: u.apiKeyEnv,
        forceModel: u.forceModel,
        extraHeaders: u.extraHeaders,
      }));
      // 额外条目默认收起，只保留默认项在表单里；要改别的点「一次性多存几个」展开
      if (entries.length > 1) {
        extrasOpen = true;
        extraArea.style.display = '';
        moreBtn.textContent = '收起多存';
      }
    }
    loaded = true;
    drawDefault();
    if (extrasOpen) drawExtras();
    saveBtn.disabled = false;
    baseline = snapshot();
    if (entries.length > 1) saveBtn.textContent = '保存并测试默认 API';
    if (entries.length && entries[0].baseUrl.trim() && entries[0].model.trim()) {
      nextRow.style.display = '';
    }
    void loaded;
  })();
}
