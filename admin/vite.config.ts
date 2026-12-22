import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Served by the gateway at /ui/ in production; `npm run dev -w admin` proxies the API.
export default defineConfig({
  base: '/ui/',
  plugins: [react()],
  server: { proxy: { '/admin': 'http://localhost:8080' } },
});
