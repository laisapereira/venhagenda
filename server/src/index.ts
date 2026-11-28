import 'dotenv/config'
import { startScheduledNotifs } from './lib/scheduledNotifs.js'

// ── Validações de startup ─────────────────────────────────────
if (!process.env.JWT_SECRET) {
  console.error('[FATAL] JWT_SECRET não está definido. Defina a variável de ambiente antes de iniciar.')
  process.exit(1)
}

const { app } = await import('./app.js')

const PORT = process.env.API_PORT ?? 3001
app.listen(PORT, () => {
  console.log(`[API] http://localhost:${PORT}`)
  if (process.env.DISABLE_CRON !== '1') startScheduledNotifs()
})
