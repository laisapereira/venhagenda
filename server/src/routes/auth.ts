import { Router } from 'express'
import jwt from 'jsonwebtoken'
import bcrypt from 'bcrypt'
import { pool } from '../db.js'
import { createHmac, randomInt, timingSafeEqual } from 'node:crypto'
import { requireAuth } from '../middleware/auth.js'
import { sendText } from '../lib/whatsapp.js'

export const authRouter = Router()

const JWT_SECRET  = process.env.JWT_SECRET ?? 'dev-secret-change-in-production'
const SALT_ROUNDS = 12

function makeToken(email: string, tenant_id: number, tenant_slug: string) {
  return jwt.sign({ email, role: 'admin', tenant_id, tenant_slug }, JWT_SECRET, { expiresIn: '7d' })
}

// GET /api/auth/status — verifica se existe algum admin (para redirecionar ao /setup)
authRouter.get('/status', async (_req, res) => {
  const { rows } = await pool.query('SELECT COUNT(*) FROM users')
  res.json({ setup: Number(rows[0].count) === 0 })
})

// POST /api/auth/setup — cria novo estúdio + primeiro admin
authRouter.post('/setup', async (req, res) => {
  const { email, password, studio_name, slug } = req.body as {
    email: string; password: string; studio_name: string; slug: string
  }

  if (!email || !password || !studio_name || !slug) {
    res.status(400).json({ error: 'email, password, studio_name e slug são obrigatórios.' }); return
  }
  if (password.length < 6) {
    res.status(400).json({ error: 'Senha deve ter ao menos 6 caracteres.' }); return
  }
  if (!/^[a-z0-9-]+$/.test(slug)) {
    res.status(400).json({ error: 'Slug deve conter apenas letras minúsculas, números e hífens.' }); return
  }

  const slugExists = await pool.query('SELECT 1 FROM tenants WHERE slug = $1', [slug])
  if (slugExists.rows.length > 0) {
    res.status(409).json({ error: 'Esse slug já está em uso. Escolha outro.' }); return
  }

  const emailExists = await pool.query('SELECT 1 FROM users WHERE email = $1', [email.toLowerCase().trim()])
  if (emailExists.rows.length > 0) {
    res.status(409).json({ error: 'Esse e-mail já está cadastrado.' }); return
  }

  const password_hash = await bcrypt.hash(password, SALT_ROUNDS)

  const { rows: tenantRows } = await pool.query(
    'INSERT INTO tenants (name, slug) VALUES ($1, $2) RETURNING id, slug',
    [studio_name, slug]
  )
  const tenant = tenantRows[0]

  await pool.query(
    'INSERT INTO users (email, password_hash, tenant_id) VALUES ($1, $2, $3)',
    [email.toLowerCase().trim(), password_hash, tenant.id]
  )

  // work_days/work_start/work_end nascem dos DEFAULTs da tabela tenants

  await pool.query(
    `INSERT INTO services (tenant_id, name, duration, price, color, emoji, slug) VALUES
      ($1, 'Esmaltação Completa', 90,  40.00, '#A0522D', '💅', 'esmaltacao'),
      ($1, 'Pé Normal',          40,  25.00, '#8B4513', '🦶', 'pe-normal'),
      ($1, 'Mão Normal',         45,  20.00, '#C4956A', '✋', 'mao-normal'),
      ($1, 'Banho de Gel',       150, 80.00, '#6B3522', '✨', 'banho-gel'),
      ($1, 'Alongamento em Gel', 180, 120.00,'#3D1C0C', '💎', 'alongamento')
     ON CONFLICT DO NOTHING`,
    [tenant.id]
  )

  res.status(201).json({ token: makeToken(email, tenant.id, tenant.slug) })
})

// POST /api/auth/login
authRouter.post('/login', async (req, res) => {
  const { email, password } = req.body as { email: string; password: string }

  if (!email || !password) { res.status(400).json({ error: 'E-mail e senha são obrigatórios.' }); return }

  const { rows } = await pool.query(
    `SELECT a.*, s.slug AS tenant_slug
     FROM users a JOIN tenants s ON s.id = a.tenant_id
     WHERE a.email = $1`,
    [email.toLowerCase().trim()]
  )
  if (!rows[0] || !await bcrypt.compare(password, rows[0].password_hash)) {
    res.status(401).json({ error: 'E-mail ou senha incorretos.' }); return
  }

  res.json({ token: makeToken(rows[0].email, rows[0].tenant_id, rows[0].tenant_slug) })
})

// ── Esqueci minha senha ──────────────────────────────────────
// Código de 6 dígitos no WhatsApp de avisos do estúdio (tenants.notification_phone).
// Sai pelo número central e não é gravado em `messages` (o código não fica no banco).
const RESET_TTL_MIN      = 15
const RESET_MAX_ATTEMPTS = 5
const RESET_COOLDOWN_SEC = 60

function resetHash(userId: number, code: string) {
  return createHmac('sha256', JWT_SECRET).update(`${userId}:${code}`).digest('hex')
}

