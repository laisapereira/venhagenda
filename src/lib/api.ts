const BASE = '/api'

function token(): string | null {
  return localStorage.getItem('token')
}

async function req<T>(
  method: string,
  path: string,
  body?: unknown,
  auth = true
): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (auth) {
    const t = token()
    if (t) headers['Authorization'] = `Bearer ${t}`
  }
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }))
    throw new Error(err.error ?? res.statusText)
  }
  if (res.status === 204) return undefined as T
  return res.json()
}

export const api = {
  auth: {
    status: () =>
      req<{ setup: boolean }>('GET', '/auth/status', undefined, false),
    setup: (email: string, password: string, studio_name: string, slug: string) =>
      req<{ token: string }>('POST', '/auth/setup', { email, password, studio_name, slug }, false),
    login: (email: string, password: string) =>
      req<{ token: string }>('POST', '/auth/login', { email, password }, false),
    changePassword: (currentPassword: string, newPassword: string) =>
      req<void>('POST', '/auth/change-password', { currentPassword, newPassword }),
    forgotPassword: (email: string) =>
      req<{ message: string }>('POST', '/auth/forgot-password', { email }, false),
    resetPassword: (email: string, code: string, newPassword: string) =>
      req<{ token: string }>('POST', '/auth/reset-password', { email, code, newPassword }, false),
  },
  services: {
    list: (studio: string) =>
      req<{ services: ServiceApi[] }>('GET', `/services?studio=${studio}`, undefined, false)
        .then(r => r.services.map(apiServiceToService)),
    listAll: () =>
      req<ServiceRaw[]>('GET', '/services/all'),
    create: (data: Omit<ServiceRaw, 'id' | 'active' | 'created_at'>) =>
      req<ServiceRaw>('POST', '/services', data),
    update: (id: number, data: Partial<ServiceRaw>) =>
      req<ServiceRaw>('PATCH', `/services/${id}`, data),
    remove: (id: number) => req<void>('DELETE', `/services/${id}`),
  },
  appointments: {
    // Retorna Appointment[] desempacotando { appointments: [...] }
    list: (params?: { start?: string; end?: string; status?: string; phone?: string; id?: string }) => {
      const q = new URLSearchParams(
        Object.fromEntries(Object.entries(params ?? {}).filter(([, v]) => v != null)) as Record<string, string>
      ).toString()
      return req<{ appointments: Appointment[] }>('GET', `/appointments${q ? '?' + q : ''}`)
        .then(r => r.appointments)
    },
    slots: (date: string, serviceIds: number | number[], studio: string) => {
      const param = Array.isArray(serviceIds)
        ? `service_ids=${serviceIds.join(',')}`
        : `service_id=${serviceIds}`
      return req<{ slots: { start: string; end: string }[] }>('GET', `/slots/available?date=${date}&${param}&studio=${studio}`, undefined, false)
        .then(r => r.slots.map(s => s.start))
    },
    slotsWeek: (start: string, serviceId: number, studio: string) =>
      req<{ days: Record<string, { start: string; end: string }[]> }>(
        'GET', `/slots/week?start=${start}&service_id=${serviceId}&studio=${studio}`, undefined, false
      ).then(r => r.days),
    availableDates: (start: string, end: string, serviceIds: number | number[], studio: string) => {
      const param = Array.isArray(serviceIds)
        ? `service_ids=${serviceIds.join(',')}`
        : `service_id=${serviceIds}`
      return req<{ dates: string[] }>('GET', `/slots/available-dates?start=${start}&end=${end}&${param}&studio=${studio}`, undefined, false)
        .then(r => r.dates)
    },
    checkExisting: (phone: string, studio: string) =>
      req<{ appointments: Array<{ id: string; date: string; start_time: string; end_time: string; service_name: string; all_service_names: string }> }>(
        'GET', `/appointments/client?phone=${encodeURIComponent(phone)}&studio=${encodeURIComponent(studio)}&status=active`, undefined, false
      ).then(r => r.appointments),
    // Envia o JWT se houver: com created_via 'panel' a API exige a dona logada
    create: (data: CreateAppt) =>
      req<ApptCreated>('POST', '/appointments', data),
    payment: (id: string) =>
      req<PaymentStatus>('GET', `/appointments/${id}/payment`, undefined, false),
    uploadReceipt: (id: string, file_base64: string, mime: string) =>
      req<ReceiptUploadResult>('POST', `/appointments/${id}/receipt`, { file_base64, mime }, false),
    cancel: (id: string, reason?: string) =>
      req<{ id: string; status: string }>('PATCH', `/appointments/${id}/cancel`, { reason }),
    depositPaid: (id: string) =>
      req<{ id: string; status: string }>('PATCH', `/appointments/${id}/deposit-paid`),
    clientCancel: (id: string, phone: string) =>
      req<{ id: string; status: string }>('PATCH', `/appointments/${id}/client-cancel`, { phone }, false),
    update: (id: string, data: { status?: string; notes?: string }) =>
      req<Appointment>('PATCH', `/appointments/${id}/cancel`, data),
  },
  dashboard: {
    stats: (start?: string, end?: string) => {
      const q = new URLSearchParams({ ...(start ? { start } : {}), ...(end ? { end } : {}) }).toString()
      return req<DashStats>('GET', `/dashboard/stats${q ? '?' + q : ''}`)
    },
  },
  config: {
    get: (studio?: string) =>
      studio
        ? req<StudioConfig>('GET', `/config?studio=${studio}`, undefined, false)
        : req<StudioConfig>('GET', '/config/me'),
    update: (data: ConfigUpdate) => req<void>('PATCH', '/config', data),
  },
  client: {
    lookup: (phone: string) =>
      req<{ client_name: string; appointments: ClientAppointment[] }>('POST', '/client/appointments', { phone }, false),
  },
  blocks: {
    list: (start?: string, end?: string) => {
      const q = new URLSearchParams({ ...(start ? { start } : {}), ...(end ? { end } : {}) }).toString()
      return req<{ blocks: TimeBlock[] }>('GET', `/blocks${q ? '?' + q : ''}`)
        .then(r => r.blocks)
    },
    create: (data: { start_date: string; end_date: string; start_time: string; end_time: string; reason: string }) =>
      req<TimeBlock>('POST', '/blocks', data),
    update: (id: number, data: { start_date: string; end_date: string; start_time: string; end_time: string; reason: string }) =>
      req<TimeBlock>('PATCH', `/blocks/${id}`, data),
    remove: (id: number) => req<void>('DELETE', `/blocks/${id}`),
  },
}

