import { api, el, fmtTime } from '../shared.js';
import { setDirtyProbe } from '../dirty.js';
import {
  advanced,
  button,
  card,
  kvList,
  modal,
  note,
  setLoading,
  statusBox,
  toast,
} from '../ui.js';

interface IndexLike {
  sources?: number;
  chunks?: number;
  lastRun?: any;
  lastBuiltAt?: number;
  backend?: string;
}

function fmtWhen(v: unknown): string {
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const t = o.at ?? o.finishedAt ?? o.startedAt ?? o.ts ?? o.time;
    if (typeof t === 'number' && t > 0) return fmtTime(t);
    if (typeof t === 'string' && t) return t;
    return '已运行';
  }
  if (typeof v === 'number' && v > 0) return fmtTime(v);
  if (typeof v === 'string' && v) return v;
  return '尚未运行';
}

export function renderIndexPanel(cons: any, schedule: any, onSaved: () => void): HTMLElement {
  const root = card('检索索引');
  const emb = cons.embedding || {};
  const vec = cons.vector || {};
  const index: IndexLike = schedule?.index || {};
  const info = schedule?.info || {};
  root.appendChild(
    kvList([
      ['来源 / 分块', `${index.sources ?? 0} 个来源 · ${index.chunks ?? 0} 个分块`],
      ['最近构建', fmtWhen(index.lastRun?.at || index.lastBuiltAt || index.lastRun)],
      ['向量后端', String(index.backend || vec.backend || 'auto')],
      [
        '嵌入',
        `${String(emb.provider || 'embedded') === 'embedded' ? '内置小模型' : String(emb.provider || 'embedded')}${emb.model ? ` · ${emb.model}` : ''}${emb.dims ? ` · ${emb.dims} 维` : ''}`,
      ],
    ]),
  );
  root.appendChild(note('全量重建会重新计算全部向量，耗时较长；日常内容变化用增量重建即可。'));

  const out = el('div', { style: 'margin-top:10px' });
  const row = el('div', { class: 'row', style: 'margin-top:10px' });

  const run = async (btn: HTMLButtonElement, full: boolean): Promise<void> => {
    if (full) {
      const ok = await modal({
        title: '全量重建检索索引？',
        body: '会清空并按当前嵌入配置重新计算所有分块向量，耗时可能较长。期间大模型对话不受影响。',
        confirmLabel: '全量重建',
        danger: true,
      });
      if (!ok) return;
    }
    setLoading(btn, full ? '全量重建中…' : '重建中…');
    out.replaceChildren(statusBox('waiting', '正在重建索引，请稍候…'));
    const r = await api('/v1/admin/consciousness/rebuild-index', 'POST', { full });
    setLoading(btn, null);
    if (!r.ok) {
      out.replaceChildren(statusBox('err', r.error || '重建失败'));
      return;
    }
    const res = r.data?.result || {};
    const bit = res.skipped ? `（跳过：${res.skipped}）` : '';
    out.replaceChildren(statusBox('ok', `索引重建完成${bit}`));
    toast(full ? '全量索引重建完成' : '增量索引重建完成');
    onSaved();
  };

  const incBtn = button('增量重建', 'ghost');
  const fullBtn = button('全量重建', 'ghost');
  incBtn.addEventListener('click', () => void run(incBtn, false));
  fullBtn.addEventListener('click', () => void run(fullBtn, true));
  row.appendChild(incBtn);
  row.appendChild(fullBtn);
  root.appendChild(row);
  root.appendChild(out);
  return root;
}

interface EmbeddingModelInfo {
  key: string;
  id: string;
  label: string;
  hint?: string;
  dims: number;
  approxMB?: number;
  installed?: boolean;
}

interface EmbeddingRuntimePayload {
  ok?: boolean;
  runtimeInstalled?: boolean;
  models?: EmbeddingModelInfo[];
  install?: { running?: boolean; model?: string; modelId?: string; ok?: boolean; error?: string; tail?: string[] } | null;
  active?: { provider?: string; model?: string; dims?: number; ready?: boolean };
}

