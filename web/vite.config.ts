import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// 开发：`npm run dev` 时把 /api、/media 代理到本机 FastAPI（127.0.0.1:8780）。
// 生产：`npm run build` 产出 dist/，由 FastAPI 直接托管（同源，无需代理）。
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: false,
    proxy: {
      '/api': { target: 'http://127.0.0.1:8780', changeOrigin: false },
      '/media': { target: 'http://127.0.0.1:8780', changeOrigin: false },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    chunkSizeWarningLimit: 1200,
  },
})
