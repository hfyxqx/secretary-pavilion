import { api, el, esc } from '../shared.js';
import { advanced, badge, button, card, field, modal, note, setLoading, skeleton, statusBox, toast } from '../ui.js';
import { recordLlmTest } from '../state.js';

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
  headersText?: string;
}

interface UpstreamsAnswer {
  ok?: boolean;
  defaultId?: string;
  upstreams?: UpstreamEntry[];
  error?: string;
}

const PRESETS: Array<{ label: string; baseUrl: string; model: string }> = [
  { label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { label: 'OpenCode Go', baseUrl: 'https://opencode.ai/inference/go/v1', model: '' },
  { label: '本机 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5' },
];

function headersToText(headers: Record<string, string> | undefined): string {
  return Object.entries(headers || {})
    .map(([name, value]) => `${name}: ${value}`)
    .join('\n');
}

function parseHeaders(text: string | undefined): { headers: Record<string, string>; bad: string[] } {
  const headers: Record<string, string> = {};
  const bad: string[] = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const idx = line.indexOf(':');
    const name = idx > 0 ? line.slice(0, idx).trim() : '';
    if (!name) {
      bad.push(line);
      continue;
    }
    headers[name] = line.slice(idx + 1).trim();
  }
  return { headers, bad };
}

function snapshot(entries: UpstreamEntry[], defaultId: string): string {
  return JSON.stringify({
    defaultId,
    entries: entries.map((e) => ({
      id: e.id || '',
      name: e.name || '',
      baseUrl: e.baseUrl,
      model: e.model,
      key: e.apiKey,
      apiKeyEnv: e.apiKeyEnv || '',
      forceModel: e.forceModel !== false,
      headers: e.headersText || '',
    })),
  });
}

function isBlankEntry(r: UpstreamEntry): boolean {
  return !r.id && !(r.name || '').trim() && !r.baseUrl.trim() && !r.model.trim() && !r.apiKey.trim() && !r.keySet;
}

export interface UpstreamsPanelHandle {
  root: HTMLElement;
  isDirty(): boolean;
}

