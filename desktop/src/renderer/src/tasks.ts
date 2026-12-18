/** 夜间回路的 7 项任务元信息与结果摘要（概览页与夜间回路页共用）。 */

export interface TaskMeta {
  key: string;
  label: string;
  when: string;
  action: string;
  desc: string;
}

export const TASKS: TaskMeta[] = [
  { key: 'events', label: '事件消费', when: '每 15 分钟', action: '立即消费', desc: '把知识库事件流处理完，失败的进死信。' },
  { key: 'tidy', label: '会话整理', when: '每天 23:00', action: '立即整理', desc: '按「会话整理策略」归档闲置会话。' },
  { key: 'knowledge', label: '知识库维护', when: '每天 23:15', action: '立即维护', desc: '补漏、双向对齐、注册表自愈、索引清理与主题派生。' },
  { key: 'dream', label: '梦境整理', when: '每天 23:30', action: '立即整理', desc: '从近两天对话里提炼值得长期记住的事。' },
  { key: 'health', label: '健康巡检', when: '每天 08:30', action: '立即巡检', desc: '只读检查并生成报告，不改任何内容。' },
  { key: 'profile', label: '画像回顾', when: '每周日 22:00', action: '立即回顾', desc: '回顾你的偏好并更新用户画像。' },
  { key: 'backup', label: '备份', when: '每 3 天', action: '立即备份', desc: '备份状态库与知识库，并保留最近几份。' },
];

export function taskMeta(key: string): TaskMeta {
  return TASKS.find((t) => t.key === key) || { key, label: key, when: '', action: '立即执行', desc: '' };
}

/** 服务端把结果 JSON.stringify 存进 lastRuns[task].result（超长会截断成非法 JSON）。 */
export function parseRunResult(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = (raw as Record<string, unknown>).result;
  if (r && typeof r === 'object' && !Array.isArray(r)) return r as Record<string, unknown>;
  if (typeof r !== 'string' || !r.trim()) return null;
  try {
    const parsed = JSON.parse(r);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const SKIP_TEXT: Record<string, string> = {
  empty: '这次没什么可处理的',
  'no-candidates': '这次没有可晋级的条目',
  'db-unavailable': '状态库不可用，没跑成',
  running: '上一次还没跑完',
};

function arrLen(v: unknown): number {
  return Array.isArray(v) ? v.length : 0;
}

function clipText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 结果 → 一句人话；没有结构化结果时返回空串。 */
export function runSummary(rec: unknown): string {
  if (!rec || typeof rec !== 'object') return '';
  const r = rec as Record<string, unknown>;
  const res = parseRunResult(r);
  if (!res) return '';
  if (typeof res.skipped === 'string') return SKIP_TEXT[res.skipped] || '这次跳过了';
  if (typeof res.error === 'string' && res.error.trim()) return `没跑成：${clipText(res.error.trim(), 60)}`;

  if (Array.isArray(res.checks)) {
    const checks = res.checks as Array<{ ok?: boolean }>;
    const failed = checks.filter((c) => c && c.ok === false).length;
    if (res.ok === false || failed > 0) return `巡检发现 ${failed || 1} 项问题`;
    return `巡检全部通过（${checks.length} 项）`;
  }

  const parts: string[] = [];
  const num = (key: string) => {
    const n = Number(res[key]);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  if (num('processed')) parts.push(`处理了 ${num('processed')} 条`);
  if (num('failed')) parts.push(`${num('failed')} 条失败`);
  if (arrLen(res.archived)) parts.push(`归档 ${arrLen(res.archived)} 个会话`);
  if (arrLen(res.deleted)) parts.push(`删除 ${arrLen(res.deleted)} 个会话`);
  if (num('promoted')) parts.push(`晋级 ${num('promoted')} 条`);
  if (res.ok !== undefined && res.ok !== null && arrLen(res.archived) === 0 && arrLen(res.deleted) === 0) {
    if (num('written')) parts.push(`写入 ${num('written')} 条`);
    else if (num('items')) parts.push(`看了 ${num('items')} 条`);
  }
  if (num('mdFiles')) parts.push(`备份 ${num('mdFiles')} 个文件`);
  if (res.steps && typeof res.steps === 'object') {
    const failedSteps = Array.isArray(res.failedSteps) ? res.failedSteps.length : 0;
    if (failedSteps) parts.push(`有 ${failedSteps} 步失败`);
    else if (res.ok === true && !parts.length) return '维护全部完成';
  }
  if (!parts.length && res.ok === false) {
    const failedSteps = Array.isArray(res.failedSteps) ? res.failedSteps.length : 0;
    return failedSteps ? `没跑成（${failedSteps} 步失败）` : '没跑成';
  }
  if (parts.length) return parts.join('，');
  if (typeof res.processed === 'number' && res.failed === 0) return '没有新事件';
  if (res.ok === true) return '跑完了';
  return '';
}

/** 上次运行时间：MM-DD HH:mm；date/startedHM 缺失时退回 at 时间戳。 */
export function runWhen(rec: unknown): string {
  if (!rec || typeof rec !== 'object') return '';
  const r = rec as Record<string, unknown>;
  const date = typeof r.date === 'string' ? r.date : '';
  const hm = typeof r.startedHM === 'string' ? r.startedHM : '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(date) && /^\d{1,2}:\d{2}$/.test(hm)) return `${date.slice(5)} ${hm}`;
  const at = Number(r.at);
  if (Number.isFinite(at) && at > 0) {
    const d = new Date(at);
    const p = (n: number): string => String(n).padStart(2, '0');
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }
  return '';
}

/** 概览「昨晚做了什么」的一句话：上次运行 + 结果摘要。 */
export function runText(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return '还没跑过';
  const when = runWhen(raw);
  const base = when ? `上次运行：${when}` : '上次运行的时间没记下来';
  const summary = runSummary(raw);
  return summary ? `${base} · ${summary}` : base;
}

/** 健康巡检结果里的检查项（取自 lastRuns.health.result）。 */
export function healthChecks(rec: unknown): Array<{ name: string; ok: boolean; detail: string }> | null {
  const res = parseRunResult(rec);
  if (!res || !Array.isArray(res.checks)) return null;
  return res.checks
    .filter((c) => c && typeof c === 'object')
    .map((c) => {
      const o = c as Record<string, unknown>;
      return { name: String(o.name || '检查项'), ok: o.ok !== false, detail: String(o.detail || '') };
    });
}
