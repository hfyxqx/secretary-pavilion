// 上游模型提供商预设：向导与模型页共用同一份，避免两处漂移
export interface UpstreamPreset {
  label: string;
  baseUrl: string;
  model: string;
}

export const UPSTREAM_PRESETS: UpstreamPreset[] = [
  { label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { label: 'OpenCode Go', baseUrl: 'https://opencode.ai/zen/go/v1', model: '' },
  { label: '本机 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5' },
];
