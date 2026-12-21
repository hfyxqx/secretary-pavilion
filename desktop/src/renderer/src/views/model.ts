import { api, el } from '../shared.js';
import { advanced, button, card, field, modal, note, pageHeader, setLoading, skeleton, toast } from '../ui.js';
import { errorState } from '../errors.js';
import { setDirtyProbe } from '../dirty.js';
import { refreshAll } from '../state.js';
import { renderUpstreamsPanel } from './upstreamsPanel.js';

interface AdminConfig {
  contextLimit?: number;
  maxRounds?: number;
  toolTimeoutMs?: number;
  unifyDebounceMs?: number;
  memoryRecallTopK?: number;
  pollWaitSec?: number;
  toolResultMaxChars?: number;
}

type NumKey = keyof AdminConfig;

const NUM_FIELDS: Array<{ key: NumKey; label: string; hint: string }> = [
  { key: 'contextLimit', label: '上下文预算（token 数）', hint: '一次请求最多带多少内容，实际按八成算，超出的旧消息就不再带上。' },
  { key: 'maxRounds', label: '最多工具轮数', hint: '一次回答里最多来回用几轮工具，超了就不再调工具。' },
  { key: 'toolTimeoutMs', label: '工具超时（毫秒）', hint: '单个工具最多等这么久。' },
  { key: 'unifyDebounceMs', label: '提示词重建延迟（毫秒）', hint: '核心文档改完后等这么久，再重新生成统一提示词。' },
  { key: 'memoryRecallTopK', label: '召回条数', hint: '每轮回忆最多取几条相关记忆。' },
  { key: 'pollWaitSec', label: '长轮询等待（秒）', hint: '设备来取任务时最多挂多久再回。' },
  { key: 'toolResultMaxChars', label: '工具结果截断（字符）', hint: '工具返回的内容超过这个长度就截断。' },
];

export async function renderModel(host: HTMLElement): Promise<void> {
  const root = el('div');
  const testBenchBtn = button('试一句', 'ghost', () => {
    window.dispatchEvent(new CustomEvent('secretary-pavilion:open-testbench'));
  });
  root.appendChild(pageHeader('模型', 'TA用哪个模型、连不连得上', [testBenchBtn]));
  const body = el('div');
  body.appendChild(skeleton('detail', 4));
  root.appendChild(body);
  host.replaceChildren(root);

  const res = await api<{ config?: AdminConfig }>('/v1/admin/config');
  if (!root.isConnected) return;
  if (!res.ok || !res.data?.config) {
    body.replaceChildren(errorState(res, () => void renderModel(host)));
    return;
  }

  // ---- 模型服务（默认主 / 备用多上游）----
  const upstreamPanel = renderUpstreamsPanel(() => void refreshAll());

  // ---- 高级参数 ----
  const numInputs = {} as Record<NumKey, HTMLInputElement>;
  const numFields = {} as Record<NumKey, ReturnType<typeof field>>;
  const adv = advanced('高级参数（上下文、轮数、超时等）');
  adv.root.style.marginTop = '16px';
  adv.root.style.marginBottom = '0';
  const numCard = card();
  adv.body.appendChild(numCard);
  numCard.style.boxShadow = 'none';
  numCard.appendChild(note('一般不用改；改大改小都会立刻影响下一句对话。不确定就保持默认。'));

  for (const spec of NUM_FIELDS) {
    const input = el('input', { type: 'number', min: '0', step: '1' }) as HTMLInputElement;
    const f = field(spec.label, input, { hint: spec.hint });
    numInputs[spec.key] = input;
    numFields[spec.key] = f;
    numCard.appendChild(f.root);
  }

  let baseline = '';
  const snapshot = (): string =>
    JSON.stringify(NUM_FIELDS.map((spec) => [spec.key, numInputs[spec.key].value.trim()]));
  const dirtyNote = el('span', { class: 'note warn' }, '有改动还没保存。');
  const saveBtn = button('保存高级参数', 'primary');
  const discardBtn = button('放弃修改', 'ghost');
  saveBtn.type = 'submit';
  discardBtn.type = 'button';
  const actions = el('div', { class: 'row', style: 'margin-top:12px;gap:8px;align-items:center' });
  actions.append(discardBtn, saveBtn, dirtyNote);
  numCard.appendChild(actions);

  const numbersDirty = (): boolean => snapshot() !== baseline;
  const syncNumbersDirty = (): void => {
    const d = numbersDirty();
    dirtyNote.style.display = d ? '' : 'none';
    discardBtn.disabled = !d;
  };

  const applyNumbers = (cfg: AdminConfig): void => {
    for (const spec of NUM_FIELDS) {
      const v = cfg[spec.key];
      numInputs[spec.key].value = typeof v === 'number' && Number.isFinite(v) ? String(v) : '';
      numFields[spec.key].setError('');
    }
    baseline = snapshot();
    syncNumbersDirty();
  };

  for (const spec of NUM_FIELDS) {
    numInputs[spec.key].addEventListener('input', () => {
      numFields[spec.key].clearError();
      syncNumbersDirty();
    });
  }

  const saveNumbers = async (): Promise<void> => {
    const patch: Partial<Record<NumKey, number>> = {};
    for (const spec of NUM_FIELDS) {
      const raw = numInputs[spec.key].value.trim();
      const value = Number(raw);
      if (!raw || !Number.isFinite(value) || value < 0) {
        numFields[spec.key].setError('填一个不小于 0 的数字。');
        numInputs[spec.key].focus();
        return;
      }
      patch[spec.key] = Math.round(value);
    }
    setLoading(saveBtn, '保存中…');
    try {
      const r = await api<{ ok?: boolean; config?: AdminConfig }>('/v1/admin/config', 'PUT', patch);
      if (!r.ok || !r.data?.ok) {
        toast(r.error || '没保存上，请重试', { error: true });
        return;
      }
      applyNumbers(r.data.config || patch);
      toast('高级参数已保存，下一句对话生效');
    } finally {
      setLoading(saveBtn, null);
    }
  };

  const form = el('form');
  form.appendChild(adv.root);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    void saveNumbers();
  });
  discardBtn.addEventListener('click', () => {
    if (!numbersDirty()) return;
    void (async () => {
      const sure = await modal({
        title: '放弃这些改动？',
        body: '高级参数会恢复成上次保存的内容，没保存的改动找不回来。',
        confirmLabel: '放弃修改',
        cancelLabel: '继续改',
        danger: true,
      });
      if (!sure) return;
      const fresh = await api<{ config?: AdminConfig }>('/v1/admin/config');
      if (fresh.ok && fresh.data?.config) applyNumbers(fresh.data.config);
      toast('已恢复到上次保存的内容');
    })();
  });

  body.replaceChildren(upstreamPanel.root, form);
  applyNumbers(res.data.config);

  // 离开本页时提醒未保存修改（模型服务列表 + 高级参数）
  setDirtyProbe(() => {
    if (!root.isConnected) return false;
    return upstreamPanel.isDirty() || numbersDirty();
  });
}
