import { Router } from 'express'
import { pool } from '../db.js'
import { requireAuth } from '../middleware/auth.js'
import { decryptSecret, encryptSecret, maskSecret, secretsEnabled } from '../lib/secrets.js'

export const configRouter = Router()

const t5 = (t: string | null | undefined) => (t ? t.slice(0, 5) : null)

// GET /api/config?studio=SLUG — público (página de agendamento)
configRouter.get('/', async (req, res) => {
  const { studio } = req.query as Record<string, string>
  if (!studio) { res.status(400).json({ error: 'Parâmetro studio é obrigatório.' }); return }

  const { rows } = await pool.query(
    `SELECT name, slug, work_days, work_start::TEXT, work_end::TEXT, lunch_start::TEXT, lunch_end::TEXT,
            allow_reschedule, deposit_percent, payment_timeout_min, payment_mode,
            CASE WHEN payment_mode = 'pix_manual'
                 THEN pix_key IS NOT NULL AND pix_receiver_name IS NOT NULL
                 ELSE mp_access_token_enc IS NOT NULL END AS deposit_ready
     FROM tenants WHERE slug = $1`,
    [studio]
  )
  const t = rows[0]
  if (!t) { res.status(404).json({ error: 'Estúdio não encontrado.' }); return }

  res.json({
    studio_name:      t.name,
    studio_slug:      t.slug,
    work_days:        t.work_days.split(',').map(Number),
    work_start:       t5(t.work_start),
    work_end:         t5(t.work_end),
    lunch_start:      t5(t.lunch_start),
    lunch_end:        t5(t.lunch_end),
    allow_reschedule: t.allow_reschedule,
    // Sinal só é cobrado quando o meio de pagamento está configurado
    deposit_percent:  t.deposit_ready ? t.deposit_percent : 0,
    payment_mode:     t.payment_mode,
    payment_timeout_min: t.payment_timeout_min,
    // Número do bot: a página manda a cliente enviar o comprovante por lá (PIX manual)
    bot_whatsapp:     (process.env.BOT_WHATSAPP_NUMBER ?? '').replace(/\D/g, '') || null,
  })
})

// GET /api/config/me — admin (usa JWT)
configRouter.get('/me', requireAuth, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT name, slug, work_days, work_start::TEXT, work_end::TEXT, notification_phone,
            lunch_start::TEXT, lunch_end::TEXT, allow_reschedule, deposit_percent, payment_timeout_min,
            mp_access_token_enc, mp_webhook_secret_enc, broadcast_enabled, broadcast_note,
            payment_mode, pix_key, pix_receiver_name, pix_bank
     FROM tenants WHERE id = $1`,
    [req.admin!.tenant_id]
  )
  const t = rows[0]
  const apiBase = process.env.API_PUBLIC_URL
  // Link wa.me do número do bot com texto natural citando o estúdio: o bot
  // reconhece o estúdio pelo nome na mensagem (ver resolveBotTenant)
  const botNumber = (process.env.BOT_WHATSAPP_NUMBER ?? '').replace(/\D/g, '')
  const botLink = botNumber && t
    ? `https://wa.me/${botNumber}?text=${encodeURIComponent(`Oi! Quero agendar um horário com a ${t.name} 💅`)}`
    : null
  res.json({
    bot_whatsapp_link:   botLink,
    bot_greeting:        botLink && t
      ? `Oi! Obrigada pela mensagem 💅 Pra agendar, ver ou cancelar horário, fala com minha assistente: ${botLink}`
      : null,
    studio_name:         t?.name ?? '',
    studio_slug:         t?.slug ?? '',
    work_days:           (t?.work_days ?? '1,2,3,4,5').split(',').map(Number),
    work_start:          t5(t?.work_start) ?? '09:00',
    work_end:            t5(t?.work_end) ?? '18:00',
    notification_phone:  t?.notification_phone ?? '',
    lunch_start:         t5(t?.lunch_start),
    lunch_end:           t5(t?.lunch_end),
    allow_reschedule:    !!t?.allow_reschedule,
    deposit_percent:     t?.deposit_percent ?? 0,
    payment_timeout_min: t?.payment_timeout_min ?? 30,
    payment_mode:        t?.payment_mode ?? 'mercadopago',
    pix_key:             t?.pix_key ?? '',
    pix_receiver_name:   t?.pix_receiver_name ?? '',
    pix_bank:            t?.pix_bank ?? '',
    // Credenciais nunca voltam inteiras pro navegador
    mp_access_token:     maskSecret(decryptSecret(t?.mp_access_token_enc)),
    mp_webhook_secret:   maskSecret(decryptSecret(t?.mp_webhook_secret_enc)),
    mp_webhook_url:      apiBase && t ? `${apiBase}/api/payments/mercadopago/webhook?tenant=${t.slug}` : null,
    secrets_enabled:     secretsEnabled(),
    broadcast_enabled:   !!t?.broadcast_enabled,
    broadcast_note:      t?.broadcast_note ?? '',
  })
})

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/

