import { defineConfig } from 'vite';
import plugin from '@vitejs/plugin-react';

// 前端与后端同域同端口：
//   - 生产：vite build 产出 frontend/dist，由主服务在 :8790 直接托管（后端 SPA 回退）。
//   - 开发：Vite dev server（:5174），把后端前缀代理到 :8790，开发期同样同源、无 CORS。
export default defineConfig({
  plugins: [plugin()],
  base: '/',
  server: {
    port: 5174,
    proxy: {
      '/api': { target: 'http://127.0.0.1:8790', changeOrigin: true },
      '/internal': { target: 'http://127.0.0.1:8790', changeOrigin: true },
      '/mcp': { target: 'http://127.0.0.1:8790', changeOrigin: true },
      '/health': { target: 'http://127.0.0.1:8790', changeOrigin: true },
    },
  },
  optimizeDeps: {
    include: ['react', 'react-dom', '@douyinfe/semi-ui', '@douyinfe/semi-icons', '@douyinfe/semi-foundation'],
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    chunkSizeWarningLimit: 2000,
    rolldownOptions: {
      checks: { eval: false, moduleLevelDirective: false, pluginTimings: false },
    },
  },
});
