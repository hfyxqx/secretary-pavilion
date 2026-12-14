// Task 5 前的占位桩：规则从 rules/*.json 加载（Task 5 实装），当前返回空表。
export async function loadRules() {
  return [];
}

export function applyRulesToText(text) {
  return { text: String(text ?? ''), hits: [] };
}
