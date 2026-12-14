const CJK_RE = /[\u2e80-\u9fff\uff00-\uffef\u3000-\u303f]/;

/** 与 server/src/util.js#estimateTokens 同量纲的粗估（CJK 1 token/字，其余 3.5 字符/ token）。 */
export function approxTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (CJK_RE.test(ch)) cjk += 1;
    else other += 1;
  }
  return cjk + Math.ceil(other / 3.5);
}
