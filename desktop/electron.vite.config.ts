import { defineConfig } from 'electron-vite';

export default defineConfig({
  main: {},
  preload: {},
  renderer: {
    // 默认 5173 和 5241–5340 段会被 Windows/Hyper-V 动态排除（bind 报 EACCES 起不来）；避开到高位固定端口
    server: {
      host: '127.0.0.1',
      port: 15173,
    },
  },
});
