import { api, el, esc } from '../shared.js';
import {
  advanced,
  button,
  card,
  field,
  modal,
  note,
  pageHeader,
  setLoading,
  skeleton,
  statusBox,
  toast,
} from '../ui.js';
import { errorState } from '../errors.js';
import { recordLlmTest } from '../state.js';
import { renderUpstreamsPanel } from './upstreamsPanel.js';

interface UpstreamConfig {
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  extraHeaders?: Record<string, string>;
}

type NumKey =
  | 'contextLimit'
  | 'maxRounds'
  | 'toolTimeoutMs'
  | 'unifyDebounceMs'
  | 'memoryRecallTopK'
  | 'pollWaitSec'
  | 'toolResultMaxChars';

interface AdminConfig {
  upstream?: UpstreamConfig;
  contextLimit?: number;
  maxRounds?: number;
  toolTimeoutMs?: number;
  unifyDebounceMs?: number;
  memoryRecallTopK?: number;
  pollWaitSec?: number;
  toolResultMaxChars?: number;
}

interface LlmTestAnswer {
  ok?: boolean;
  latencyMs?: number;
  sample?: string;
  error?: string;
}

interface Preset {
  label: string;
  baseUrl: string;
  model: string;
}

const PRESETS: Preset[] = [
  { label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { label: 'OpenCode Go', baseUrl: 'https://opencode.ai/inference/go/v1', model: '' },
  { label: '本机 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5' },
];

const NUM_FIELDS: Array<{ key: NumKey; label: string; hint: string }> = [
  { key: 'contextLimit', label: '上下文预算（token 数）', hint: '一次请求最多带多少内容，实际按八成算，超出的旧消息就不再带上。' },
  { key: 'maxRounds', label: '最多工具轮数', hint: '一次回答里最多来回用几轮工具，超了就不再调工具。' },
  { key: 'toolTimeoutMs', label: '工具超时（毫秒）', hint: '单个工具最多等这么久。' },
  { key: 'unifyDebounceMs', label: '提示词重建延迟（毫秒）', hint: '核心文档改完后等这么久，再重新生成统一提示词。' },
  { key: 'memoryRecallTopK', label: '召回条数', hint: '每轮回忆最多取几条相关记忆。' },
  { key: 'pollWaitSec', label: '长轮询等待（秒）', hint: '设备来取任务时最多挂多久再回。' },
  { key: 'toolResultMaxChars', label: '工具结果截断（字符）', hint: '工具返回的内容超过这个长度就截断。' },
];

const MASKED = '******';

function headersToText(headers: Record<string, string> | undefined): string {
  return Object.entries(headers || {})
    .map(([name, value]) => `${name}: ${value}`)
    .join('\n');
}

function parseHeaders(text: string): { headers: Record<string, string>; bad: string[] } {
  const headers: Record<string, string> = {};
  const bad: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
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

// 服务端 updateConfig 是深合并：extraHeaders 里的键只能被覆盖、删不掉。
// 这里算出「加载时还有、现在没了」的键名，save() 据此决定要不要先整块清空再重写。
function removedHeaderNames(savedHeaders: unknown, next: Record<string, string>): string[] {
  if (!savedHeaders || typeof savedHeaders !== 'object') return [];
  return Object.keys(savedHeaders as Record<string, unknown>).filter(
    (name) => !Object.prototype.hasOwnProperty.call(next, name),
  );
}

function clip(text: string, max = 200): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 两份请求头是不是完全一样（键集合相同、每个键的值相同）。 */
function sameHeaders(a: Record<string, string> | undefined, b: Record<string, string>): boolean {
  const left = a || {};
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(b);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((name) => Object.prototype.hasOwnProperty.call(b, name) && String(left[name]) === String(b[name]));
}

export async function renderModel(host: HTMLElement): Promise<void> {
  const root = el('div');
  const testBenchBtn = button('试一句', 'ghost', () => {
    window.dispatchEvent(new CustomEvent('secretary-pavilion:open-testbench'));
  });
  root.appendChild(pageHeader('模型', '它用哪个模型、连不连得上', [testBenchBtn]));
  const body = el('div');
  body.appendChild(skeleton('detail', 4));
  root.appendChild(body);
  host.replaceChildren(root);

  const res = await api<{ config?: AdminConfig }>('/v1/admin/config');
  const loaded = res.data?.config;
  if (!res.ok || !loaded) {
    body.replaceChildren(errorState(res, () => void renderModel(host)));
    return;
  }

  // 最近一次从服务端拿到的配置：保存成功后刷新，放弃修改时回滚到它
  let saved: AdminConfig = loaded;

  // ---- 表单控件 ----
  const baseInput = el('input', { placeholder: '例如 https://api.deepseek.com/v1', spellcheck: 'false' });
  const modelInput = el('input', { placeholder: '例如 deepseek-chat', spellcheck: 'false' });
  const keyInput = el('input', { type: 'password', placeholder: '留空沿用已保存的', autocomplete: 'off' });
  const headersArea = el('textarea', { rows: '3', placeholder: '每行一条：名称: 值' });

  const baseField = field('服务地址', baseInput, { hint: '模型服务的接口地址，一般以 /v1 结尾。' });
  const modelField = field('模型名称', modelInput, { hint: '例如 deepseek-chat。' });
  const keyField = field('密钥', keyInput);
  const headersField = field('附加请求头', headersArea, {
    hint: '每行一条「名称: 值」。一般留空；OpenCode Go 会自动补会话头。',
  });

  const keyHint = el('div', { class: 'field-hint' });
  keyField.root.appendChild(keyHint);

  const modelWarn = note('模型名称是空的。多数模型服务会拒绝空模型名，建议填上。', 'warn');
  modelWarn.style.marginTop = '6px';
  modelWarn.style.display = 'none';
  modelField.root.appendChild(modelWarn);

  const numInputs = {} as Record<NumKey, HTMLInputElement>;
  const numFields = {} as Record<NumKey, ReturnType<typeof field>>;
  const adv = advanced('高级');
  for (const spec of NUM_FIELDS) {
    const input = el('input', { type: 'number', min: '0', step: '1' });
    const f = field(spec.label, input, { hint: spec.hint });
    numInputs[spec.key] = input;
    numFields[spec.key] = f;
    adv.body.appendChild(f.root);
  }

  // ---- 预设 ----
  const presetRow = el('div', { class: 'row', style: 'margin-bottom:16px' });
  const chips: Array<{ preset: Preset; btn: HTMLButtonElement }> = [];
  for (const preset of PRESETS) {
    const btn = el('button', { class: 'chip', type: 'button', title: preset.baseUrl }, esc(preset.label));
    btn.addEventListener('click', () => {
      baseInput.value = preset.baseUrl;
      modelInput.value = preset.model;
      baseField.setError('');
      modelField.setError('');
      onEdit();
    });
    chips.push({ preset, btn });
    presetRow.appendChild(btn);
  }

  // ---- 动作 ----
  const testBtn = button('测试连接', 'ghost');
  testBtn.type = 'button';
  const saveBtn = button('保存', 'primary');
  saveBtn.type = 'submit';
  const discardBtn = button('放弃修改', 'ghost');
  discardBtn.type = 'button';
  discardBtn.style.display = 'none';

  const actions = el('div', { class: 'row', style: 'margin-top:4px' });
  actions.appendChild(testBtn);
  actions.appendChild(saveBtn);
  actions.appendChild(discardBtn);

  // 「测试连接」只发地址、模型名和密钥；附加请求头服务端读的是已保存的那份。
  // 表单里的请求头跟已保存的不一样时，必须明说，否则用户会拿一个按旧配置算出来的结论。
  const testNote = note('测试连接用的是已保存的附加请求头，不是你刚改的这份。想让结果准确，先点「保存」，再点「测试连接」。', 'warn');
  testNote.style.marginTop = '8px';
  testNote.style.display = 'none';

  const resultBox = el('div');

  const form = el('form');
  form.appendChild(baseField.root);
  form.appendChild(modelField.root);
  form.appendChild(keyField.root);
  form.appendChild(headersField.root);
  form.appendChild(adv.root);
  form.appendChild(actions);
  form.appendChild(testNote);
  form.appendChild(resultBox);

  const panel = card();
  panel.appendChild(
    el('div', { class: 'muted', style: 'font-size:12px;margin-bottom:8px' }, '常见服务，点一下只填地址和模型名，密钥要自己填。'),
  );
  panel.appendChild(presetRow);
  panel.appendChild(form);

  const dirtyNote = note('有改动还没保存。', 'warn');
  dirtyNote.style.marginBottom = '12px';
  dirtyNote.style.display = 'none';

  // ---- 状态同步 ----
  let baseline = '';

  const snapshot = (): string =>
    JSON.stringify({
      baseUrl: baseInput.value.trim(),
      model: modelInput.value.trim(),
      key: keyInput.value.trim(),
      headers: headersArea.value.trim(),
      nums: NUM_FIELDS.map((spec) => numInputs[spec.key].value.trim()),
    });

  const syncChips = (): void => {
    for (const { preset, btn } of chips) {
      btn.classList.toggle(
        'active',
        baseInput.value.trim() === preset.baseUrl && modelInput.value.trim() === preset.model,
      );
    }
  };

  const syncModelWarn = (): void => {
    modelWarn.style.display = modelInput.value.trim() ? 'none' : '';
  };

  const refreshKeyHint = (): void => {
    const up = saved.upstream || {};
    let text = up.apiKey === MASKED ? '已经保存过密钥，留空就沿用它。' : '还没有保存密钥。';
    const envName = (up.apiKeyEnv || '').trim();
    if (envName) text += ` 本机设置了环境变量 ${envName} 时会优先用它。`;
    keyHint.textContent = text;
  };

  const refreshDirty = (): void => {
    const dirty = snapshot() !== baseline;
    dirtyNote.style.display = dirty ? '' : 'none';
    discardBtn.style.display = dirty ? '' : 'none';
  };

  /** 表单里的请求头跟已保存的不一样时，在「测试连接」旁边把话说清楚。 */
  const syncTestNote = (): void => {
    const { headers } = parseHeaders(headersArea.value);
    const differs = !sameHeaders(saved.upstream?.extraHeaders, headers);
    testNote.style.display = differs ? '' : 'none';
  };

  function onEdit(): void {
    syncChips();
    syncModelWarn();
    refreshDirty();
    syncTestNote();
  }

  const applyConfig = (next: AdminConfig): void => {
    saved = next;
    const up = next.upstream || {};
    baseInput.value = up.baseUrl || '';
    modelInput.value = up.model || '';
    keyInput.value = '';
    headersArea.value = headersToText(up.extraHeaders);
    for (const spec of NUM_FIELDS) {
      const value = next[spec.key];
      numInputs[spec.key].value = typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
    }
    baseField.setError('');
    modelField.setError('');
    headersField.setError('');
    for (const spec of NUM_FIELDS) numFields[spec.key].setError('');
    refreshKeyHint();
    syncChips();
    syncModelWarn();
    baseline = snapshot();
    refreshDirty();
    syncTestNote();
  };

  const showResult = (node: HTMLElement): void => {
    resultBox.replaceChildren(node);
  };

  // ---- 测试连接 ----
  const runTest = async (): Promise<void> => {
    const baseUrl = baseInput.value.trim();
    const model = modelInput.value.trim();
    const apiKey = keyInput.value.trim();
    baseField.setError('');
    if (!baseUrl) {
      baseField.setError('先填服务地址。');
      baseInput.focus();
      return;
    }

    setLoading(testBtn, '测试中…');
    showResult(statusBox('waiting', '正在连接模型服务…'));

    try {
      const r = await api<LlmTestAnswer>('/v1/admin/llm/test', 'POST', {
        baseUrl,
        model,
        ...(apiKey ? { apiKey } : {}),
      });

      // 代理自己没答上来（离线、口令错等），不算模型的问题，不写进顶栏
      if (!r.ok || !r.data) {
        showResult(statusBox('err', `没测成：${r.error || '代理没有回应'}。`));
        return;
      }

      const answer = r.data;
      const box = el('div');
      if (answer.ok) {
        recordLlmTest({ ok: true, latencyMs: answer.latencyMs });
        box.appendChild(statusBox('ok', `连上了，延迟 ${answer.latencyMs ?? '?'} 毫秒。`));
        if (answer.sample) {
          const sample = el('div', { class: 'pre', style: 'margin-top:8px' });
          sample.textContent = `模型回了一句：${answer.sample}`;
          box.appendChild(sample);
        }
      } else {
        const raw = clip(String(answer.error || '').trim());
        recordLlmTest({ ok: false, latencyMs: answer.latencyMs, error: raw });
        box.appendChild(statusBox('err', raw ? `没连上：${raw}` : '没连上，服务那边也没说原因。'));
      }
      showResult(box);
    } finally {
      setLoading(testBtn, null);
    }
  };

  // ---- 保存 ----
  const save = async (): Promise<void> => {
    baseField.setError('');
    modelField.setError('');
    headersField.setError('');
    for (const spec of NUM_FIELDS) numFields[spec.key].setError('');

    const baseUrl = baseInput.value.trim();
    const model = modelInput.value.trim();
    if (!baseUrl) {
      baseField.setError('服务地址不能为空。');
      baseInput.focus();
      return;
    }
    // 空模型名会原样发给上游（loop.js / upstream.js 不做兜底），保存进去等于让每一句对话都失败。
    // 上面那条 warn 只是提醒，真正的拦截在这里：行内报错 + 焦点，不发任何写请求。
    if (!model) {
      modelField.setError('模型名称不能为空：存进去以后每一句对话都会失败。');
      modelInput.focus();
      return;
    }

    const { headers, bad } = parseHeaders(headersArea.value);
    if (bad.length) {
      headersField.setError(`这一行看不懂：${clip(bad[0], 60)}（写成「名称: 值」）`);
      headersArea.focus();
      return;
    }

    const nums: Partial<Record<NumKey, number>> = {};
    for (const spec of NUM_FIELDS) {
      const raw = numInputs[spec.key].value.trim();
      const value = Number(raw);
      if (!raw || !Number.isFinite(value) || value < 0) {
        numFields[spec.key].setError('填一个不小于 0 的数字。');
        numInputs[spec.key].focus();
        return;
      }
      nums[spec.key] = value;
    }

    // 只发服务端白名单里的键；密钥留空就不带，免得把掩码写回去
    const patch: Record<string, unknown> = {
      upstream: {
        baseUrl,
        model,
        extraHeaders: headers,
        ...(keyInput.value.trim() ? { apiKey: keyInput.value.trim() } : {}),
      },
    };
    for (const spec of NUM_FIELDS) patch[spec.key] = nums[spec.key];

    setLoading(saveBtn, '保存中…');

    try {
      // 删掉某一行时，先把整个 extraHeaders 置成 null 清空，再发真正的对象。
      // 依据 server/src/config.js#deepMerge：patch 里某键的值为 null 时直接替换（不递归合并），
      // 随后第二次写入的对象就会变成「只剩新键」，删除才真正生效。
      const removed = removedHeaderNames(saved.upstream?.extraHeaders, headers);
      if (removed.length) {
        const cleared = await api<{ ok?: boolean }>('/v1/admin/config', 'PUT', {
          upstream: { extraHeaders: null },
        });
        if (!cleared.ok || !cleared.data?.ok) {
          showResult(
            statusBox(
              'err',
              `没保存上：删掉的那几行请求头没清掉（${cleared.error || '代理没有回应'}），其它改动也没写进去，请重试。`,
            ),
          );
          return;
        }
      }

      const r = await api<{ ok?: boolean; config?: AdminConfig }>('/v1/admin/config', 'PUT', patch);

      if (!r.ok || !r.data?.ok) {
        showResult(
          statusBox(
            'err',
            removed.length
              ? `没保存上：${r.error || '代理没有回应'}。附加请求头已被清空但新内容没写进去，请再点一次保存。`
              : `没保存上：${r.error || '代理没有回应'}。`,
          ),
        );
        return;
      }

      applyConfig(r.data.config || saved);
      resultBox.replaceChildren();
      toast('已保存，下一句对话生效');
    } finally {
      setLoading(saveBtn, null);
    }
  };

  // ---- 事件 ----
  const editable: HTMLElement[] = [baseInput, modelInput, keyInput, headersArea];
  for (const spec of NUM_FIELDS) editable.push(numInputs[spec.key]);
  for (const node of editable) node.addEventListener('input', onEdit);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    void save();
  });
  testBtn.addEventListener('click', () => void runTest());
  discardBtn.addEventListener('click', () => {
    void (async () => {
      const sure = await modal({
        title: '放弃这些改动？',
        body: '表单会恢复成上次保存的内容，没保存的改动找不回来。',
        confirmLabel: '放弃修改',
        cancelLabel: '继续改',
        danger: true,
      });
      if (!sure) return;
      applyConfig(saved);
      resultBox.replaceChildren();
      toast('已恢复到上次保存的内容');
    })();
  });

  applyConfig(saved);
  const upstreamsCard = renderUpstreamsPanel(() => void renderModel(host));
  body.replaceChildren(upstreamsCard, dirtyNote, panel);
}