export function renderEmbeddingPanel(cons: any, onSaved: () => void): HTMLElement {
  const root = card('嵌入与向量配置');
  const emb = cons.embedding || {};
  const vec = cons.vector || {};
  const adv = advanced('编辑嵌入与向量配置');
  root.appendChild(adv.root);
  let runtime: EmbeddingRuntimePayload = { models: [], runtimeInstalled: false };

  const providerSel = el('select');
  for (const [value, label] of [
    ['embedded', '内置小模型（本地，默认；不用 Ollama）'],
    ['openai', 'OpenAI 兼容（远程或本地服务）'],
    ['none', '关闭向量嵌入'],
  ]) {
    const opt = el('option', { value }, label);
    if (value === (emb.provider || 'embedded')) opt.setAttribute('selected', 'selected');
    providerSel.appendChild(opt);
  }

  const modelSel = el('select');
  const modelHint = el('div', { class: 'muted', style: 'font-size:12px;margin-top:4px;line-height:1.6' });
  const installOut = el('div', { style: 'margin-top:6px' });
  const installBtn = button('下载安装所选模型', 'ghost');

  const baseIn = el('input', { placeholder: 'https://api.openai.com/v1' });
  baseIn.value = emb.baseUrl || '';
  const modelIn = el('input', { placeholder: 'text-embedding-3-small' });
  modelIn.value = String(emb.provider || 'embedded') === 'openai' ? emb.model || '' : '';
  const dimsIn = el('input', { type: 'number', min: '1', step: '1' });
  dimsIn.value = String(emb.dims || 512);
  const keySet = Boolean(emb.apiKey);
  const keyIn = el('input', { type: 'password', placeholder: keySet ? '已保存（留空沿用）' : '可留空' });
  keyIn.setAttribute('autocomplete', 'off');

  const backendSel = el('select');
  for (const value of ['auto', 'blob', 'vec0']) {
    const opt = el('option', { value }, value);
    if (value === (vec.backend || 'auto')) opt.setAttribute('selected', 'selected');
    backendSel.appendChild(opt);
  }
  const autofetchWrap = el('label', { class: 'row', style: 'align-items:center;gap:8px;margin-top:8px' });
  const autofetch = el('input', { type: 'checkbox' });
  autofetch.checked = vec.autofetch !== false;
  autofetchWrap.appendChild(autofetch);
  autofetchWrap.appendChild(el('span', {}, '缺失时自动下载 vec0 扩展（Windows）'));

  const fieldRows = new Map<string, [HTMLElement, HTMLElement]>();
  const addField = (key: string, label: string, node: HTMLElement): void => {
    const lab = el('label', {}, label);
    fieldRows.set(key, [lab, node]);
    adv.body.appendChild(lab);
    adv.body.appendChild(node);
  };
  addField('provider', '嵌入提供方', providerSel);
  addField('modelSel', '默认/兜底模型（都装好时按语言自动选）', modelSel);
  const installBox = el('div');
  installBox.appendChild(modelHint);
  installBox.appendChild(installBtn);
  installBox.appendChild(installOut);
  addField('install', '模型安装', installBox);
  addField('baseUrl', '服务地址', baseIn);
  addField('model', '模型', modelIn);
  addField('dims', '维度', dimsIn);
  addField('key', '密钥（留空沿用已保存的）', keyIn);
  addField('backend', '向量后端', backendSel);
  adv.body.appendChild(autofetchWrap);

  const out = el('div', { style: 'margin-top:8px' });
  const saveBtn = button('保存嵌入与向量配置', 'primary');
  saveBtn.style.marginTop = '10px';

  const currentModels = (): EmbeddingModelInfo[] =>
    Array.isArray(runtime.models) && runtime.models.length
      ? runtime.models
      : [
          { key: 'zh', id: 'bge-small-zh-v1.5', label: '中文小模型（默认）', dims: 512, installed: false },
          { key: 'en', id: 'bge-small-en-v1.5', label: '英文小模型（选装）', dims: 384, installed: false },
        ];

  const selectedModel = (): EmbeddingModelInfo => {
    const models = currentModels();
    return models.find((m) => m.id === modelSel.value || m.key === modelSel.value) || models[0];
  };

  const paintModelHint = (): void => {
    const m = selectedModel();
    const runtimeOk = runtime.runtimeInstalled !== false;
    modelHint.textContent = `${m.hint || ''}${m.hint ? ' · ' : ''}两个模型都装好后按语言自动选：中文查询走中文模型、英文查询走英文模型（只装一个时统一用它）；此处选项仅作单模型兜底。内置 ONNX 小模型按需加载、空闲自动卸载，不依赖 Ollama 或 GPU。${runtimeOk ? '' : '（运行时未安装，需先下载安装）'}`;
    installBtn.style.display = m.installed ? 'none' : '';
    if (!m.installed) installBtn.textContent = runtimeOk ? `下载安装${m.label}` : '安装运行时并下载模型';
    const job = runtime.install;
    if (job?.running) {
      installOut.replaceChildren(statusBox('waiting', `正在下载 ${job.modelId || job.model || ''}…`));
    } else if (job && job.ok === false && job.error) {
      installOut.replaceChildren(statusBox('err', `上次安装失败：${job.error}`));
    } else {
      installOut.replaceChildren();
    }
  };

  const paintModels = (): void => {
    const models = currentModels();
    const prev = modelSel.value || (String(emb.provider || 'embedded') === 'embedded' ? String(emb.model || '') : '');
    modelSel.replaceChildren();
    for (const m of models) {
      const opt = el(
        'option',
        { value: m.id },
        `${m.label} · ${m.id} · ${m.dims}维 · 约${m.approxMB ?? '?'}MB${m.installed ? ' · 已安装' : ' · 未安装'}`,
      );
      if (m.id === prev || m.key === prev) opt.setAttribute('selected', 'selected');
      modelSel.appendChild(opt);
    }
    paintModelHint();
  };

  const setShow = (key: string, show: boolean): void => {
    const pair = fieldRows.get(key);
    if (!pair) return;
    pair[0].style.display = show ? '' : 'none';
    pair[1].style.display = show ? '' : 'none';
  };

  const applyProviderVisibility = (): void => {
    const p = providerSel.value;
    setShow('modelSel', p === 'embedded');
    setShow('install', p === 'embedded');
    setShow('baseUrl', p === 'openai');
    setShow('model', p === 'openai');
    setShow('dims', p === 'openai');
    setShow('key', p === 'openai');
  };
  providerSel.addEventListener('change', applyProviderVisibility);
  modelSel.addEventListener('change', paintModelHint);

  const refreshRuntime = async (): Promise<void> => {
    const r = await api<EmbeddingRuntimePayload>('/v1/admin/embedding/status');
    if (!r.ok || !r.data) return;
    runtime = r.data;
    paintModels();
  };

  let installPolling = false;
  const pollInstall = async (): Promise<void> => {
    if (installPolling) return;
    installPolling = true;
    try {
      for (let i = 0; i < 120; i += 1) {
        if (!root.isConnected) return;
        await new Promise((resolve) => setTimeout(resolve, 1500));
        const r = await api<EmbeddingRuntimePayload>('/v1/admin/embedding/status');
        if (!r.ok || !r.data) continue;
        runtime = r.data;
        paintModels();
        if (!runtime.install?.running) {
          if (runtime.install?.ok) {
            toast(`模型已安装：${runtime.install.modelId || runtime.install.model || ''}`);
            onSaved();
          } else if (runtime.install?.error) {
            toast(`模型安装失败：${runtime.install.error}`, { error: true });
          }
          return;
        }
      }
    } finally {
      installPolling = false;
    }
  };

  installBtn.addEventListener('click', async () => {
    const m = selectedModel();
    setLoading(installBtn, '准备下载…');
    const r = await api<EmbeddingRuntimePayload & { install?: EmbeddingRuntimePayload['install'] }>(
      '/v1/admin/embedding/install',
      'POST',
      { model: m.key },
    );
    setLoading(installBtn, null);
    if (!r.ok) {
      toast(r.error || '启动模型下载失败', { error: true });
      return;
    }
    if (r.data?.install) {
      runtime = { ...runtime, install: r.data.install };
      paintModelHint();
      void pollInstall();
    }
  });

  paintModels();
  applyProviderVisibility();
  void refreshRuntime();

  const dirtySnapshot = (): string =>
    JSON.stringify([
      providerSel.value,
      modelSel.value,
      baseIn.value.trim(),
      modelIn.value.trim(),
      dimsIn.value.trim(),
      keyIn.value.trim(),
      backendSel.value,
      autofetch.checked,
    ]);
  let dirtyBaseline = dirtySnapshot();
  setDirtyProbe(() => dirtySnapshot() !== dirtyBaseline);

  saveBtn.addEventListener('click', async () => {
    const provider = providerSel.value;
    let embedding: Record<string, unknown>;
    if (provider === 'embedded') {
      const m = selectedModel();
      embedding = {
        provider: 'embedded',
        model: m.id,
        dims: m.dims,
        batch: Number(emb.batch) || 8,
        idleUnloadSec: Number.isFinite(Number(emb.idleUnloadSec)) ? Number(emb.idleUnloadSec) : 120,
      };
    } else if (provider === 'openai') {
      const dims = Number(dimsIn.value);
      if (!Number.isFinite(dims) || dims < 1) {
        out.replaceChildren(statusBox('err', '维度必须是正整数'));
        return;
      }
      embedding = {
        provider,
        baseUrl: baseIn.value.trim(),
        model: modelIn.value.trim(),
        dims: Math.round(dims),
        batch: Number(emb.batch) || 16,
      };
      const key = keyIn.value.trim();
      if (key) embedding.apiKey = key;
    } else {
      embedding = { provider: 'none' };
    }
    setLoading(saveBtn, '保存中…');
    out.replaceChildren();
    const r = await api('/v1/admin/config', 'PUT', {
      consciousness: {
        embedding,
        vector: { backend: backendSel.value, autofetch: autofetch.checked },
      },
    });
    setLoading(saveBtn, null);
    if (!r.ok) {
      out.replaceChildren(statusBox('err', r.error || '保存失败'));
      return;
    }
    out.replaceChildren(
      statusBox('ok', '已保存。若切换了嵌入模型或维度，后台会自动全量重建索引；内置小模型按需加载，空闲后自动释放内存。'),
    );
    toast('嵌入与向量配置已保存');
    keyIn.value = '';
    dirtyBaseline = dirtySnapshot();
    onSaved();
  });
  adv.body.appendChild(saveBtn);
  adv.body.appendChild(out);
  return root;
}
