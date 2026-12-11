import { estimateTokens } from '../util.js';

/**
 * 按 token 预算切块（默认 400/80），行边界对齐；startLine/endLine 从 1 计。
 */
export function chunkDocument(text, { chunkTokens = 400, overlapTokens = 80 } = {}) {
  const lines = String(text || '').split(/\r?\n/);
  const out = [];
  let buf = [];
  let tokens = 0;
  let startLine = 1;

  const flush = (endLine) => {
    if (!buf.length) return;
    const body = buf.join('\n').trim();
    if (body) out.push({ text: body, startLine, endLine });
    // 尾部重叠（按 token）
    const keep = [];
    let ot = 0;
    for (let i = buf.length - 1; i >= 0 && ot < overlapTokens; i -= 1) {
      keep.unshift(buf[i]);
      ot += estimateTokens(buf[i]);
    }
    buf = keep;
    tokens = ot;
    startLine = Math.max(1, endLine - keep.length + 1);
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const isHeading = /^#{1,3}\s/.test(line);
    if (isHeading && tokens > chunkTokens * 0.4) flush(i);
    buf.push(line);
    tokens += estimateTokens(line);
    if (tokens >= chunkTokens) flush(i + 1);
  }
  if (buf.length) {
    const body = buf.join('\n').trim();
    if (body && (out.length === 0 || body !== out[out.length - 1].text)) {
      out.push({ text: body, startLine, endLine: lines.length });
    }
  }
  return out;
}
