import { defineConfig } from 'vite';

const apiPort = process.env.MONACODIFF_API_PORT ?? '5199';

export default defineConfig({
  server: {
    proxy: {
      '/api': `http://127.0.0.1:${apiPort}`,
    },
  },
  build: {
    chunkSizeWarningLimit: 4096,
  },
});
