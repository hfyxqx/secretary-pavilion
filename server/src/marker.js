const MARKER_RE = /^\s*\[to:([A-Za-z0-9_-]+)\]/i;

export function createMarkerStripper() {
  let buf = '';
  let done = false;
  let target = null;

  return {
    get target() {
      return target;
    },
    // 输入一段 content 增量，返回可立即转发的文本（可能为空串）
    feed(text) {
      if (done) return text;
      buf += text;
      const head = buf.replace(/^\s+/, '');
      if (head.startsWith('[')) {
        const m = MARKER_RE.exec(buf);
        if (m) {
          target = m[1].toLowerCase();
          const rest = buf.slice(m[0].length).replace(/^\r?\n/, '');
          buf = '';
          done = true;
          return rest;
        }
        const close = buf.indexOf(']');
        const nl = buf.search(/\r?\n/);
        const tooLong = buf.length > 128;
        if ((close !== -1 && !MARKER_RE.test(buf.slice(0, close + 1))) || (nl !== -1 && nl < 64) || tooLong) {
          done = true;
          const rest = buf;
          buf = '';
          return rest;
        }
        return '';
      }
      if (head.length === 0) {
        if (buf.length > 8) {
          done = true;
          const rest = buf;
          buf = '';
          return rest;
        }
        return '';
      }
      done = true;
      const rest = buf;
      buf = '';
      return rest;
    },
    // 流结束时冲刷剩余缓冲
    flush() {
      if (done) return '';
      done = true;
      const rest = buf;
      buf = '';
      return rest;
    },
  };
}

export function parseMarker(fullText) {
  const m = MARKER_RE.exec(fullText || '');
  if (!m) return { target: null, content: fullText || '' };
  return {
    target: m[1].toLowerCase(),
    content: String(fullText).slice(m[0].length).replace(/^\r?\n/, ''),
  };
}

export function annotateSource(content, endId) {
  return `[[from:${endId}]] ${content ?? ''}`;
}
