import { modal } from './ui.js';

/**
 * 页面级的「有没有没保存的修改」登记处。
 *
 * 外壳 `go()` 在清空内容区之前先问一次：脏就弹一次危险确认，用户点「放弃修改」才导航。
 * 任何时刻只有一个探针——当前那一页的；换页时由 `go()` 清掉，新页面在渲染开头同步登记自己的。
 */

type Probe = () => boolean;

let probe: Probe | null = null;

/** 页面登记自己的探针；传 null 表示当前没有可丢弃的东西。 */
export function setDirtyProbe(next: Probe | null): void {
  probe = next;
}

/** 外壳用：导航前把上一页的探针清掉。 */
export function clearDirtyProbe(): void {
  probe = null;
}

/**
 * 现在有没有没保存的修改。
 * 探针自己负责判断「编辑器还在不在文档里」；探针抛错一律当干净——
 * 一个过期的探针绝不能拦住用户的导航。
 */
export function isDirty(): boolean {
  if (!probe) return false;
  try {
    return probe();
  } catch {
    return false;
  }
}

/**
 * 有没保存的修改就弹一次危险确认（取消默认聚焦）。
 * 干净时直接返回 true，不弹任何东西。
 */
export async function confirmDiscard(reason: string): Promise<boolean> {
  if (!isDirty()) return true;
  return modal({
    title: '放弃没保存的修改？',
    body: `还有没保存的修改，${reason}会把它们丢掉。`,
    confirmLabel: '放弃修改',
    cancelLabel: '继续编辑',
    danger: true,
  });
}