/** 模型服务（默认主 API / 备用多上游）：列表编辑、测试连接、保存。整页唯一模型服务入口。 */
export function renderUpstreamsPanel(onSaved?: () => void): UpstreamsPanelHandle {
  const root = el('div');
  const notes = card();
  notes.appendChild(el('h3', { style: 'margin:0 0 8px;font-size:14px' }, '模型服务'));
  notes.appendChild(
    note(
      '默认主 API 用于所有对话与后台整理；可以再加备用 API，随时点「设为默认」切换。密钥留空会沿用已保存的那份。',
    ),
  );
  const presetRow = el('div', { class: 'row', style: 'margin-top:10px;gap:6px;align-items:center' });
  presetRow.appendChild(el('span', { class: 'muted', style: 'font-size:12px' }, '快速预设（填到默认主 API）：'));
  root.appendChild(notes);

  const host = el('div');
  host.appendChild(skeleton('detail', 4));
  root.appendChild(host);

  let entries: UpstreamEntry[] = [];
  let defaultId = '';
  let baseline = '';
  let loaded = false;
  let saving = false;
  let discardBtn: HTMLButtonElement | null = null;
  let saveBtn: HTMLButtonElement | null = null;
  let dirtyNote: HTMLElement | null = null;
  let headerBar: HTMLElement | null = null;

  const dirty = (): boolean => loaded && snapshot(entries, defaultId) !== baseline;

  const syncDirtyUi = (): void => {
    const d = dirty();
    if (discardBtn) discardBtn.disabled = !d;
    if (dirtyNote) dirtyNote.style.display = d ? '' : 'none';
    if (headerBar) {
      const badgeEl = headerBar.querySelector<HTMLElement>('[data-dirty-badge]');
      if (badgeEl) badgeEl.style.display = d ? '' : 'none';
    }
  };

  for (const preset of PRESETS) {
    const b = el('button', { class: 'chip', type: 'button', title: preset.baseUrl }, esc(preset.label));
    b.addEventListener('click', () => {
      const target = entries.find((e) => e.id && e.id === defaultId) || entries[0];
      if (!target) return;
      target.baseUrl = preset.baseUrl;
      target.model = preset.model;
      draw();
      syncDirtyUi();
    });
    presetRow.appendChild(b);
  }
  notes.appendChild(presetRow);

  function entryToFields(entry: UpstreamEntry): {
    nameIn: HTMLInputElement;
    baseIn: HTMLInputElement;
    modelIn: HTMLInputElement;
    keyIn: HTMLInputElement;
    headersArea: HTMLTextAreaElement;
  } {
    const nameIn = el('input', { placeholder: '显示名称（可选）' }) as HTMLInputElement;
    nameIn.value = entry.name || '';
    nameIn.addEventListener('input', () => {
      entry.name = nameIn.value;
      syncDirtyUi();
    });
    const baseIn = el('input', { placeholder: '例如 https://api.deepseek.com/v1', spellcheck: 'false' }) as HTMLInputElement;
    baseIn.value = entry.baseUrl || '';
    baseIn.addEventListener('input', () => {
      entry.baseUrl = baseIn.value;
      syncDirtyUi();
    });
    const modelIn = el('input', { placeholder: '例如 deepseek-chat', spellcheck: 'false' }) as HTMLInputElement;
    modelIn.value = entry.model || '';
    modelIn.addEventListener('input', () => {
      entry.model = modelIn.value;
      syncDirtyUi();
    });
    const keyIn = el('input', {
      type: 'password',
      placeholder: entry.keySet ? '已保存（留空沿用）' : '粘贴密钥（本机服务可留空）',
      autocomplete: 'off',
    }) as HTMLInputElement;
    keyIn.value = entry.apiKey || '';
    keyIn.addEventListener('input', () => {
      entry.apiKey = keyIn.value;
      syncDirtyUi();
    });
    const headersArea = el('textarea', { rows: '2', placeholder: '每行一条：名称: 值（一般留空）' }) as HTMLTextAreaElement;
    headersArea.value = entry.headersText || '';
    headersArea.addEventListener('input', () => {
      entry.headersText = headersArea.value;
      syncDirtyUi();
    });
    return { nameIn, baseIn, modelIn, keyIn, headersArea };
  }

  function draw(): void {
    host.replaceChildren();
    if (!loaded) {
      host.appendChild(skeleton('detail', 4));
      return;
    }

    const bar = el('div', { class: 'row', style: 'justify-content:space-between;align-items:center;gap:8px;margin:12px 0 4px' });
    const left = el('div', { class: 'row', style: 'gap:8px;align-items:center' });
    left.appendChild(el('span', { class: 'muted', style: 'font-size:12px' }, `共 ${entries.length} 个模型服务`));
    const dirtyPill = badge('有未保存改动', 'warn');
    dirtyPill.dataset.dirtyBadge = '1';
    dirtyPill.style.display = 'none';
    left.appendChild(dirtyPill);
    bar.appendChild(left);
    headerBar = bar;
    host.appendChild(bar);

    const list = el('div');
    entries.forEach((row, idx) => {
      const isDefault = (row.id && row.id === defaultId) || (!defaultId && idx === 0);
      const block = el('div', { class: `api-card${isDefault ? ' default' : ''}` });

      const head = el('div', { class: 'api-card-head' });
      head.appendChild(el('span', { class: 'api-card-title' }, esc(row.name?.trim() || (isDefault ? '默认主 API' : `备用 API ${idx}`))));
      head.appendChild(isDefault ? badge('默认主 API', 'ok') : badge('备用 API'));
      if (row.apiKeyEnv) head.appendChild(badge(`环境变量 ${row.apiKeyEnv}`));

      const testOut = el('div', { style: 'flex-basis:100%' });

      if (!isDefault) {
        const setBtn = button('设为默认', 'ghost', () => {
          if (row.id) {
            defaultId = row.id;
          } else {
            entries.splice(idx, 1);
            entries.unshift(row);
            defaultId = '';
          }
          draw();
          syncDirtyUi();
        });
        setBtn.classList.add('sm');
        head.appendChild(setBtn);
      }
      const testBtn = button('测试连接', 'ghost');
      testBtn.classList.add('sm');
      testBtn.addEventListener('click', async () => {
        testOut.replaceChildren();
        if (!row.baseUrl.trim() || !row.model.trim()) {
          testOut.appendChild(statusBox('err', '先填服务地址和模型名称'));
          return;
        }
        const parsedHeaders = parseHeaders(row.headersText);
        if (parsedHeaders.bad.length) {
          testOut.appendChild(statusBox('err', `附加请求头这一行写法有误：${parsedHeaders.bad[0].slice(0, 40)}（写成「名称: 值」）`));
          return;
        }
        setLoading(testBtn, '测试中…');
        testOut.appendChild(statusBox('waiting', '正在连接模型服务…'));
        const payload: Record<string, unknown> = {
          baseUrl: row.baseUrl.trim(),
          model: row.model.trim(),
          extraHeaders: parsedHeaders.headers,
        };
        if (row.apiKey.trim()) payload.apiKey = row.apiKey.trim();
        else if (row.id) payload.id = row.id;
        const r = await api<{ ok?: boolean; latencyMs?: number; sample?: string; error?: string }>(
          '/v1/admin/llm/test',
          'POST',
          payload,
          { timeoutMs: 30000 },
        );
        setLoading(testBtn, null);
        testOut.replaceChildren();
        if (!r.ok || !r.data) {
          testOut.appendChild(statusBox('err', `没测成：${r.error || '代理没有回应'}`));
          return;
        }
        if (r.data.ok) {
          recordLlmTest({ ok: true, latencyMs: r.data.latencyMs });
          testOut.appendChild(statusBox('ok', `连上了，延迟 ${r.data.latencyMs ?? '?'} 毫秒。`));
          if (r.data.sample) {
            const pre = el('div', { class: 'pre', style: 'margin-top:6px;font-size:12px' });
            pre.textContent = `模型回了一句：${r.data.sample}`;
            testOut.appendChild(pre);
          }
        } else {
          const raw = String(r.data.error || '').trim();
          recordLlmTest({ ok: false, latencyMs: r.data.latencyMs, error: raw.slice(0, 200) });
          testOut.appendChild(statusBox('err', raw ? `没连上：${raw.slice(0, 300)}` : '没连上，服务那边也没说原因。'));
        }
      });
      head.appendChild(testBtn);

      if (entries.length > 1) {
        const rm = button('移除', 'ghost', () => {
          if (!row.id) {
            entries.splice(idx, 1);
            draw();
            syncDirtyUi();
            return;
          }
          void modal({
            title: `从列表移除「${row.name || row.id}」？`,
            body: '点「保存模型服务」后才会真正生效；移除不会删除上游服务的任何东西。',
            confirmLabel: '移除',
            cancelLabel: '取消',
            danger: true,
          }).then((ok) => {
            if (!ok) return;
            entries.splice(idx, 1);
            if (defaultId === row.id) defaultId = entries[0]?.id || '';
            draw();
            syncDirtyUi();
          });
        });
        rm.classList.add('sm');
        rm.style.marginLeft = 'auto';
        head.appendChild(rm);
      }
      block.appendChild(head);

      const fieldsGrid = el('div', { style: 'display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:0 12px' });
      const { nameIn, baseIn, modelIn, keyIn, headersArea } = entryToFields(row);
      const nameField = field('显示名称', nameIn);
      const baseField = field('服务地址', baseIn, { hint: '一般以 /v1 结尾。' });
      const modelField = field('模型名称', modelIn);
      const keyField = field('密钥（API Key）', keyIn, {
        hint: row.keySet ? '已保存过密钥，留空就沿用。' : '本机服务可留空；也可以改用环境变量。',
      });
      fieldsGrid.append(nameField.root, baseField.root, modelField.root, keyField.root);

      const adv = advanced('附加请求头（高级）');
      const headersField = field('附加请求头', headersArea, {
        hint: '每行一条「名称: 值」。一般留空；OpenCode Go 会自动补会话头。',
      });
      adv.body.appendChild(headersField.root);
      adv.root.style.marginTop = '0';
      adv.root.style.marginBottom = '12px';

      block.appendChild(fieldsGrid);
      block.appendChild(adv.root);
      block.appendChild(note('测试连接只发一条简短 ping，不会写入会话或记忆；用的是上面当前填写的地址、模型、密钥和请求头（密钥留空时用已保存的那份）。'));
      block.appendChild(testOut);
      list.appendChild(block);
    });
    host.appendChild(list);

    const actions = el('div', { class: 'row', style: 'margin-top:12px;gap:8px;align-items:center' });
    const addBtn = button('＋ 新增备用 API', 'ghost', () => {
      entries.push({ baseUrl: '', model: '', apiKey: '', headersText: '' });
      draw();
      syncDirtyUi();
    });
    saveBtn = button('保存模型服务', 'primary');
    discardBtn = button('放弃修改', 'ghost');
    saveBtn.addEventListener('click', () => void save());
    discardBtn.addEventListener('click', () => void discard());
    actions.append(addBtn, saveBtn, discardBtn);
    dirtyNote = el('span', { class: 'note warn' }, '有改动还没保存。');
    actions.appendChild(dirtyNote);
    host.appendChild(actions);
    syncDirtyUi();
  }

  async function discard(): Promise<void> {
    if (!dirty()) return;
    const ok = await modal({
      title: '放弃这些改动？',
      body: '模型服务表单会恢复成上次保存的内容，没保存的改动找不回来。',
      confirmLabel: '放弃修改',
      cancelLabel: '继续编辑',
      danger: true,
    });
    if (!ok) return;
    await load(false);
    toast('已恢复到上次保存的内容');
  }

  async function save(): Promise<void> {
    if (saving) return;
    const nonBlank = entries.filter((r, i) => i === 0 || !isBlankEntry(r));
    if (!nonBlank.length) {
      toast('至少保留一个模型服务', { error: true });
      return;
    }
    for (let i = 0; i < nonBlank.length; i += 1) {
      const row = nonBlank[i];
      if (!row.baseUrl.trim() || !row.model.trim()) {
        toast(`第 ${i + 1} 个 API 需要填写服务地址和模型名称`, { error: true });
        draw();
        return;
      }
      const { bad } = parseHeaders(row.headersText);
      if (bad.length) {
        toast(`第 ${i + 1} 个 API 的附加请求头看不懂这一行：${bad[0].slice(0, 40)}（写成「名称: 值」）`, { error: true });
        draw();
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
        extraHeaders: parseHeaders(r.headersText).headers,
      };
      if (r.id) out.id = r.id;
      if (r.apiKey.trim()) out.apiKey = r.apiKey.trim();
      if (r.apiKeyEnv !== undefined) out.apiKeyEnv = r.apiKeyEnv;
      if (r.forceModel !== undefined) out.forceModel = r.forceModel;
      return out;
    });
    saving = true;
    if (saveBtn) setLoading(saveBtn, '保存中…');
    let saved: { ok: boolean; status: number; data: UpstreamsAnswer | null; error?: string };
    try {
      saved = await api<UpstreamsAnswer>('/v1/admin/upstreams', 'PUT', {
        upstreams: payload,
        defaultId: useDefault || undefined,
      });
    } catch (e) {
      toast(`保存失败：${e instanceof Error ? e.message : String(e)}`, { error: true });
      return;
    } finally {
      saving = false;
      if (saveBtn) setLoading(saveBtn, null);
    }
    if (!saved.ok || saved.data?.ok === false) {
      toast(saved.data?.error || saved.error || '保存失败', { error: true });
      return;
    }
    toast('模型服务已保存，下一句对话生效');
    applyListing(saved.data || {});
    draw();
    onSaved?.();
  }

  function applyListing(data: UpstreamsAnswer): void {
    entries = (data.upstreams || []).map((u) => ({
      id: u.id,
      name: u.name,
      baseUrl: u.baseUrl || '',
      model: u.model || '',
      apiKey: '',
      keySet: u.keySet ?? Boolean(u.apiKey),
      apiKeyEnv: u.apiKeyEnv,
      forceModel: u.forceModel,
      extraHeaders: u.extraHeaders,
      headersText: headersToText(u.extraHeaders),
    }));
    if (!entries.length) entries = [{ baseUrl: '', model: '', apiKey: '', headersText: '' }];
    defaultId = data.defaultId || entries[0]?.id || '';
    baseline = snapshot(entries, defaultId);
    loaded = true;
  }

  async function load(first: boolean): Promise<void> {
    if (!first) host.replaceChildren(skeleton('detail', 3));
    const r = await api<UpstreamsAnswer>('/v1/admin/upstreams');
    if (!root.isConnected) return;
    if (!r.ok) {
      const box = el('div');
      box.appendChild(statusBox('err', r.error || '读取上游配置失败'));
      const retry = button('重试', 'ghost', () => void load(true));
      retry.style.marginTop = '8px';
      box.appendChild(retry);
      host.replaceChildren(box);
      return;
    }
    applyListing(r.data || {});
    draw();
  }

  draw();
  void load(true);
  return { root, isDirty: dirty };
}
