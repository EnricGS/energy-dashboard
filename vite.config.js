import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  build: {
    chunkSizeWarningLimit: 700,   // Recharts és gran (~570 kB); suprimim l'avís
  },
  server: {
    proxy: {
      // Proxy PVPC → evita CORS des de localhost
      '/api/pvpc': {
        target: 'https://apidatos.ree.es',   // API oficial REE (no requereix token)
        changeOrigin: true,
        rewrite: path => path.replace(/^\/api\/pvpc/, ''),
      },
      // Proxy Solar → evita CORS des de localhost
      // Open-Meteo: gratuït, sense token, sense límit de peticions
      '/api/solar': {
        target: 'https://api.open-meteo.com',
        changeOrigin: true,
        rewrite: path => path.replace(/^\/api\/solar/, ''),
      },
    },
  },
})
