import { Router } from 'express'
import { resolveTenant } from '../utils.js'
import { getTenantSettings, applyProviderPayment } from '../lib/booking.js'
import { getPayment, verifyWebhookSignature } from '../lib/mercadopago.js'

export const paymentsRouter = Router()

// POST /api/payments/mercadopago/webhook?tenant=SLUG
// Cada estúdio tem a própria conta MP; o slug na URL diz qual token usar.
//
// Segurança: o corpo do webhook NUNCA é a fonte da verdade. Usamos só o id
// e buscamos o pagamento na API do MP com o token do estúdio. Se o estúdio
// configurou a assinatura secreta, o header x-signature também é validado.
// Idempotente: o MP reenvia o mesmo aviso várias vezes (ver applyProviderPayment).
paymentsRouter.post('/mercadopago/webhook', async (req, res) => {
  const slug = String(req.query.tenant ?? '')
  const tenantId = slug ? await resolveTenant(slug) : null
  if (!tenantId) { res.status(404).json({ error: 'Estúdio não encontrado.' }); return }

  const type   = String(req.query.type ?? req.query.topic ?? req.body?.type ?? '')
  const dataId = String(req.query['data.id'] ?? req.query.id ?? req.body?.data?.id ?? '')
  if (type !== 'payment' || !dataId) { res.status(200).json({ ignored: true }); return }

  const settings = await getTenantSettings(tenantId)
  if (!settings?.mpToken) { res.status(200).json({ ignored: 'mp não conectado' }); return }

  if (settings.mpWebhookSecret) {
    const valid = verifyWebhookSignature({
      secret: settings.mpWebhookSecret,
      signatureHeader: req.header('x-signature'),
      requestId: req.header('x-request-id'),
      dataId,
    })
    if (!valid) { res.status(401).json({ error: 'Assinatura inválida.' }); return }
  }

  try {
    const mp = await getPayment(settings.mpToken, dataId)
    const outcome = await applyProviderPayment(tenantId, mp)
    console.info(`[payments] webhook ${slug} pagamento ${dataId} (${mp.status}) → ${outcome}`)
    res.status(200).json({ outcome })
  } catch (err) {
    // 5xx faz o Mercado Pago tentar de novo mais tarde
    console.error('[payments] webhook falhou:', err)
    res.status(500).json({ error: 'Falha ao processar.' })
  }
})
