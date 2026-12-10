import { callUpstreamOnce } from '../upstream.js';

const EXTRACT_INSTRUCTION = [
  '你是记忆抽取器，不是对话助手。',
  '从给定的这一轮对话里抽取值得长期记住的信息（用户偏好、身份事实、重要决定、进行中的事项）。',
  '只输出 JSON 数组，元素为短句字符串；没有值得记的内容就输出 []。不要任何解释。',
].join('\n');

function parseJSONArray(text) {
  try {
    const m = /\[[\s\S]*\]/.exec(text);
    if (!m) return [];
    const arr = JSON.parse(m[0]);
    return Array.isArray(arr) ? arr.filter((x) => typeof x === 'string' && x.trim()) : [];
  } catch {
    return [];
  }
}

export async function extractMemories(userMsg, assistantMsg) {
  const transcript = `用户: ${String(userMsg).slice(0, 2000)}\n助手: ${String(assistantMsg).slice(0, 2000)}`;
  const text = await callUpstreamOnce(
    [
      { role: 'system', content: EXTRACT_INSTRUCTION },
      { role: 'user', content: transcript },
    ],
    { maxTokens: 400, timeoutMs: 30000 },
  );
  return parseJSONArray(text);
}
