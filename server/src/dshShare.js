// DSH Go「分享配置」：按官方 share_codec 生成 profile 分享码、.dshgo 文件与 dshgo:// 深链。
// 注意：DSH Go 的分享会剥离密钥；导入后仍需在渠道里补填 API Key。
import crypto from 'node:crypto';
import { deflateRawSync } from 'node:zlib';

const PROVIDER_ROUTE = 'custom-secretary-pavilion';
const KEY_REF = 'CUSTOM_SECRETARY_PAVILION_API_KEY';
const SHARE_FORMAT_VERSION = 1;

function cleanBaseUrl(raw) {
  const text = String(raw || '').trim().replace(/\/+$/, '');
  if (!text) throw new Error('baseUrl 不能为空');
  let u;
  try {
    u = new URL(text);
  } catch {
    throw new Error(`baseUrl 不是合法地址: ${raw}`);
  }
  if (!/^https?:$/.test(u.protocol) || !u.host) throw new Error(`baseUrl 不是合法地址: ${raw}`);
  return text;
}

export function encodeShareCode(payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const deflated = deflateRawSync(body, { level: 9 });
  const data = deflated.toString('base64url');
  const sum = crypto.createHash('sha256').update(body).digest().subarray(0, 6).toString('base64url');
  return `${data}.${sum}`;
}

export function buildDshProfileShare({
  baseUrl,
  model = 'secretary-pavilion',
  name = '秘书阁连接',
  providerName = '秘书阁',
  now = new Date(),
} = {}) {
  const endpoint = cleanBaseUrl(baseUrl);
  const modelId = String(model || 'secretary-pavilion').trim() || 'secretary-pavilion';
  const providerLabel = String(providerName || '秘书阁').trim() || '秘书阁';
  const profileName = String(name || '秘书阁连接').trim() || '秘书阁连接';
  const payload = {
    v: SHARE_FORMAT_VERSION,
    kind: 'profile',
    name: profileName,
    created: (now instanceof Date ? now : new Date(now)).toISOString(),
    settings: {
      'llm-pi-ai': {
        providers: {
          [PROVIDER_ROUTE]: {
            displayName: providerLabel,
            api: 'openai-completions',
            baseURL: endpoint,
            apiKeyEnv: KEY_REF,
            models: [{ id: modelId, name: providerLabel }],
          },
        },
      },
    },
  };
  const code = encodeShareCode(payload);
  const envelope = {
    dshgo: SHARE_FORMAT_VERSION,
    kind: 'profile',
    name: profileName,
    code,
  };
  const filename = `sp-dsh-${PROVIDER_ROUTE.replace(/^custom-/, '')}.dshgo`;
  return {
    ok: true,
    providerRoute: PROVIDER_ROUTE,
    keyRef: KEY_REF,
    providerName: providerLabel,
    model: modelId,
    baseUrl: endpoint,
    code,
    file: `${JSON.stringify(envelope, null, 2)}\n`,
    filename,
    link: `dshgo://share/profile?p=${code}`,
  };
}