// ── Types ─────────────────────────────────────────────────────

// Shape retornada pelo GET /api/services (formato bot)
interface ServiceApi {
  id: string           // slug
  numeric_id: number
  name: string
  duration_minutes: number
  price: number
  color: string
  emoji: string
}

// Shape interna do frontend (compatível com admin panel)
export interface Service {
  id: number
  slug: string | null
  name: string
  duration: number
  price: number
  color: string
  emoji: string
  active: boolean
  created_at: string
}

// Shape bruta retornada pelo listAll (admin)
export interface ServiceRaw {
  id: number
  slug: string | null
  name: string
  duration: number
  price: number
  color: string
  emoji: string
  active: boolean
  created_at: string
}

function apiServiceToService(s: ServiceApi): Service {
  return {
    id:         s.numeric_id,
    slug:       s.id,
    name:       s.name,
    duration:   s.duration_minutes,
    price:      s.price,
    color:      s.color,
    emoji:      s.emoji,
    active:     true,
    created_at: '',
  }
}

export interface Appointment {
  id: string
  date: string
  start_time: string
  end_time: string
  status: 'pending' | 'confirmed' | 'cancelled' | 'completed'
  client_name: string
  client_phone: string
  service_id: number
  service_name:      string
  all_service_names: string
  service_duration: number
  service_price: number
  service_color: string
  service_emoji: string
  total_price?: number
  total_duration?: number
  notes?: string
  created_via: string
  deposit_amount?: number
  payment_status?: string | null
}

export interface CreateAppt {
  client_name: string
  client_phone?: string
  phone?: string
  service?: string        // slug (bot, serviço único)
  service_id?: number     // numeric (serviço único)
  service_ids?: number[]  // array (multi-serviço)
  date: string
  start_time: string
  created_via?: string
  studio?: string
  studio_id?: number
  reschedule_id?: string
}