const FORGOT_MSG = 'Se esse e-mail tiver um estúdio com WhatsApp de avisos cadastrado, enviamos um código pra lá.'

// POST /api/auth/forgot-password { email } — sempre 200 (não revela se o e-mail existe)
authRouter.post('/forgot-password', async (req, res) => {
  const email = String(req.body?.email ?? '').toLowerCase().trim()
  if (!email) { res.status(400).json({ error: 'Informe o e-mail.' }); return }

  try {
    const { rows } = await pool.query(
      `SELECT u.id, u.reset_expires_at, t.name, t.notification_phone
         FROM users u JOIN tenants t ON t.id = u.tenant_id
        WHERE u.email = $1`, [email])
    const user = rows[0]
    if (!user?.notification_phone) {
      if (user) console.warn(`[auth] reset pedido para ${email}, mas o estúdio não tem notification_phone`)
      res.json({ message: FORGOT_MSG }); return
    }

    // Anti-spam: um código por minuto (o anterior continua valendo)
    const sentAt = user.reset_expires_at
      ? new Date(user.reset_expires_at).getTime() - RESET_TTL_MIN * 60_000 : 0
    if (Date.now() - sentAt < RESET_COOLDOWN_SEC * 1000) { res.json({ message: FORGOT_MSG }); return }

    const code = String(randomInt(0, 1_000_000)).padStart(6, '0')
    await pool.query(
      `UPDATE users SET reset_code_hash = $1, reset_attempts = 0,
              reset_expires_at = NOW() + make_interval(mins => $2) WHERE id = $3`,
      [resetHash(user.id, code), RESET_TTL_MIN, user.id])

    await sendText(user.notification_phone,
      `🔐 *venhagenda* — código pra redefinir a senha do painel (${user.name}):\n\n*${code}*\n\n` +
      `Vale por ${RESET_TTL_MIN} minutos. Se não foi você que pediu, é só ignorar.`)
    res.json({ message: FORGOT_MSG })
  } catch (err) {
    console.error('[auth] forgot-password:', err)
    res.json({ message: FORGOT_MSG })
  }
})

// POST /api/auth/reset-password { email, code, newPassword } → { token } (já entra no painel)
authRouter.post('/reset-password', async (req, res) => {
  const email       = String(req.body?.email ?? '').toLowerCase().trim()
  const code        = String(req.body?.code ?? '').replace(/\D/g, '')
  const newPassword = String(req.body?.newPassword ?? '')
  const INVALID     = 'Código inválido ou vencido. Peça um novo.'

  if (!email || code.length !== 6) { res.status(400).json({ error: 'Informe o e-mail e o código de 6 dígitos.' }); return }
  if (newPassword.length < 6) { res.status(400).json({ error: 'Nova senha deve ter ao menos 6 caracteres.' }); return }

  const { rows } = await pool.query(
    `SELECT u.id, u.email, u.tenant_id, u.reset_code_hash, u.reset_attempts,
            u.reset_expires_at > NOW() AS valid, t.slug
       FROM users u JOIN tenants t ON t.id = u.tenant_id WHERE u.email = $1`, [email])
  const user = rows[0]
  if (!user?.reset_code_hash || !user.valid || user.reset_attempts >= RESET_MAX_ATTEMPTS) {
    res.status(400).json({ error: INVALID }); return
  }

  const expected = Buffer.from(user.reset_code_hash, 'hex')
  const got      = Buffer.from(resetHash(user.id, code), 'hex')
  if (!timingSafeEqual(expected, got)) {
    await pool.query('UPDATE users SET reset_attempts = reset_attempts + 1 WHERE id = $1', [user.id])
    const left = RESET_MAX_ATTEMPTS - user.reset_attempts - 1
    res.status(400).json({ error: left > 0 ? `Código incorreto. Restam ${left} tentativa(s).` : INVALID }); return
  }

  const password_hash = await bcrypt.hash(newPassword, SALT_ROUNDS)
  await pool.query(
    `UPDATE users SET password_hash = $1, reset_code_hash = NULL, reset_expires_at = NULL, reset_attempts = 0
      WHERE id = $2`, [password_hash, user.id])
  res.json({ token: makeToken(user.email, user.tenant_id, user.slug) })
})

// POST /api/auth/change-password
authRouter.post('/change-password', requireAuth, async (req, res) => {
  const { currentPassword, newPassword } = req.body as { currentPassword: string; newPassword: string }
  const email = req.admin!.email

  if (!newPassword || newPassword.length < 6) {
    res.status(400).json({ error: 'Nova senha deve ter ao menos 6 caracteres.' }); return
  }

  const { rows } = await pool.query('SELECT * FROM users WHERE email = $1', [email])
  if (!rows[0]) { res.status(404).json({ error: 'Admin não encontrado.' }); return }

  if (!await bcrypt.compare(currentPassword, rows[0].password_hash)) {
    res.status(401).json({ error: 'Senha atual incorreta.' }); return
  }

  const password_hash = await bcrypt.hash(newPassword, SALT_ROUNDS)
  await pool.query('UPDATE users SET password_hash = $1 WHERE email = $2', [password_hash, email])
  res.status(204).send()
})
