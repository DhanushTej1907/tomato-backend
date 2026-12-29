import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { loadEnv } from 'vite';
import { defineConfig } from 'vitest/config';

export default defineConfig(({ command, mode }) => {
  // A release that calls "localhost" would only fail in the visitor's browser. Stop here instead.
  if (command === 'build' && !loadEnv(mode, import.meta.dirname).VITE_API_URL) {
    throw new Error('VITE_API_URL is missing. Copy web/.env.example to web/.env, or set it where the site is built.');
  }
  return {
    plugins: [react(), tailwindcss()],
    // The backend's CORS_ORIGINS lists exactly these two ports, so fail rather than pick another.
    server: { port: 5173, strictPort: true },
    preview: { port: 4173, strictPort: true },
    // The 3D file is large on purpose and loads after the page.
    build: { chunkSizeWarningLimit: 1200 },
    test: {
      environment: 'jsdom',
      include: ['test/**/*.test.tsx'],
      env: { VITE_API_URL: 'http://api.test' },
    },
  };
});
