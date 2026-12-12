import { defineConfig, createLogger } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

const logger = createLogger()
const originalError = logger.error.bind(logger)
logger.error = (msg, options) => {
  if (
    typeof msg === 'string' &&
    msg.includes('http proxy error: /api/chat/live-updates') &&
    (options?.error?.code === 'ECONNRESET' || /ECONNRESET/.test(msg))
  ) {
    return
  }
  originalError(msg, options)
}

// https://vite.dev/config/
export default defineConfig({
  customLogger: logger,
  plugins: [react(), tailwindcss()],
  server: {
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3001',
        changeOrigin: true,
      },
    },
  },
})