// PATCH /api/config — admin. Campos ausentes ficam como estão.
// lunch_start/lunch_end = null remove o almoço; mp_* = '' desconecta.
configRouter.patch('/', requireAuth, async (req, res) => {
  const b = req.body as Record<string, unknown>
  const sets: string[] = []
  const params: unknown[] = []
  const set = (col: string, val: unknown, cast = '') => { params.push(val); sets.push(`${col} = $${params.length}${cast}`) }

  try {
    if (Array.isArray(b.work_days)) {
      const days = (b.work_days as unknown[]).map(Number).filter(d => d >= 1 && d <= 7)
      set('work_days', days.join(','))
    }
    for (const col of ['work_start', 'work_end'] as const) {
      if (b[col] != null) {
        if (!TIME_RE.test(String(b[col]))) { res.status(400).json({ error: `${col} inválido (HH:MM).` }); return }
        set(col, b[col], '::TIME')
      }
    }
    if (b.notification_phone != null) set('notification_phone', String(b.notification_phone).replace(/\D/g, ''))

    if ('lunch_start' in b || 'lunch_end' in b) {
      const ls = b.lunch_start ? String(b.lunch_start) : null
      const le = b.lunch_end ? String(b.lunch_end) : null
      if ((ls === null) !== (le === null)) { res.status(400).json({ error: 'Informe início e fim do almoço.' }); return }
      if (ls && le && (!TIME_RE.test(ls) || !TIME_RE.test(le) || ls >= le)) {
        res.status(400).json({ error: 'Horário de almoço inválido.' }); return
      }
      set('lunch_start', ls, '::TIME'); set('lunch_end', le, '::TIME')
    }

    if (b.allow_reschedule != null) set('allow_reschedule', !!b.allow_reschedule)
    if (b.deposit_percent != null) {
      const pct = Number(b.deposit_percent)
      if (!Number.isInteger(pct) || pct < 0 || pct > 100) { res.status(400).json({ error: 'Sinal deve ser de 0 a 100%.' }); return }
      set('deposit_percent', pct)
    }
    // Modo do sinal: Mercado Pago (automático) ou PIX manual (chave + comprovante)
    let mode = b.payment_mode != null ? String(b.payment_mode) : null
    if (mode != null) {
      if (mode !== 'mercadopago' && mode !== 'pix_manual') { res.status(400).json({ error: 'Modo de pagamento inválido.' }); return }
      set('payment_mode', mode)
    } else if (b.payment_timeout_min != null) {
      const { rows: cur } = await pool.query('SELECT payment_mode FROM tenants WHERE id = $1', [req.admin!.tenant_id])
      mode = cur[0]?.payment_mode ?? 'mercadopago'
    }
    if (b.pix_key != null) set('pix_key', String(b.pix_key).trim().slice(0, 140) || null)
    if (b.pix_receiver_name != null) set('pix_receiver_name', String(b.pix_receiver_name).trim().slice(0, 120) || null)
    if (b.pix_bank != null) set('pix_bank', String(b.pix_bank).trim().slice(0, 80) || null)
    if (b.payment_timeout_min != null) {
      const min = Number(b.payment_timeout_min)
      // Mercado Pago confirma sozinho (prazo curto); no manual depende de comprovante/dona
      const max = mode === 'pix_manual' ? 240 : 30
      if (!Number.isInteger(min) || min < 5 || min > max) { res.status(400).json({ error: `Prazo do sinal deve ser de 5 a ${max} minutos.` }); return }
      set('payment_timeout_min', min)
    }

    for (const [field, col] of [['mp_access_token', 'mp_access_token_enc'], ['mp_webhook_secret', 'mp_webhook_secret_enc']] as const) {
      if (b[field] == null) continue
      const val = String(b[field]).trim()
      if (val === '') { set(col, null); continue }
      if (!secretsEnabled()) { res.status(500).json({ error: 'Servidor sem SECRETS_KEY: não dá pra salvar credenciais com segurança.' }); return }
      set(col, encryptSecret(val))
    }

    if (b.broadcast_enabled != null) set('broadcast_enabled', !!b.broadcast_enabled)
    if (b.broadcast_note != null) set('broadcast_note', String(b.broadcast_note).slice(0, 500) || null)

    if (sets.length) {
      params.push(req.admin!.tenant_id)
      await pool.query(`UPDATE tenants SET ${sets.join(', ')} WHERE id = $${params.length}`, params)
    }
    res.status(204).send()
  } catch (err) {
    console.error('[config/patch]', err)
    res.status(500).json({ error: 'Erro ao salvar configurações.' })
  }
})
