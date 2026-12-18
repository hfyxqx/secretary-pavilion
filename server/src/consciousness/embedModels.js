// 内置小模型（ONNX/Transformers.js）注册表：默认中文，英文可选装
import path from 'node:path';
import { existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '../../..');
export const EMBED_DIR = path.join(REPO_ROOT, 'tools', 'embed');
export const MODELS_DIR = path.join(EMBED_DIR, 'models');

const REQUIRED_FILES = [
  'config.json',
  'tokenizer.json',
  'tokenizer_config.json',
  'special_tokens_map.json',
  'vocab.txt',
  'onnx/model_quantized.onnx',
];

export const EMBED_MODELS = {
  zh: {
    key: 'zh',
    id: 'bge-small-zh-v1.5',
    label: '中文小模型（默认）',
    hint: '中文会话与笔记检索',
    source: 'Xenova/bge-small-zh-v1.5',
    dims: 512,
    approxMB: 24,
    files: REQUIRED_FILES,
  },
  en: {
    key: 'en',
    id: 'bge-small-en-v1.5',
    label: '英文小模型（选装）',
    hint: '英文资料 / 论文信息检索',
    source: 'Xenova/bge-small-en-v1.5',
    dims: 384,
    approxMB: 34,
    files: REQUIRED_FILES,
  },
};

export function embedModelList() {
  return Object.values(EMBED_MODELS);
}

export function defaultEmbedModel() {
  return EMBED_MODELS.zh;
}

export function resolveEmbedModel(name) {
  const s = String(name || '').trim().toLowerCase();
  if (!s) return null;
  for (const def of Object.values(EMBED_MODELS)) {
    if (s === def.key || s === def.id.toLowerCase()) return def;
  }
  return null;
}

export function modelDirOf(defOrName) {
  const def = typeof defOrName === 'string' ? resolveEmbedModel(defOrName) : defOrName;
  if (!def) return '';
  return path.join(MODELS_DIR, def.id);
}

export function isEmbedModelInstalled(defOrName) {
  const def = typeof defOrName === 'string' ? resolveEmbedModel(defOrName) : defOrName;
  if (!def) return false;
  const dir = path.join(MODELS_DIR, def.id);
  return def.files.every((rel) => {
    try {
      const st = statSync(path.join(dir, rel));
      return st.isFile() && st.size > 0;
    } catch {
      return false;
    }
  });
}

/** 粗略语言判别：中文字符占比 >= 12% 视为中文，否则英文；无字母时默认中文。 */
export function detectTextLang(text) {
  const s = String(text || '');
  let cjk = 0;
  let latin = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (
      (cp >= 0x4e00 && cp <= 0x9fff) ||
      (cp >= 0x3400 && cp <= 0x4dbf) ||
      (cp >= 0x3040 && cp <= 0x30ff) ||
      (cp >= 0xac00 && cp <= 0xd7af)
    ) {
      cjk += 1;
    } else if ((cp >= 65 && cp <= 90) || (cp >= 97 && cp <= 122)) {
      latin += 1;
    }
  }
  if (cjk === 0) return latin > 0 ? 'en' : 'zh';
  return cjk / (cjk + latin) >= 0.12 ? 'zh' : 'en';
}

/** 按语言选模型：目标语言模型已安装就优先用它，否则退回另一种已安装模型。 */
export function pickEmbedModelForLang(lang) {
  const want = lang === 'en' ? EMBED_MODELS.en : EMBED_MODELS.zh;
  if (isEmbedModelInstalled(want)) return want;
  const other = lang === 'en' ? EMBED_MODELS.zh : EMBED_MODELS.en;
  if (isEmbedModelInstalled(other)) return other;
  return null;
}

export function transformerEntryPath() {
  return path.join(EMBED_DIR, 'node_modules', '@huggingface', 'transformers', 'dist', 'transformers.node.mjs');
}

export function isEmbedRuntimeInstalled() {
  return existsSync(transformerEntryPath());
}
