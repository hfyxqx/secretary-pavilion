export function renderToolsNotes({ device, source, groups, date } = {}) {
  const label = source?.label || source?.app || '未知来源';
  const agent = source?.agent || 'main';
  const root = source?.folder || source?.root || '';
  const head = [
    `> 迁自 ${label} · ${agent} ・ 设备 ${device || '未知设备'}${root ? ` ・ 源目录 ${root}` : ''}${date ? ` ・ ${date}` : ''}`,
    '> 以下为从核心文档移出的工具路径、文件路径与软件专属规则（原文保留）。',
  ];
  const parts = [head.join('\n')];
  for (const group of groups || []) {
    const lines = (group.notes || []).map((n) => String(n.text ?? ''));
    if (!lines.length) continue;
    parts.push(`### ${group.file}\n${lines.join('\n')}`);
  }
  return `${parts.join('\n\n')}\n`;
}