export interface ApptCreated {
  id: string
  status: 'pending' | 'confirmed'
  service: string
  date: string
  start_time: string
  end_time: string
  total_price?: number
  deposit_amount?: number
  payment?: PixInfo | null
}

export interface PixInfo {
  mode?: 'mercadopago' | 'pix_manual'
  pix_key?: string | null          // PIX manual: chave da dona
  receiver_name?: string | null    // PIX manual: nome do recebedor
  owner_chat_url?: string | null   // PIX manual: wa.me da dona (mandar o comprovante)
  bot_chat_url?: string | null     // PIX manual: wa.me do bot (lê o comprovante)
  amount: number
  pix_code: string | null
  pix_manual?: boolean
  pix_receiver_name?: string | null
  pix_qr_base64: string | null
  ticket_url: string | null
  expires_at: string
  pay_until: string
}

/** GET /appointments/:id/payment — também alimenta a página /pagar/:id */
export interface PaymentStatus {
  studio_name: string
  studio_slug: string
  client_first_name: string | null
  services: string
  date: string
  start_time: string
  total_price: number
  pay_until: string | null
  appointment_status: string
  payment_status: string | null
  amount: number | null
  pix_code: string | null
  pix_qr_base64: string | null
  ticket_url: string | null
  expires_at: string | null
  mode: 'mercadopago' | 'pix_manual' | null
  pix_key: string | null
  receiver_name: string | null
  owner_chat_url: string | null
  bot_chat_url: string | null
}

export interface ReceiptUploadResult {
  status: string
  confirmed: boolean
  message: string | null
  details: string[]
}

export interface DashStats {
  totalAppointments: number
  totalRevenue: number
  totalHours: number
  confirmed: number
  completed: number
  cancelled: number
}

export interface StudioConfig {
  studio_name:        string
  studio_slug:        string
  work_days:          number[]          // ISO: 1=seg … 7=dom
  work_start:         string
  work_end:           string
  notification_phone: string
  lunch_start?:       string | null
  lunch_end?:         string | null
  allow_reschedule?:  boolean
  deposit_percent?:   number            // 0 = sem sinal
  payment_timeout_min?: number
  payment_mode?:      'mercadopago' | 'pix_manual'
  bot_whatsapp?:      string | null     // número do bot (público) — mandar comprovante
  // só em /config/me (painel)
  pix_key?:           string            // PIX manual: chave do banco da dona
  pix_receiver_name?: string            // nome como aparece no comprovante
  pix_bank?:          string            // banco onde recebe (conferido no comprovante)
  mp_access_token?:   string | null     // mascarado: "••••1234"
  mp_webhook_secret?: string | null
  mp_webhook_url?:    string | null
  secrets_enabled?:   boolean
  broadcast_enabled?: boolean
  broadcast_note?:    string
  bot_whatsapp_link?: string | null     // wa.me do número do bot com #slug
  bot_greeting?:      string | null     // sugestão de saudação automática
}

/** PATCH /config: credenciais vão em texto (a API cifra); '' desconecta. */
export type ConfigUpdate = Partial<Omit<StudioConfig, 'mp_access_token' | 'mp_webhook_secret'>> & {
  mp_access_token?: string
  mp_webhook_secret?: string
}

export interface TimeBlock {
  id:         number
  start_date: string
  end_date:   string
  start_time: string
  end_time:   string
  reason:     string
  created_at: string
}

export interface ClientApptService {
  id:       number
  name:     string
  price:    number
  emoji:    string
  duration: number
}

export interface ClientAppointment {
  id:               string
  date:             string
  start_time:       string
  end_time:         string
  status:           string
  service_id:       number
  service_name:     string
  service_duration: number
  service_price:    number
  service_color:    string
  service_emoji:    string
  studio_id:        number
  studio_name:      string
  studio_slug:      string
  all_services:     ClientApptService[]
  allow_reschedule?: boolean
  deposit_amount?:  number
  payment_status?:  string | null
  pix_code?:        string | null
  pix_manual?: boolean
  pix_receiver_name?: string | null
}
