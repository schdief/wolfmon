import { defineConfig } from 'vite';

export default defineConfig({
  root: 'src/web',
  server: {
    host: '0.0.0.0',
    proxy: { '/api': 'http://localhost:8787' }
  },
  build: {
    outDir: '../../dist',
    emptyOutDir: true
  }
});
