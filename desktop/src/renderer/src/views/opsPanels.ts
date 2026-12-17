import { api, el, fmtTime } from '../shared.js';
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
      ['嵌入', `${emb.provider || 'ollama'}${emb.model ? ` · ${emb.model}` : ''}${emb.dims ? ` · ${emb.dims} 维` : ''}`],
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

export function renderEmbeddingPanel(cons: any, onSaved: () => void): HTMLElement {
  const root = card('嵌入与向量配置');
  const emb = cons.embedding || {};
  const vec = cons.vector || {};
  const adv = advanced('编辑嵌入与向量配置');
  root.appendChild(adv.root);

  const providerSel = el('select');
  for (const [value, label] of [
    ['ollama', 'Ollama'],
    ['openai', 'OpenAI 兼容'],
    ['none', '关闭向量嵌入'],
  ]) {
    const opt = el('option', { value }, label);
    if (value === (emb.provider || 'ollama')) opt.setAttribute('selected', 'selected');
    providerSel.appendChild(opt);
  }
  const baseIn = el('input', { placeholder: 'http://127.0.0.1:11434' });
  baseIn.value = emb.baseUrl || '';
  const modelIn = el('input', { placeholder: 'bge-m3' });
  modelIn.value = emb.model || '';
  const dimsIn = el('input', { type: 'number', min: '1', step: '1' });
  dimsIn.value = String(emb.dims || 1024);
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

  for (const [label, node] of [
    ['嵌入提供方', providerSel],
    ['服务地址', baseIn],
    ['模型', modelIn],
    ['维度', dimsIn],
    ['密钥（留空沿用已保存的）', keyIn],
    ['向量后端', backendSel],
  ] as Array<[string, HTMLElement]>) {
    adv.body.appendChild(el('label', {}, label));
    adv.body.appendChild(node);
  }
  adv.body.appendChild(autofetchWrap);

  const out = el('div', { style: 'margin-top:8px' });
  const saveBtn = button('保存嵌入与向量配置', 'primary');
  saveBtn.style.marginTop = '10px';
  saveBtn.addEventListener('click', async () => {
    const dims = Number(dimsIn.value);
    if (!Number.isFinite(dims) || dims < 1) {
      out.replaceChildren(statusBox('err', '维度必须是正整数'));
      return;
    }
    const embedding: Record<string, unknown> = {
      provider: providerSel.value,
      baseUrl: baseIn.value.trim(),
      model: modelIn.value.trim() || 'bge-m3',
      dims: Math.round(dims),
    };
    const key = keyIn.value.trim();
    if (key) embedding.apiKey = key;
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
    out.replaceChildren(statusBox('ok', '已保存。修改嵌入模型或维度后，请在「检索索引」里全量重建。'));
    toast('嵌入与向量配置已保存');
    keyIn.value = '';
    onSaved();
  });
  adv.body.appendChild(saveBtn);
  adv.body.appendChild(out);
  return root;
}
