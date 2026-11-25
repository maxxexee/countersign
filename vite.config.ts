import { defineConfig, loadEnv } from 'vite'

export default defineConfig(({ mode }) => {
  // The app carries the same shared token the backend reads from .env. It is a
  // local secret, not authentication: anyone with the bundle has it.
  const env = loadEnv(mode, process.cwd(), '')
  return {
    define: {
      __CS_TOKEN__: JSON.stringify(env.API_TOKEN ?? ''),
    },
  }
})
