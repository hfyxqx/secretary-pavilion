// 工具循环熔断：相同调用复用上次结果；连续同工具/重复结果及时停止，避免 echo 空转
import crypto from 'node:crypto';

function stableValue(v) {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(stableValue);
  const out = {};
  for (const k of Object.keys(v).sort()) out[k] = stableValue(v[k]);
  return out;
}

function argsKey(raw) {
  try {
    return JSON.stringify(stableValue(JSON.parse(String(raw || '{}'))));
  } catch {
    return String(raw || '');
  }
}

function resultHash(result) {
  try {
    return crypto.createHash('sha256').update(JSON.stringify(result ?? null)).digest('hex');
  } catch {
    return '';
  }
}

export function createLoopGuard({ maxSameTool = 6, maxSameResult = 3, maxExactRepeats = 2 } = {}) {
  const exact = new Map(); // signature -> result
  const exactRepeat = new Map(); // signature -> count
  let streak = { name: '', sig: '', count: 0, resultHash: '', sameResult: 0 };

  return {
    /** 完全相同的「工具+参数」之前执行过：返回上次结果（第 3 次起建议直接熔断）。 */
    checkExact(name, rawArgs) {
      const sig = `${name}|${argsKey(rawArgs)}`;
      if (!exact.has(sig)) return null;
      const count = (exactRepeat.get(sig) || 0) + 1;
      exactRepeat.set(sig, count);
      const result = exact.get(sig);
      if (count >= maxExactRepeats) {
        return { result, stop: true, reason: `重复调用 ${name}（相同参数）` };
      }
      return {
        result: result && typeof result === 'object' && !Array.isArray(result)
          ? { ...result, _cached: true, note: '相同调用已执行过，已复用上次结果，请基于结果继续，勿重复调用' }
          : result,
        stop: false,
      };
    },
    /** 在真正执行前判断：同一工具连续无进展调用是否已达阈值。 */
    wouldStop(name) {
      return streak.name === name && streak.count >= maxSameTool;
    },
    /** 记录一次真实执行结果，返回是否需要熔断。参数和结果都在变视为有进展，重置计数。 */
    record(name, rawArgs, result) {
      const sig = `${name}|${argsKey(rawArgs)}`;
      if (!exact.has(sig)) exact.set(sig, result);
      const h = resultHash(result);
      const sameTool = streak.name === name;
      const sameArgs = sameTool && streak.sig === sig;
      const sameResult = sameTool && Boolean(h) && h === streak.resultHash;
      if (sameTool && (sameArgs || sameResult)) {
        streak.count += 1;
        streak.sameResult = sameResult ? streak.sameResult + 1 : 1;
      } else {
        streak = { name, sig, count: 1, resultHash: h, sameResult: 1 };
      }
      streak.name = name;
      streak.sig = sig;
      streak.resultHash = h;
      if (streak.sameResult >= maxSameResult && streak.count >= maxSameResult) {
        return { stop: true, reason: `${name} 连续 ${streak.sameResult} 次返回相同结果` };
      }
      if (streak.count >= maxSameTool) return { stop: true, reason: `连续 ${streak.count} 次调用 ${name} 未取得新进展` };
      return { stop: false };
    },
  };
}
