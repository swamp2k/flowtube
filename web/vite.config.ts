import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:8484',
      '/playlist.m3u': 'http://127.0.0.1:8484',
      '/epg.xml': 'http://127.0.0.1:8484',
      '/discover.json': 'http://127.0.0.1:8484',
      '/lineup.json': 'http://127.0.0.1:8484',
      '/stream': 'http://127.0.0.1:8484',
    },
  },
});
