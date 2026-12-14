import { promises as fs } from 'node:fs';
import path from 'node:path';

export const READ_MAX_BYTES = 512 * 1024;

const NEVER_READ_NAME =
  /^(\.env.*|auth\.json|(openclaw|clawdbot|moltbot)\.json|config\.ya?ml|auth-profiles.*|.*\.(pem|key|p12|keychain|keychain-db|sqlite|db|db-wal|db-shm)$|.*(secret|token|credential|password).*)$/i;
const NEVER_READ_FOLDER =
  /^(credentials|devices|identity|sessions|vault|mcp-tokens|logs|sandboxes|codex-home|\.git|node_modules)$/i;

const SECRET_LINE =
  /(\b(passwords?|passwd|passcodes?|pins?|api ?keys?|secrets?|tokens?|private ?keys?|cookies?|credentials?|authorization)\b.*?(:|=|\bis\b)\s*\S)|\bbearer\s+\S/i;
const SECRET_SHAPE =
  /(sk-ant-[\w-]{8,}|sk-[\w-]{8,}|xox[abprse]-[\w-]{8,}|xapp-[\w-]{8,}|gh[opsu]_[\w]{8,}|github_pat_\w{8,}|AKIA[0-9A-Z]{12,}|AIza[\w-]{20,}|tvly-[\w-]{8,}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{5,})/;
const URL_QUERY = /([a-z][a-z0-9+.-]*:\/\/)([^\s?#"'`<>]*)\?[^\s#"'`<>]*/gi;
const PEM_START = /-----BEGIN [A-Z0-9 ]+-----/;
const PEM_END = /-----END [A-Z0-9 ]+-----/;
const MASK_LINE = '[line left out: it looked like it held a secret]';

export function refusalForPath(p) {
  const parts = String(p).split(/[\\/]+/).filter(Boolean);
  const name = parts[parts.length - 1] || '';
  for (const seg of parts.slice(0, -1)) {
    if (NEVER_READ_FOLDER.test(seg)) return 'it is in a folder that holds keys, logins or chat history';
  }
  if (NEVER_READ_FOLDER.test(name)) return 'it is in a folder that holds keys, logins or chat history';
  if (NEVER_READ_NAME.test(name)) return 'it may hold keys or logins; read only the filtered commands for it';
  return null;
}

// 驼峰/下划线先拆词再判密钥词，accessToken 与 DATABASE_PASSWORD 都跑不掉
function wordsOf(line) {
  return String(line).replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/_/g, ' ');
}

export function redactText(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const out = [];
  let leftOut = 0;
  let inPem = false;
  for (const line of lines) {
    if (inPem) {
      if (PEM_END.test(line)) inPem = false;
      continue;
    }
    if (PEM_START.test(line)) {
      inPem = true;
      leftOut += 1;
      out.push(MASK_LINE);
      continue;
    }
    // 先砍 URL query，再判整行密钥：MCP 地址保留"是什么服务"，只去掉 key
    const urlMasked = line.replace(URL_QUERY, '$1$2?…');
    const words = wordsOf(urlMasked);
    if (SECRET_LINE.test(urlMasked) || SECRET_SHAPE.test(urlMasked) || SECRET_LINE.test(words)) {
      leftOut += 1;
      out.push(MASK_LINE);
      continue;
    }
    out.push(urlMasked);
  }
  let masked = out.join('\n');
  if (leftOut > 0) masked += `\n(${leftOut} lines left out; each is marked ${MASK_LINE})`;
  return { text: masked, linesLeftOut: leftOut };
}

export async function readForImport(filePath) {
  const target = path.resolve(String(filePath));
  const real = await fs.realpath(target).catch(() => target);
  const refusal = refusalForPath(target) ?? refusalForPath(real);
  if (refusal) return { ok: false, reason: refusal };
  const st = await fs.stat(real).catch(() => null);
  if (!st || !st.isFile()) return { ok: false, reason: 'not a readable file' };
  if (st.size > READ_MAX_BYTES) return { ok: false, reason: `file larger than ${READ_MAX_BYTES} bytes` };
  const raw = await fs.readFile(real, 'utf8');
  const { text, linesLeftOut } = redactText(raw);
  return { ok: true, text, linesLeftOut, bytes: st.size };
}
