import { el, esc } from './shared.js';

export interface TidyPolicyState {
  policy: 'assistant' | 'archive-30d' | 'legacy' | 'off';
  closeIdleHours: number;
  longIdleDays: number;
  archiveAfterDays: number;
  allowDelete: boolean;
}

export function readTidyPolicy(tidy: any): TidyPolicyState {
  const policy = ['assistant', 'archive-30d', 'legacy', 'off'].includes(String(tidy?.policy)) ? String(tidy.policy) : 'assistant';
  return {
    policy: policy as TidyPolicyState['policy'],
    closeIdleHours: Math.max(0.25, Number(tidy?.closeIdleHours) || 12),
    longIdleDays: Math.max(1, Number(tidy?.longIdleDays) || 7),
    archiveAfterDays: Math.max(1, Number(tidy?.archiveAfterDays) || 30),
    allowDelete: tidy?.allowDelete === true,
  };
}

const OPTIONS: Array<{ id: TidyPolicyState['policy']; title: string; desc: string }> = [
  {
    id: 'assistant',
    title: '助理型（默认）',
    desc: '聊完就收：普通一次性会话闲置几小时后在夜间整理时归档；连续多天续聊的长期会话放宽到几天；cron/subagent 当晚归档。永不自动删除，归档后仍可搜可恢复，续聊会自动回到活跃。',
  },
  {
    id: 'archive-30d',
    title: '项目型：普通会话闲置后归档',
    desc: '适合会挂起很久的项目型对话：闲置超过指定天数才导出到知识库并标记归档，不删除原文；固定会话和主会话始终不动。',
  },
  {
    id: 'legacy',
    title: '旧分档策略：按体量与闲置整理',
    desc: '沿用旧规则：小会话、中等会话、大会话按各自阈值归档；只有明确允许时才会自动删除。',
  },
  {
    id: 'off',
    title: '不自动处理会话',
    desc: '夜间「会话整理」任务不归档也不删除任何会话，完全由你手动管理。',
  },
];

export function renderTidyPolicyCard(tidy: any): { root: HTMLElement; get: () => TidyPolicyState } {
  let state = readTidyPolicy(tidy);
  const root = el('div', { class: 'card' });
  root.appendChild(el('h3', { style: 'margin-top:0' }, '会话整理策略'));
  root.appendChild(
    el(
      'div',
      { class: 'muted', style: 'font-size:13px;line-height:1.7;margin-bottom:10px' },
      '自动任务怎么处理旧会话由你决定。归档会导出 Markdown 并保留原文，可随时恢复；删除只会在你明确允许后发生。',
    ),
  );

  const extras: HTMLElement[] = [];
  const refresh = (): void => {
    for (const extra of extras) extra.style.display = extra.dataset.policy === state.policy ? '' : 'none';
  };

  for (const opt of OPTIONS) {
    const row = el('label', { class: 'policy-option' });
    const radio = el('input', { type: 'radio', name: 'tidy-policy' });
    radio.value = opt.id;
    radio.checked = state.policy === opt.id;
    radio.addEventListener('change', () => {
      if (radio.checked) {
        state.policy = opt.id;
        refresh();
      }
    });
    row.appendChild(radio);
    const body = el('div', { class: 'policy-option-body' });
    body.appendChild(el('div', { class: 'policy-option-title' }, esc(opt.title)));
    body.appendChild(el('div', { class: 'policy-option-desc' }, esc(opt.desc)));
    if (opt.id === 'assistant') {
      const extra = el('div', { class: 'policy-extra' });
      extra.dataset.policy = opt.id;
      extra.appendChild(el('span', {}, '普通会话闲置满 '));
      const closeHours = el('input', { type: 'number', min: '0.25', step: '0.25', style: 'width:72px;display:inline-block' });
      closeHours.value = String(state.closeIdleHours);
      closeHours.addEventListener('input', () => {
        state.closeIdleHours = Math.max(0.25, Number(closeHours.value) || 12);
      });
      extra.appendChild(closeHours);
      extra.appendChild(el('span', {}, ' 小时归档；连续多天的长期会话闲置满 '));
      const longDays = el('input', { type: 'number', min: '1', step: '1', style: 'width:72px;display:inline-block' });
      longDays.value = String(state.longIdleDays);
      longDays.addEventListener('input', () => {
        state.longIdleDays = Math.max(1, Number(longDays.value) || 7);
      });
      extra.appendChild(longDays);
      extra.appendChild(el('span', {}, ' 天归档'));
      extras.push(extra);
      body.appendChild(extra);
    }
    if (opt.id === 'archive-30d') {
      const extra = el('div', { class: 'policy-extra' });
      extra.dataset.policy = opt.id;
      extra.appendChild(el('span', {}, '闲置满 '));
      const days = el('input', { type: 'number', min: '1', step: '1', style: 'width:72px;display:inline-block' });
      days.value = String(state.archiveAfterDays);
      days.addEventListener('input', () => {
        state.archiveAfterDays = Math.max(1, Number(days.value) || 30);
      });
      extra.appendChild(days);
      extra.appendChild(el('span', {}, ' 天后归档'));
      extras.push(extra);
      body.appendChild(extra);
    }
    if (opt.id === 'legacy') {
      const extra = el('div', { class: 'policy-extra' });
      extra.dataset.policy = opt.id;
      const check = el('input', { type: 'checkbox' });
      check.checked = state.allowDelete;
      check.addEventListener('change', () => {
        state.allowDelete = check.checked;
      });
      extra.appendChild(check);
      extra.appendChild(el('span', {}, ' 允许自动删除长期不用的小会话（不勾选时删除档改为归档）'));
      extras.push(extra);
      body.appendChild(extra);
    }
    row.appendChild(body);
    root.appendChild(row);
  }
  root.appendChild(
    el(
      'div',
      { class: 'muted', style: 'font-size:11.5px;margin-top:8px;line-height:1.65' },
      '固定会话、主会话与 protectedSessionKeys 始终跳过，不受以上策略影响。',
    ),
  );
  refresh();
  return { root, get: () => ({ ...state }) };
}
