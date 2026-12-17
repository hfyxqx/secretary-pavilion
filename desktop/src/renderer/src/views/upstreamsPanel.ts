import { api, el, esc } from '../shared.js';
import {
  badge,
  button,
  card,
  note,
  setLoading,
  skeleton,
  statusBox,
  toast,
} from '../ui.js';

interface UpstreamEntry {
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
  upstreams?: UpstreamEntry[];
  error?: string;
}

export function renderUpstreamsPanel(onSaved: () => void): HTMLElement {
  const root = card('模型服务（默认 / 备用多上游）');
  const host = el('div');
  host.appendChild(skeleton('detail', 3));
  root.appendChild(host);

  let entries: UpstreamEntry[] = [];
  let defaultId = '';
  let loaded = false;

  const isBlank = (r: UpstreamEntry): boolean =>
    !r.id && !r.name && !r.baseUrl.trim() && !r.model.trim() && !r.apiKey.trim() && !r.keySet;

  function draw(): void {
    host.replaceChildren();
    if (!loaded) {
      host.appendChild(skeleton('detail', 3));
      return;
    }
    host.appendChild(
      note(
        '默认主 API 用于所有后续流程；备用 API 可随时设为默认。密钥留空会沿用已保存的那一份。',
      ),
    );
    const list = el('div');
    entries.forEach((row, idx) => {
      const block = card();
      block.style.marginTop = '10px';
      const head = el('div', { class: 'row', style: 'align-items:center;gap:8px;flex-wrap:wrap' });
      const isDefault = (row.id && row.id === defaultId) || (!defaultId && idx === 0);
      head.appendChild(badge(isDefault ? '默认主 API' : '备用 API', isDefault ? 'ok' : 'plain'));
      if (!isDefault) {
        const setBtn = button('设为默认', 'ghost', () => {
          if (row.id) {
            defaultId = row.id;
          } else {
            // 新条目还没有 id：移到首位让服务端按第一位生成默认
            entries.splice(idx, 1);
            entries.unshift(row);
            defaultId = '';
          }
          draw();
        });
        setBtn.style.fontSize = '11.5px';
        setBtn.style.padding = '2px 8px';
        head.appendChild(setBtn);
      }
      if (entries.length > 1) {
        const rm = button('移除', 'ghost', () => {
          entries.splice(idx, 1);
          if (!entries.some((e) => e.id === defaultId)) defaultId = entries[0]?.id || '';
          draw();
        });
        rm.style.marginLeft = 'auto';
        rm.style.fontSize = '11.5px';
        rm.style.padding = '2px 8px';
        head.appendChild(rm);
      }
      block.appendChild(head);

      const nameIn = el('input', { placeholder: '显示名称（可选）' });
      nameIn.value = row.name || '';
      nameIn.addEventListener('input', () => {
        row.name = nameIn.value;
      });
      const baseIn = el('input', { placeholder: '例如 https://api.deepseek.com/v1', spellcheck: 'false' });
      baseIn.value = row.baseUrl || '';
      baseIn.addEventListener('input', () => {
        row.baseUrl = baseIn.value;
      });
      const modelIn = el('input', { placeholder: '例如 deepseek-chat', spellcheck: 'false' });
      modelIn.value = row.model || '';
      modelIn.addEventListener('input', () => {
        row.model = modelIn.value;
      });
      const keyIn = el('input', {
        type: 'password',
        placeholder: row.keySet ? '已保存（留空沿用）' : '粘贴密钥（本机服务可留空）',
        autocomplete: 'off',
      });
      keyIn.addEventListener('input', () => {
        row.apiKey = keyIn.value;
      });
      block.appendChild(el('label', {}, '名称'));
      block.appendChild(nameIn);
      block.appendChild(el('label', {}, '服务地址'));
      block.appendChild(baseIn);
      block.appendChild(el('label', {}, '模型名称'));
      block.appendChild(modelIn);
      block.appendChild(el('label', {}, '密钥（API Key）'));
      block.appendChild(keyIn);

      const out = el('div', { style: 'margin-top:8px' });
      const rowActions = el('div', { class: 'row', style: 'margin-top:8px' });
      const testBtn = button('测试连接', 'ghost');
      testBtn.style.fontSize = '11.5px';
      testBtn.style.padding = '2px 8px';
      testBtn.addEventListener('click', async () => {
        out.replaceChildren();
        if (!row.baseUrl.trim() || !row.model.trim()) {
          out.appendChild(statusBox('err', '先填写服务地址和模型名称'));
          return;
        }
        setLoading(testBtn, '测试中…');
        const payload: Record<string, unknown> = { baseUrl: row.baseUrl.trim(), model: row.model.trim() };
        if (row.apiKey.trim()) payload.apiKey = row.apiKey.trim();
        else if (row.id) payload.id = row.id;
        const r = await api<{ ok?: boolean; latencyMs?: number; error?: string }>('/v1/admin/llm/test', 'POST', payload, {
          timeoutMs: 25000,
        });
        setLoading(testBtn, null);
        if (r.ok && r.data?.ok) out.appendChild(statusBox('ok', `连接成功（${r.data.latencyMs ?? '?'} 毫秒）`));
        else out.appendChild(statusBox('err', `没连上：${r.data?.error || r.error || '未知原因'}`));
      });
      rowActions.appendChild(testBtn);
      block.appendChild(rowActions);
      block.appendChild(out);
      list.appendChild(block);
    });
    host.appendChild(list);

    const actions = el('div', { class: 'row', style: 'margin-top:12px' });
    const addBtn = button('新增一个备选 API', 'ghost', () => {
      entries.push({ baseUrl: '', model: '', apiKey: '' });
      draw();
    });
    const saveBtn = button('保存上游配置', 'primary');
    saveBtn.addEventListener('click', async () => {
      const nonBlank = entries.filter((r, i) => i === 0 || !isBlank(r));
      if (!nonBlank.length) {
        toast('至少保留一个模型服务', { error: true });
        return;
      }
      for (let i = 0; i < nonBlank.length; i += 1) {
        if (!nonBlank[i].baseUrl.trim() || !nonBlank[i].model.trim()) {
          toast(`第 ${i + 1} 个 API 需要填写服务地址和模型名称`, { error: true });
          return;
        }
      }
      let useDefault = defaultId;
      if (!useDefault || !nonBlank.some((e) => e.id === useDefault)) useDefault = nonBlank[0].id || '';
      const payload = nonBlank.map((r, i) => {
        const out: Record<string, unknown> = {
          baseUrl: r.baseUrl.trim(),
          model: r.model.trim(),
          name: (r.name || '').trim() || (i === 0 ? '默认主 API' : `备用 API ${i}`),
        };
        if (r.id) out.id = r.id;
        if (r.apiKey.trim()) out.apiKey = r.apiKey.trim();
        if (r.apiKeyEnv !== undefined) out.apiKeyEnv = r.apiKeyEnv;
        if (r.forceModel !== undefined) out.forceModel = r.forceModel;
        if (r.extraHeaders) out.extraHeaders = r.extraHeaders;
        return out;
      });
      setLoading(saveBtn, '保存中…');
      const saved = await api<UpstreamsAnswer>('/v1/admin/upstreams', 'PUT', { upstreams: payload, defaultId: useDefault || undefined });
      setLoading(saveBtn, null);
      if (!saved.ok || saved.data?.ok === false) {
        toast(saved.data?.error || saved.error || '保存失败', { error: true });
        return;
      }
      toast('上游配置已保存');
      await load(true);
      onSaved();
    });
    actions.appendChild(addBtn);
    actions.appendChild(saveBtn);
    host.appendChild(actions);
  }

  async function load(first: boolean): Promise<void> {
    if (!first) {
      host.replaceChildren(skeleton('detail', 3));
    }
    const r = await api<UpstreamsAnswer>('/v1/admin/upstreams');
    if (!r.ok) {
      loaded = false;
      host.replaceChildren(statusBox('err', r.error || '读取上游配置失败'));
      return;
    }
    entries = (r.data?.upstreams || []).map((u) => ({
      id: u.id,
      name: u.name,
      baseUrl: u.baseUrl || '',
      model: u.model || '',
      apiKey: '',
      keySet: u.keySet ?? Boolean(u.apiKey),
      apiKeyEnv: u.apiKeyEnv,
      forceModel: u.forceModel,
      extraHeaders: u.extraHeaders,
    }));
    if (!entries.length) entries = [{ baseUrl: '', model: '', apiKey: '' }];
    defaultId = r.data?.defaultId || entries[0]?.id || '';
    loaded = true;
    draw();
  }

  draw();
  void load(true);
  return root;
}
