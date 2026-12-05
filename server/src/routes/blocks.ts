import { Router } from 'express'
import { pool } from '../db.js'
import { requireAuth } from '../middleware/auth.js'

export const blocksRouter = Router()

// DATE vira Date no pg ("2026-12-30T00:00:00.000Z") e quebra a comparação de string do painel
const COLS = `id, tenant_id, start_date::TEXT AS start_date, end_date::TEXT AS end_date,
  start_time::TEXT AS start_time, end_time::TEXT AS end_time, reason`

blocksRouter.get('/', requireAuth, async (req, res) => {
  const { start, end } = req.query as Record<string, string>
  const { rows } = await pool.query(
    `SELECT ${COLS} FROM time_blocks
     WHERE tenant_id = $1
       AND ($2::DATE IS NULL OR end_date >= $2::DATE)
       AND ($3::DATE IS NULL OR start_date <= $3::DATE)
     ORDER BY start_date, start_time`,
    [req.admin!.tenant_id, start ?? null, end ?? null]
  )
  res.json({ blocks: rows })
})

blocksRouter.post('/', requireAuth, async (req, res) => {
  const { start_date, end_date, start_time, end_time, reason } = req.body as {
    start_date: string; end_date: string; start_time: string; end_time: string; reason: string
  }
  if (!start_date || !end_date || !start_time || !end_time) {
    res.status(400).json({ error: 'start_date, end_date, start_time e end_time são obrigatórios.' }); return
  }
  const { rows } = await pool.query(
    `INSERT INTO time_blocks (tenant_id, start_date, end_date, start_time, end_time, reason)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${COLS}`,
    [req.admin!.tenant_id, start_date, end_date, start_time, end_time, reason ?? 'Bloqueado']
  )
  res.status(201).json(rows[0])
})

// PATCH /api/blocks/:id — dona ajusta datas, horário ou motivo de um bloqueio
blocksRouter.patch('/:id', requireAuth, async (req, res) => {
  const { start_date, end_date, start_time, end_time, reason } = req.body as Record<string, string | undefined>
  const date = /^\d{4}-\d{2}-\d{2}$/, time = /^\d{2}:\d{2}(:\d{2})?$/
  if (!start_date || !end_date || !start_time || !end_time || !date.test(start_date) || !date.test(end_date)
      || !time.test(start_time) || !time.test(end_time)) {
    res.status(400).json({ error: 'start_date, end_date, start_time e end_time são obrigatórios.' }); return
  }
  if (end_date < start_date) { res.status(400).json({ error: 'A data final não pode ser antes da inicial.' }); return }
  if (end_time.slice(0, 5) <= start_time.slice(0, 5)) { res.status(400).json({ error: 'O horário final tem que ser depois do inicial.' }); return }
  const { rows } = await pool.query(
    `UPDATE time_blocks SET start_date = $3, end_date = $4, start_time = $5, end_time = $6, reason = $7
     WHERE id = $1 AND tenant_id = $2 RETURNING ${COLS}`,
    [req.params.id, req.admin!.tenant_id, start_date, end_date, start_time, end_time, (reason ?? '').trim() || 'Bloqueado'])
  if (!rows[0]) { res.status(404).json({ error: 'Bloqueio não encontrado.' }); return }
  res.json(rows[0])
})

blocksRouter.delete('/:id', requireAuth, async (req, res) => {
  await pool.query(
    'DELETE FROM time_blocks WHERE id = $1 AND tenant_id = $2',
    [req.params.id, req.admin!.tenant_id]
  )
  res.status(204).send()
})
