// 内置嵌入 worker：独立子进程按需加载 ONNX 小模型，stdin/stdout JSON 行协议。
// 由 embedLocal.js 启动；父进程空闲时可杀掉本进程以释放全部内存。
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const argOf = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? String(args[i + 1] || '') : '';
};
const runtimeDir = argOf('--runtime');
const modelDir = argOf('--model-dir');
const entry = path.join(runtimeDir, 'node_modules', '@huggingface', 'transformers', 'dist', 'transformers.node.mjs');

// 保持 stdout 只输出协议 JSON；库里的 console.log 一律改到 stderr
console.log = (...a) => process.stderr.write(`${a.join(' ')}\n`);
console.info = console.log;

let extractor = null;
async function ensureExtractor() {
  if (extractor) return extractor;
  const mod = await import(pathToFileURL(entry).href);
  extractor = await mod.pipeline('feature-extraction', modelDir, { dtype: 'q8', local_files_only: true });
  return extractor;
}

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let chain = Promise.resolve();
rl.on('line', (line) => {
  const text = String(line || '').trim();
  if (!text) return;
  chain = chain
    .then(async () => {
      let req;
      try {
        req = JSON.parse(text);
      } catch {
        return;
      }
      const id = req?.id;
      try {
        const texts = Array.isArray(req?.texts) ? req.texts.map((t) => String(t ?? '')) : [];
        if (!texts.length) {
          send({ id, ok: true, vectors: [], dims: 0 });
          return;
        }
        const ex = await ensureExtractor();
        const out = await ex(texts, { pooling: 'cls', normalize: true, truncation: true, max_length: 512 });
        const dims = Number(out.dims[out.dims.length - 1]) || 0;
        const count = Number(out.dims[0]) || 0;
        const data = out.data;
        const vectors = [];
        for (let i = 0; i < count; i += 1) {
          const row = data.subarray(i * dims, (i + 1) * dims);
          vectors.push(Array.from(row, (v) => Number(Number(v).toFixed(7))));
        }
        send({ id, ok: true, vectors, dims });
      } catch (e) {
        send({ id, ok: false, error: String(e?.message || e) });
      }
    })
    .catch(() => {});
});

process.stdin.on('end', () => process.exit(0));
