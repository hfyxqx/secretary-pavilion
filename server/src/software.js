/** 从客户端系统提示词/UA 猜软件名（中文「运行在 X 中」、英文 You are X、UA 兜底）。 */
export function guessSoftware(userAgent, systemContents) {
  const content = (systemContents || []).join('\n');
  const ua = String(userAgent || '');
  if (/hermes/i.test(content) || /hermes/i.test(ua)) return 'Hermes';
  if (/deepseek[- ]harness/i.test(content) || /deepseek-harness|dsh-profile/i.test(ua)) return 'DSH Go';
  const zh = /运行在\s*([^\s，。,.!?；;：:]{1,30}?)\s*(?:中|里)/.exec(content);
  if (zh?.[1]) return zh[1].trim();
  const m = /You are ([\w .-]{2,40}?)(?:,| built|\s+by|\n|$)/i.exec(content);
  if (m?.[1]) {
    const name = m[1].trim().replace(/[.。]$/, '');
    if (!/^(an?\s+)?(helpful\s+)?(assistant|ai|chatbot|language model)$/i.test(name)) return name;
  }
  if (/operit/i.test(content) || /operit/i.test(ua)) return 'Operit';
  const uaName = ua.split(/[\s/]/)[0];
  if (uaName && !/^mozilla$/i.test(uaName) && !/^node$/i.test(uaName)) return uaName;
  return '';
}

/** 软件名 → 端 id 片段（Operit → operit，Claude Code → claude-code）；识别不出返回 ''。 */
export function endIdForSoftware(software) {
  const s = String(software || '').trim().toLowerCase();
  if (!s) return '';
  const slug = s
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '');
  if (!slug) return '';
  if (/^(a-helpful-assistant|helpful-assistant|assistant|ai|chatbot|language-model)$/.test(slug)) return '';
  return slug;
}
