import { useState, useEffect, useCallback, useRef, ReactNode, CSSProperties } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { api, Appointment, DashStats, TimeBlock, StudioConfig, ServiceRaw, ConfigUpdate } from '../lib/api'
import { Icon } from '../components/Icon'
import { Container, Logo, SheetOverlay } from '../components/Brand'
import { T, serviceTint, serviceIcon } from '../theme/terra'

// ── layout ───────────────────────────────────────────────────────
// Celular: uma coluna (como sempre foi). Desktop: resumo do dia à esquerda,
// linha do tempo à direita, ocupando a largura disponível.
const ADMIN_MAX = 1120
const ADMIN_CSS = `
.adm-wide{display:none}
@media (min-width:640px){.adm-wide{display:inline}}
@media (max-width:420px){.adm-studio{display:none}}
@media (min-width:960px){
  .adm-grid{display:grid;grid-template-columns:360px minmax(0,1fr);gap:28px;align-items:start;padding-top:20px !important}
  .adm-side{position:sticky;top:20px}
  .adm-side > div{padding-left:0 !important;padding-right:0 !important}
  .adm-main{background:${T.surface};border:1px solid ${T.lineSoft};border-radius:20px;padding:8px 0;margin-top:16px}
}
`

// ── constants ────────────────────────────────────────────────────
const PX_PER_MIN = 80 / 60

const DOW      = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb']
const DOW_FULL = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado']
const MON      = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez']

// ── helpers ──────────────────────────────────────────────────────
const hhmm      = (m: number) => `${String(Math.floor(m/60)).padStart(2,'0')}:${String(m%60).padStart(2,'0')}`
const timeMin   = (t: string) => { const [h,m] = t.split(':').map(Number); return h*60+m }
const brl       = (n: number) => `R$ ${Number(n).toFixed(2).replace('.',',')}`
const dur       = (m: number) => { const h=Math.floor(m/60), r=m%60; return h===0?`${r}min`:r===0?`${h}h`:`${h}h${String(r).padStart(2,'0')}` }
const phoneMask = (raw: string) => { const s = raw.startsWith('55') && raw.length>=13 ? raw.slice(2) : raw; return s.length===11?`(${s.slice(0,2)}) ${s.slice(2,7)}-${s.slice(7)}`:raw }

function toISO(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`
}

// Retorna sempre 7 dias a partir de Segunda (Mon-Sun)
function getWeekDates(ref: Date): Date[] {
  const d = new Date(ref)
  const dow = d.getDay()
  d.setDate(d.getDate() - (dow === 0 ? 6 : dow - 1))
  return Array.from({ length: 7 }, (_, i) => { const day = new Date(d); day.setDate(d.getDate()+i); return day })
}

// JS getDay(): Sun=0 Mon=1..Sat=6 → ISODOW: Mon=1..Sat=6 Sun=7
function jsToIsodow(jsDow: number): number { return jsDow === 0 ? 7 : jsDow }

// ── component ────────────────────────────────────────────────────
export default function Admin() {
  const navigate = useNavigate()
  const { slug } = useParams<{ slug: string }>()
  const [view, setView]         = useState<'dia' | 'semana'>('dia')
  const [ref, setRef]           = useState(new Date())
  const [selectedDate, setSelDate] = useState(toISO(new Date()))
  const [appts, setAppts]       = useState<Appointment[]>([])
  const [blocks, setBlocks]     = useState<TimeBlock[]>([])
  const [services, setServices] = useState<ServiceRaw[]>([])
  const [config, setConfig]     = useState<StudioConfig>({ studio_name: '', studio_slug: '', work_days: [1,2,3,4,5], work_start: '09:00', work_end: '18:00', notification_phone: '' })
  const workStart = timeMin(config.work_start)
  const workEnd   = timeMin(config.work_end)
  const [stats, setStats]       = useState<DashStats | null>(null)
  const [loading, setLoading]   = useState(false)
  const [sheet, setSheet]       = useState<'detail' | 'add' | 'block' | 'blockdetail' | 'blockedit' | 'newappt' | 'menu' | 'password' | 'config' | null>(null)
  const [selBlock, setSelBlock] = useState<TimeBlock | null>(null)
  const [selAppt, setSelAppt]   = useState<Appointment | null>(null)
  const [toast, setToast]       = useState<string | null>(null)
  const [cancelling, setCancelling] = useState(false)

  const weekDates   = getWeekDates(ref)                    // 7 dias Mon–Sun
  const weekStart   = toISO(weekDates[0])                   // segunda
  const weekEnd     = toISO(weekDates[6])                   // domingo
  const displayDates = weekDates.filter(d =>
    config.work_days.includes(jsToIsodow(d.getDay()))
  )
  const today     = toISO(new Date())
  const nowMin    = new Date().getHours() * 60 + new Date().getMinutes()

  const flash = (msg: string) => { setToast(msg); setTimeout(() => setToast(null), 2000) }

  const doFetch = useCallback(async () => {
    setLoading(true)
    try {
      const [data, s, blks, cfg, svcs] = await Promise.all([
        api.appointments.list({ start: weekStart, end: weekEnd, status: 'active' }),
        api.dashboard.stats(weekStart, weekEnd),
        api.blocks.list(weekStart, weekEnd),
        api.config.get(),
        api.services.listAll(),
      ])
      setAppts(data)
      setStats(s)
      setBlocks(blks)
      setConfig(cfg)
      setServices(svcs)
    } catch {
      localStorage.removeItem('token')
      navigate(`/${slug}/login`)
    } finally {
      setLoading(false)
    }
  }, [weekStart, weekEnd, navigate])

  useEffect(() => { doFetch() }, [doFetch])

  // Link de um toque do WhatsApp (?appt=ID): abre o dia e o detalhe desse agendamento
  useEffect(() => {
    const apptId = new URLSearchParams(window.location.search).get('appt')
    if (!apptId) return
    window.history.replaceState(null, '', window.location.pathname)
    api.appointments.list({ id: apptId }).then(([a]) => {
      if (!a) { flash('Esse agendamento não foi encontrado'); return }
      setSelDate(a.date)
      setSelAppt(a)
      setSheet('detail')
    }).catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const fetchRef = useRef(doFetch)
  useEffect(() => { fetchRef.current = doFetch }, [doFetch])
  useEffect(() => {
    const t = setInterval(() => fetchRef.current(), 30_000)
    return () => clearInterval(t)
  }, [])

  async function markDepositPaid(id: string) {
    setCancelling(true)
    try {
      await api.appointments.depositPaid(id)
      setAppts(prev => prev.map(a => a.id === id ? { ...a, status: 'confirmed', payment_status: 'approved' } : a))
      setSelAppt(prev => prev && prev.id === id ? { ...prev, status: 'confirmed', payment_status: 'approved' } : prev)
      flash('Sinal confirmado — a cliente foi avisada')
    } catch (err) {
      flash(err instanceof Error ? err.message : 'Não foi possível confirmar o sinal')
    } finally {
      setCancelling(false)
    }
  }

  async function cancelAppt(id: string) {
    setCancelling(true)
    try {
      await api.appointments.cancel(id)
      setAppts(prev => prev.filter(a => a.id !== id))
      setSelAppt(null)
      setSheet(null)
      flash('Agendamento cancelado')
    } finally {
      setCancelling(false)
    }
  }

  function logout() { localStorage.removeItem('token'); navigate('/login') }

  async function addBlock(start_date: string, end_date: string, start_time: string, end_time: string, reason: string) {
    try {
      const block = await api.blocks.create({ start_date, end_date, start_time, end_time, reason })
      setBlocks(prev => [...prev, block])
      setSheet(null)
      flash(`Horário bloqueado · ${reason}`)
    } catch {
      flash('Erro ao bloquear horário')
    }
  }

  async function removeBlock(id: number) {
    try {
      await api.blocks.remove(id)
      setBlocks(prev => prev.filter(b => b.id !== id))
      setSheet(null); setSelBlock(null)
      flash('Bloqueio removido · horário liberado')
    } catch {
      flash('Erro ao remover bloqueio')
    }
  }

  async function updateBlock(start_date: string, end_date: string, start_time: string, end_time: string, reason: string) {
    if (!selBlock) return
    try {
      const b = await api.blocks.update(selBlock.id, { start_date, end_date, start_time, end_time, reason })
      setBlocks(prev => prev.map(x => x.id === b.id ? b : x))
      setSheet(null); setSelBlock(null)
      flash('Bloqueio atualizado')
    } catch (err) {
      flash(err instanceof Error ? err.message : 'Erro ao atualizar bloqueio')
    }
  }

  function prevDay() {
    const d = new Date(selectedDate + 'T00:00:00')
    do { d.setDate(d.getDate()-1) } while (!config.work_days.includes(jsToIsodow(d.getDay())))
    const iso = toISO(d)
    setSelDate(iso)
    if (iso < weekStart || iso > weekEnd) setRef(d)
  }

  function nextDay() {
    const d = new Date(selectedDate + 'T00:00:00')
    do { d.setDate(d.getDate()+1) } while (!config.work_days.includes(jsToIsodow(d.getDay())))
    const iso = toISO(d)
    setSelDate(iso)
    if (iso < weekStart || iso > weekEnd) setRef(d)
  }

  const selDayAppts = appts
    .filter(a => a.date === selectedDate && a.status !== 'cancelled')
    .sort((a, b) => timeMin(a.start_time) - timeMin(b.start_time))

  const current = selectedDate === today
    ? selDayAppts.find(a => nowMin >= timeMin(a.start_time) && nowMin < timeMin(a.end_time))
    : undefined
  const next  = selDayAppts.find(a => timeMin(a.start_time) > (selectedDate === today ? nowMin : -1))
  const hero  = current || next

  const weekCount = Object.fromEntries(
    weekDates.map(d => { const iso = toISO(d); return [iso, appts.filter(a => a.date===iso && a.status!=='cancelled').length] })
  )
  const maxCount = Math.max(...Object.values(weekCount), 1)

  const selObj     = new Date(selectedDate + 'T00:00:00')
  const selDayFull = DOW_FULL[selObj.getDay()]
  const selDayNum  = selObj.getDate()
  const selMon     = MON[selObj.getMonth()]

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100vh', background: T.bg, color: T.ink, fontFamily: T.body, overflow: 'hidden' }}>

      {/* Header */}
      <style>{ADMIN_CSS}</style>
      <div style={{ background: T.surface, borderBottom: `1px solid ${T.lineSoft}`, flexShrink: 0 }}>
        <Container max={ADMIN_MAX} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, minHeight: 64 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 14, minWidth: 0 }}>
            <Logo size={19} to={null} />
            {config.studio_name && (
              <span className="adm-studio" style={{ fontFamily: T.heading, fontWeight: 700, fontSize: 22, color: T.ink, paddingLeft: 14, borderLeft: `1px solid ${T.line}`, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {config.studio_name}
              </span>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>
            <a className="adm-wide" href={`/book/${slug}`} target="_blank" rel="noreferrer" style={{ fontSize: 14, fontWeight: 700, color: T.primary, textDecoration: 'none' }}>
              Ver minha página ↗
            </a>
            <button onClick={() => setSheet('menu')} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 14px', borderRadius: 999, border: `2px solid ${T.line}`, background: T.surface, cursor: 'pointer', fontSize: 14, fontWeight: 800, color: T.ink, fontFamily: T.body }}>
              <Icon name="list" size={18} color={T.ink} /> Menu
            </button>
          </div>
        </Container>

        <Container max={ADMIN_MAX} style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 12, paddingTop: 6, paddingBottom: 14 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button onClick={view==='dia' ? prevDay : () => setRef(d => { const n=new Date(d); n.setDate(n.getDate()-7); return n })} style={navBtnS()}>
              <Icon name="chevronLeft" size={15} color={T.inkSoft} />
            </button>
            <div>
              <div style={{ fontSize: 11, color: T.inkSoft, fontWeight: 600, textTransform: 'uppercase', letterSpacing: 1 }}>
                {view==='dia' ? (selectedDate===today ? 'Hoje' : selMon) : 'Semana'}
              </div>
              <div style={{ fontFamily: T.heading, fontWeight: T.headingWeight, fontSize: 26, lineHeight: 1.05, color: T.ink, whiteSpace: 'nowrap' }}>
                {view==='dia'
                  ? `${selDayFull}, ${selDayNum}`
                  : `${weekDates[0].getDate()}–${weekDates[4].getDate()} ${MON[weekDates[0].getMonth()]}`}
              </div>
            </div>
            <button onClick={view==='dia' ? nextDay : () => setRef(d => { const n=new Date(d); n.setDate(n.getDate()+7); return n })} style={navBtnS()}>
              <Icon name="chevronRight" size={15} color={T.inkSoft} />
            </button>
          </div>
          <div style={{ display: 'flex', background: T.surfaceAlt, borderRadius: 999, padding: 3, gap: 2 }}>
            {(['dia','semana'] as const).map(v => (
              <button key={v} onClick={() => setView(v)} style={{
                border: 'none', cursor: 'pointer', borderRadius: 999, padding: '7px 13px',
                fontSize: 12, fontWeight: 700, fontFamily: T.body, textTransform: 'capitalize',
                background: view===v ? T.surface : 'transparent',
                color: view===v ? T.ink : T.inkSoft,
                boxShadow: view===v ? '0 1px 3px rgba(0,0,0,0.08)' : 'none',
              }}>{v}</button>
            ))}
          </div>
        </Container>
      </div>

      {/* Body */}
      <div style={{ flex: 1, overflow: 'auto', WebkitOverflowScrolling: 'touch' as unknown as undefined }}>
      <div className="adm-grid" style={{ maxWidth: ADMIN_MAX, margin: '0 auto', padding: '0 clamp(0px,3vw,40px)' }}>
      <div className="adm-side">

        {/* Hero card */}
        {view==='dia' && hero && (
          <div style={{ padding: '16px 16px 4px' }}>
            <div style={{
              background: current ? T.primary : T.surface, color: current ? T.primaryInk : T.ink,
              borderRadius: T.radius, padding: '15px 16px',
              border: current ? 'none' : `1px solid ${T.line}`,
              boxShadow: current ? '0 8px 24px -10px rgba(0,0,0,0.35)' : '0 2px 10px -6px rgba(0,0,0,0.12)',
              display: 'flex', alignItems: 'center', gap: 13,
            }}>
              {(() => {
                const c = serviceTint(hero.service_id)
                return (
                  <div style={{ width: 46, height: 46, borderRadius: 13, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', background: current ? 'rgba(255,255,255,0.18)' : c.tint, color: current ? T.primaryInk : c.ink }}>
                    <Icon name={serviceIcon(hero.service_id)} size={24} sw={1.5} />
                  </div>
                )
              })()}
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 10.5, fontWeight: 700, letterSpacing: 1.5, textTransform: 'uppercase', color: current ? 'rgba(255,255,255,0.8)' : T.accent }}>
                  {current ? 'Atendendo agora' : 'Próximo cliente'}
                </div>
                <div style={{ fontSize: 17, fontWeight: 700, marginTop: 2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{hero.client_name}</div>
                <div style={{ fontSize: 12.5, marginTop: 1, color: current ? 'rgba(255,255,255,0.85)' : T.inkSoft }}>
                  {hero.all_service_names} · {hero.start_time.slice(0,5)}–{hero.end_time.slice(0,5)}
                </div>
              </div>
              <a href={`https://wa.me/${hero.client_phone}`} target="_blank" rel="noreferrer" onClick={e => e.stopPropagation()} style={{ width: 42, height: 42, borderRadius: 999, flexShrink: 0, textDecoration: 'none', display: 'flex', alignItems: 'center', justifyContent: 'center', background: current ? 'rgba(255,255,255,0.2)' : '#25955420', color: current ? T.primaryInk : '#1f8a4c' }}>
                <Icon name="whatsapp" size={22} sw={1.5} />
              </a>
            </div>
          </div>
        )}

        {/* Stats */}
        {(() => {
          const statsData = view==='dia'
            ? [
                { v: String(selDayAppts.length), l: 'clientes' },
                { v: brl(selDayAppts.reduce((s,a) => s + Number(a.service_price), 0)).replace('R$ ','R$'), l: 'previsto' },
                { v: hero ? (current ? 'agora' : hero.start_time.slice(0,5)) : '–', l: current ? 'em atend.' : 'próxima' },
              ]
            : [
                { v: String(stats?.totalAppointments ?? 0), l: 'semana' },
                { v: brl(stats?.totalRevenue ?? 0).replace('R$ ','R$'), l: 'faturamento' },
                { v: `${(stats?.totalHours ?? 0).toFixed(1)}h`, l: 'trabalhadas' },
              ]
          return (
            <div style={{ display: 'flex', gap: 8, padding: '12px 16px 4px' }}>
              {statsData.map((st, i) => (
                <div key={i} style={{ flex: 1, background: T.surface, border: `1px solid ${T.lineSoft}`, borderRadius: T.radiusSm, padding: '11px 12px' }}>
                  <div style={{ fontFamily: T.heading, fontWeight: T.headingWeight, fontSize: 20, lineHeight: 1, color: T.ink }}>{st.v}</div>
                  <div style={{ fontSize: 10.5, color: T.inkSoft, marginTop: 4, fontWeight: 600, textTransform: 'uppercase', letterSpacing: 0.5 }}>{st.l}</div>
                </div>
              ))}
            </div>
          )
        })()}

        {loading && <div style={{ height: 3, background: `linear-gradient(90deg,${T.primary},${T.accent})`, margin: '4px 16px', borderRadius: 2 }} />}
      </div>

      <div className="adm-main">
        {view==='dia'
          ? <DayTimeline appts={selDayAppts} blocks={blocks} today={today} selectedDate={selectedDate} nowMin={nowMin} workStart={workStart} workEnd={workEnd} onTap={a => { setSelAppt(a); setSheet('detail') }} onTapBlock={b => { setSelBlock(b); setSheet('blockdetail') }} />
          : <WeekView weekDates={displayDates} today={today} selectedDate={selectedDate} countByDate={weekCount} blocks={blocks} maxCount={maxCount} workStart={config.work_start} workEnd={config.work_end} onPickDay={iso => { setSelDate(iso); setView('dia') }} />}
      </div>
      </div>

        <div style={{ height: 96 }} />
      </div>

      {/* FAB */}
      <button onClick={() => setSheet('add')} style={{ position: 'fixed', right: 18, bottom: 24, width: 56, height: 56, borderRadius: 999, border: 'none', cursor: 'pointer', background: T.primary, color: T.primaryInk, display: 'flex', alignItems: 'center', justifyContent: 'center', boxShadow: '0 10px 24px -6px rgba(0,0,0,0.4)', zIndex: 30 }}>
        <Icon name="plus" size={26} sw={2} />
      </button>

      {/* Toast */}
      {toast && (
        <div style={{ position: 'fixed', left: 0, right: 0, bottom: 100, display: 'flex', justifyContent: 'center', zIndex: 40, pointerEvents: 'none' }}>
          <div style={{ background: T.nav, color: '#fff', fontSize: 12.5, fontWeight: 600, padding: '9px 16px', borderRadius: 999, boxShadow: '0 6px 20px rgba(0,0,0,0.3)' }}>{toast}</div>
        </div>
      )}

      {/* Sheets */}
      {sheet && (
        <Overlay onClose={() => setSheet(null)}>
          {sheet==='detail' && selAppt && <DetailSheet appt={selAppt} onCancel={cancelAppt} onDepositPaid={markDepositPaid} cancelling={cancelling} />}
          {sheet==='add'    && <AddSheet onBlock={() => setSheet('block')} onNew={() => setSheet('newappt')} />}
          {sheet==='newappt' && <NewApptSheet slug={slug!} services={services} selectedDate={selectedDate} config={config} onConfirm={async () => { await doFetch(); setSheet(null); flash('Agendamento criado!') }} onClose={() => setSheet(null)} />}
          {sheet==='block'  && <BlockSheet defaultDate={selectedDate} config={config} onConfirm={addBlock} />}
          {sheet==='blockdetail' && selBlock && <BlockDetailSheet block={selBlock} onEdit={() => setSheet('blockedit')} onRemove={() => removeBlock(selBlock.id)} />}
          {sheet==='blockedit' && selBlock && <BlockSheet defaultDate={selectedDate} config={config} initial={selBlock} onConfirm={updateBlock} />}
          {sheet==='config'   && <ConfigSheet config={config} onSave={async (c) => { await api.config.update(c); setConfig(await api.config.get()); setSheet(null); flash('Configurações salvas') }} />}
          {sheet==='menu'     && <MenuSheet onServices={() => { setSheet(null); navigate(`/${slug}/admin/services`) }} onPassword={() => setSheet('password')} onConfig={() => setSheet('config')} onLogout={() => { setSheet(null); logout() }} />}
          {sheet==='password' && <ChangePasswordSheet onDone={() => { setSheet(null); flash('Senha alterada com sucesso') }} />}
        </Overlay>
      )}
    </div>
  )
}


// Bloqueio: laranja-terracota, bem diferente dos atendimentos
const BLK = { bg: '#F6DFC8', stripe: '#EFCFAE', border: '#C8763A', ink: '#7A3A10' }
// ── DayTimeline ──────────────────────────────────────────────────
interface DayTimelineProps {
  appts: Appointment[]; blocks: TimeBlock[]; today: string
  selectedDate: string; nowMin: number
  workStart: number; workEnd: number
  onTap: (a: Appointment) => void
  onTapBlock: (b: TimeBlock) => void
}

function DayTimeline({ appts, blocks, today, selectedDate, nowMin, workStart, workEnd, onTap, onTapBlock }: DayTimelineProps) {
  const total = (workEnd - workStart) * PX_PER_MIN
  const hours = Array.from({ length: Math.ceil((workEnd - workStart) / 60) + 1 }, (_, i) => Math.floor(workStart / 60) + i)

  return (
    <div style={{ padding: '14px 16px 0' }}>
      <div style={{ position: 'relative', height: total, marginLeft: 50 }}>
        {hours.map((h, i) => (
          <div key={h} style={{ position: 'absolute', top: i*60*PX_PER_MIN, left: -50, right: 0 }}>
            <span style={{ position: 'absolute', left: 0, top: -7, fontSize: 10.5, color: T.inkSoft, width: 42, textAlign: 'right' }}>
              {`${String(h).padStart(2,'0')}:00`}
            </span>
            <div style={{ position: 'absolute', left: 8, right: 0, top: 0, height: 1, background: T.lineSoft }} />
          </div>
        ))}

        {appts.map(a => {
          const startMin = timeMin(a.start_time), endMin = timeMin(a.end_time)
          const top    = (startMin - workStart) * PX_PER_MIN
          const height = Math.max((endMin - startMin) * PX_PER_MIN - 4, 26)
          const c      = serviceTint(a.service_id)
          const isNow  = selectedDate===today && nowMin>=startMin && nowMin<endMin
          return (
            <button key={a.id} onClick={() => onTap(a)} style={{
              position: 'absolute', top, left: 8, right: 0, height,
              borderRadius: T.radiusSm, border: 'none', cursor: 'pointer', textAlign: 'left',
              background: c.tint, padding: '8px 12px', overflow: 'hidden',
              display: 'flex', flexDirection: 'column', gap: 2,
              boxShadow: isNow ? `0 0 0 2px ${T.primary}, 0 6px 16px -8px rgba(0,0,0,0.3)` : 'none',
            }}>
              <div style={{ position: 'absolute', left: 0, top: 0, bottom: 0, width: 3, background: c.ink, borderRadius: '4px 0 0 4px' }} />
              <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                <Icon name={serviceIcon(a.service_id)} size={14} color={c.ink} sw={1.6} />
                <span style={{ fontSize: 13.5, fontWeight: 700, color: T.ink, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{a.client_name.split(' ')[0]}</span>
                {a.status === 'pending' && (
                  <span style={{ fontSize: 10.5, fontWeight: 800, color: '#7A4A00', background: '#FCEBC7', borderRadius: 999, padding: '2px 8px', whiteSpace: 'nowrap' }}>aguardando sinal</span>
                )}
              </div>
              {height > 40 && <span style={{ fontSize: 11.5, color: c.ink, fontWeight: 600 }}>{a.all_service_names} · {a.start_time.slice(0,5)}–{a.end_time.slice(0,5)}</span>}
            </button>
          )
        })}

        {blocks.filter(b => selectedDate >= b.start_date && selectedDate <= b.end_date).map(b => {
          const startMin = timeMin(b.start_time)
          const endMin   = timeMin(b.end_time)
          const top    = (startMin - workStart) * PX_PER_MIN
          const height = Math.max((endMin - startMin) * PX_PER_MIN - 4, 26)
          return (
            <button key={b.id} onClick={() => onTapBlock(b)} aria-label={`Bloqueio ${b.reason}, toque para editar ou remover`}
              style={{ position: 'absolute', top, left: 8, right: 0, height, borderRadius: T.radiusSm, border: `1.5px solid ${BLK.border}`, background: `repeating-linear-gradient(45deg,${BLK.bg},${BLK.bg} 8px,${BLK.stripe} 8px,${BLK.stripe} 16px)`, display: 'flex', alignItems: 'center', gap: 8, padding: '0 12px 0 14px', color: BLK.ink, cursor: 'pointer', textAlign: 'left', fontFamily: T.body, overflow: 'hidden' }}>
              <div style={{ position: 'absolute', left: 0, top: 0, bottom: 0, width: 4, background: BLK.border }} />
              <Icon name="moon" size={16} color={BLK.ink} />
              <span style={{ fontSize: 13, fontWeight: 800, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>Bloqueado · {b.reason}</span>
              <span style={{ fontSize: 11.5, fontWeight: 700, marginLeft: 'auto', whiteSpace: 'nowrap' }}>{b.start_time.slice(0,5)}–{b.end_time.slice(0,5)}</span>
              <span style={{ fontSize: 11, fontWeight: 800, background: BLK.border, color: '#fff', borderRadius: 999, padding: '2px 8px', whiteSpace: 'nowrap' }}>editar</span>
            </button>
          )
        })}

        {selectedDate===today && nowMin>=workStart && nowMin<=workEnd && (
          <div style={{ position: 'absolute', left: -50, right: 0, top: (nowMin-workStart)*PX_PER_MIN, height: 2, background: T.primary, zIndex: 5 }}>
            <div style={{ position: 'absolute', left: -2, top: -4, width: 9, height: 9, borderRadius: 999, background: T.primary }} />
            <span style={{ position: 'absolute', right: 0, top: -16, fontSize: 9.5, fontWeight: 700, color: T.primary, background: T.bg, padding: '0 4px' }}>{hhmm(nowMin)}</span>
          </div>
        )}

        {appts.length===0 && blocks.length===0 && (
          <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', flexDirection: 'column', gap: 10, color: T.inkSoft }}>
            <Icon name="calendar" size={40} color={T.line} />
            <span style={{ fontSize: 14 }}>Nenhum agendamento neste dia</span>
          </div>
        )}
      </div>
    </div>
  )
}

// ── WeekView ─────────────────────────────────────────────────────
interface WeekViewProps { weekDates: Date[]; today: string; selectedDate: string; countByDate: Record<string,number>; blocks: TimeBlock[]; maxCount: number; workStart: string; workEnd: string; onPickDay: (iso:string)=>void }

function WeekView({ weekDates, today, selectedDate, countByDate, blocks, maxCount, workStart, workEnd, onPickDay }: WeekViewProps) {
  return (
    <div style={{ padding: '16px 16px 0' }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end' }}>
        {weekDates.map(d => {
          const iso = toISO(d), count = countByDate[iso]??0, isToday = iso===today, isSel = iso===selectedDate
          const blocked = blocks.some(b => iso >= b.start_date && iso <= b.end_date)
          return (
            <button key={iso} onClick={() => onPickDay(iso)} style={{ flex: 1, border: 'none', cursor: 'pointer', background: 'transparent', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8, padding: 0, fontFamily: T.body }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: isToday ? T.primary : T.inkSoft, textTransform: 'uppercase' }}>{DOW[d.getDay()]}</div>
              <div style={{ width: '100%', height: 140, background: T.surface, border: `1px solid ${T.lineSoft}`, borderRadius: T.radiusSm, display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', padding: 5, position: 'relative' }}>
                {(isToday || isSel) && <div style={{ position: 'absolute', inset: -1, border: `2px solid ${T.primary}`, borderRadius: T.radiusSm+1, pointerEvents: 'none' }} />}
                <div style={{ height: `${(count/maxCount)*100}%`, background: T.primarySoft, borderRadius: 6, display: 'flex', alignItems: 'flex-start', justifyContent: 'center', paddingTop: 6, minHeight: 26 }}>
                  <span style={{ fontFamily: T.heading, fontWeight: T.headingWeight, fontSize: 18, color: T.primary }}>{count}</span>
                </div>
              </div>
              <div style={{ fontSize: 13, fontWeight: 700, color: T.ink }}>{d.getDate()}</div>
              {blocked && <div title="Tem bloqueio" style={{ fontSize: 9.5, fontWeight: 800, color: '#fff', background: BLK.border, borderRadius: 999, padding: '1px 6px', marginTop: -4 }}>bloq.</div>}
            </button>
          )
        })}
      </div>
      <p style={{ fontSize: 12, color: T.inkSoft, textAlign: 'center', marginTop: 16, lineHeight: 1.5 }}>
        Toque num dia para abrir a agenda completa.<br />{workStart}–{workEnd}
      </p>
    </div>
  )
}

// ── Overlay ──────────────────────────────────────────────────────
function Overlay({ children, onClose }: { children: ReactNode; onClose: () => void }) {
  return <SheetOverlay onClose={onClose}>{children}</SheetOverlay>
}

function SheetShell({ children }: { children: ReactNode }) {
  return (
    <div style={{ background: T.surface, borderRadius: `${T.radius+8}px ${T.radius+8}px 0 0`, boxShadow: '0 -10px 40px rgba(0,0,0,0.2)', maxHeight: '90vh', display: 'flex', flexDirection: 'column' }}>
      <div style={{ padding: '10px 20px 0', flexShrink: 0 }}>
        <div style={{ width: 38, height: 4, borderRadius: 999, background: T.line, margin: '0 auto 16px' }} />
      </div>
      <div style={{ overflowY: 'auto', padding: '0 20px 40px', flex: 1 }}>
        {children}
      </div>
    </div>
  )
}

const fldS: CSSProperties = { width: '100%', boxSizing: 'border-box', padding: '12px 14px', border: `1.5px solid ${T.line}`, borderRadius: T.radiusSm, fontSize: 15, color: T.ink, background: T.surface, fontFamily: T.body, outline: 'none', appearance: 'none' as unknown as undefined }
const lblS: CSSProperties = { display: 'block', fontSize: 11.5, fontWeight: 700, color: T.inkSoft, textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 6 }

// ── DetailSheet ──────────────────────────────────────────────────
function DetailSheet({ appt: a, onCancel, onDepositPaid, cancelling }: { appt: Appointment; onCancel: (id:string)=>void; onDepositPaid: (id:string)=>void; cancelling: boolean }) {
  const awaitingDeposit = !!a.deposit_amount && a.payment_status !== 'approved' && a.payment_status !== 'refund_needed' && a.status === 'pending'
  const c = serviceTint(a.service_id)
  return (
    <SheetShell>
      <div style={{ display: 'flex', alignItems: 'center', gap: 13, marginBottom: 18 }}>
        <div style={{ width: 50, height: 50, borderRadius: 14, background: c.tint, color: c.ink, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <Icon name={serviceIcon(a.service_id)} size={26} sw={1.5} />
        </div>
        <div>
          <div style={{ fontFamily: T.heading, fontWeight: T.headingWeight, fontSize: 22, color: T.ink, lineHeight: 1.1 }}>{a.all_service_names}</div>
          <div style={{ fontSize: 13, color: T.inkSoft, marginTop: 2 }}>{a.start_time.slice(0,5)} – {a.end_time.slice(0,5)} · {dur(a.service_duration)}</div>
        </div>
      </div>
      {[
        ['Cliente', a.client_name], ['WhatsApp', phoneMask(a.client_phone)],
        ['Valor', brl(Number(a.total_price ?? a.service_price))],
        ...(a.deposit_amount ? [['Sinal', `${brl(a.deposit_amount)} · ${a.payment_status === 'approved' ? 'pago ✅' : a.payment_status === 'refund_needed' ? 'pago fora do prazo — devolver' : 'aguardando PIX ⏳'}`]] : []),
        ['Via', a.created_via === 'bot' ? 'WhatsApp' : a.created_via === 'website' ? 'site' : a.created_via === 'panel' ? 'painel' : a.created_via],
      ].map(([k,v], i) => (
        <div key={k} style={{ display: 'flex', justifyContent: 'space-between', padding: '11px 0', borderTop: `1px solid ${T.lineSoft}`, borderBottom: i===3 ? `1px solid ${T.lineSoft}` : 'none' }}>
          <span style={{ fontSize: 13.5, color: T.inkSoft }}>{k}</span>
          <span style={{ fontSize: 13.5, fontWeight: 700, color: T.ink }}>{v}</span>
        </div>
      ))}
      {awaitingDeposit && (
        <button onClick={() => { if (window.confirm(`Confirmar que o sinal de ${brl(a.deposit_amount ?? 0)} da ${a.client_name} caiu na sua conta?`)) onDepositPaid(a.id) }}
          disabled={cancelling} style={{ marginTop: 18, width: '100%', background: T.sage, color: '#fff', border: 'none', borderRadius: T.radius, padding: '14px', fontWeight: 700, fontSize: 15, fontFamily: T.body, cursor: 'pointer' }}>
          Sinal recebido ✅
        </button>
      )}
      <a href={`https://wa.me/${a.client_phone}`} target="_blank" rel="noreferrer" style={{ marginTop: awaitingDeposit ? 10 : 18, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 9, background: '#25d366', color: '#fff', borderRadius: T.radius, padding: '14px', fontWeight: 700, fontSize: 15, textDecoration: 'none' }}>
        <Icon name="whatsapp" size={20} color="#fff" sw={1.6} /> Chamar no WhatsApp
      </a>
      <button onClick={() => { if (window.confirm(`Cancelar agendamento de ${a.client_name}?`)) onCancel(a.id) }} disabled={cancelling} style={{ marginTop: 10, width: '100%', background: 'transparent', color: '#c2453b', border: `1.5px solid #e7b3ae`, borderRadius: T.radius, padding: '13px', fontWeight: 700, fontSize: 14.5, fontFamily: T.body, cursor: 'pointer' }}>
        {cancelling ? 'Cancelando…' : 'Cancelar agendamento'}
      </button>
    </SheetShell>
  )
}

// ── AddSheet ─────────────────────────────────────────────────────
function AddSheet({ onBlock, onNew }: { onBlock: ()=>void; onNew: ()=>void }) {
  const opt = (icon: string, title: string, sub: string, onClick: ()=>void, primary: boolean) => (
    <button onClick={onClick} style={{ width: '100%', display: 'flex', alignItems: 'center', gap: 14, textAlign: 'left', background: primary ? T.primarySoft : T.surfaceAlt, border: 'none', cursor: 'pointer', borderRadius: T.radius, padding: '15px 16px', marginBottom: 10, fontFamily: T.body }}>
      <div style={{ width: 44, height: 44, borderRadius: 12, background: T.surface, display: 'flex', alignItems: 'center', justifyContent: 'center', color: primary ? T.primary : T.inkSoft }}><Icon name={icon} size={22} /></div>
      <div style={{ flex: 1 }}>
        <div style={{ fontSize: 15.5, fontWeight: 700, color: T.ink }}>{title}</div>
        <div style={{ fontSize: 12.5, color: T.inkSoft, marginTop: 1 }}>{sub}</div>
      </div>
      <Icon name="chevronRight" size={18} color={T.inkSoft} />
    </button>
  )
  return (
    <SheetShell>
      <div style={{ fontFamily: T.heading, fontWeight: T.headingWeight, fontSize: 23, color: T.ink, marginBottom: 16 }}>Adicionar</div>
      {opt('calendar', 'Novo agendamento', 'Cria um agendamento diretamente pelo painel', onNew, true)}
      {opt('moon', 'Bloquear horário', 'Folga, almoço ou compromisso pessoal', onBlock, false)}
    </SheetShell>
  )
}

// ── NewApptSheet ──────────────────────────────────────────────────
function NewApptSheet({ slug, services, selectedDate, config, onConfirm, onClose }: {
  slug: string; services: ServiceRaw[]; selectedDate: string; config: StudioConfig
  onConfirm: () => Promise<void>; onClose: () => void
}) {
  const activeServices = services.filter(s => s.active)
  const [selIds,  setSelIds]  = useState<number[]>([])
  const [date,    setDate]    = useState(selectedDate)
  const [slots,   setSlots]   = useState<string[]>([])
  const [time,    setTime]    = useState('')
  const [name,    setName]    = useState('')
  const [phone,   setPhone]   = useState('')
  const [loading, setLoading] = useState(false)
  const [slotsLoading, setSlotsLoading] = useState(false)
  const [error,   setError]   = useState<string | null>(null)

  const totalDuration = selIds.reduce((sum, id) => {
    const svc = services.find(s => s.id === id)
    return sum + (svc?.duration ?? 0)
  }, 0)

  useEffect(() => {
    if (selIds.length === 0 || !date) { setSlots([]); setTime(''); return }
    setSlotsLoading(true)
    setSlots([]); setTime('')
    const ids = selIds
    api.appointments.slots(date, ids.length === 1 ? ids[0] : ids, slug)
      .then(setSlots)
      .catch(() => setSlots([]))
      .finally(() => setSlotsLoading(false))
  }, [selIds, date, slug])

  function toggleSvc(id: number) {
    setSelIds(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id])
    setTime('')
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (selIds.length === 0 || !date || !time || !name || !phone) return
    setLoading(true); setError(null)
    try {
      const ids = selIds
      await api.appointments.create({
        client_name: name.trim(),
        phone: phone.replace(/\D/g, ''),
        ...(ids.length === 1 ? { service_id: ids[0] } : { service_ids: ids }),
        date,
        start_time: `${time}:00`,
        created_via: 'panel',
        studio: slug,
      })
      await onConfirm()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Erro ao criar agendamento.')
      setLoading(false)
    }
  }

  const addMinutes = (t: string, m: number) => {
    const [h, min] = t.split(':').map(Number)
    const total = h * 60 + min + m
    return `${String(Math.floor(total/60)).padStart(2,'0')}:${String(total%60).padStart(2,'0')}`
  }

  const phoneMaskFn = (v: string) => {
    const d = v.replace(/\D/g, '')
    if (d.length <= 2) return `(${d}`
    if (d.length <= 7) return `(${d.slice(0,2)}) ${d.slice(2)}`
    if (d.length <= 11) return `(${d.slice(0,2)}) ${d.slice(2,7)}-${d.slice(7)}`
    return `(${d.slice(0,2)}) ${d.slice(2,7)}-${d.slice(7,11)}`
  }

  return (
    <SheetShell>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16 }}>
        <button onClick={onClose} style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 0, display: 'flex' }}>
          <Icon name="arrowLeft" size={22} color={T.inkSoft} sw={2} />
        </button>
        <div style={{ fontFamily: T.heading, fontWeight: T.headingWeight, fontSize: 22, color: T.ink }}>Novo agendamento</div>
      </div>

      <form onSubmit={handleSubmit}>
        {error && <div style={{ background: '#fee2e2', color: '#991b1b', borderRadius: T.radiusSm, padding: '9px 12px', fontSize: 13, marginBottom: 12 }}>{error}</div>}

        {/* Serviços */}
        <label style={lblS}>Serviço</label>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 14 }}>
          {activeServices.map(svc => {
            const on = selIds.includes(svc.id)
            return (
              <button key={svc.id} type="button" onClick={() => toggleSvc(svc.id)} style={{
                display: 'flex', alignItems: 'center', gap: 12, padding: '10px 12px',
                background: on ? T.primarySoft : T.surfaceAlt,
                border: `1.5px solid ${on ? T.primary : T.line}`,
                borderRadius: T.radiusSm, cursor: 'pointer', fontFamily: T.body, textAlign: 'left',
              }}>
                <span style={{ fontSize: 18 }}>{svc.emoji}</span>
                <div style={{ flex: 1 }}>
                  <div style={{ fontSize: 14, fontWeight: 700, color: T.ink }}>{svc.name}</div>
                  <div style={{ fontSize: 11.5, color: T.inkSoft }}>{dur(svc.duration)} · {brl(svc.price)}</div>
                </div>
                {on && <Icon name="check" size={16} color={T.primary} sw={2.5} />}
              </button>
            )
          })}
        </div>

        {/* Data */}
        <label style={lblS}>Data</label>
        <input type="date" value={date} onChange={e => { setDate(e.target.value); setTime('') }}
          min={toISO(new Date())} style={{ ...fldS, marginBottom: 14 }} required />

        {/* Horário */}
        <label style={lblS}>Horário</label>
        {slotsLoading && <div style={{ fontSize: 13, color: T.inkSoft, marginBottom: 14 }}>Buscando horários…</div>}
        {!slotsLoading && slots.length === 0 && selIds.length > 0 && date && (
          <div style={{ fontSize: 13, color: T.inkSoft, marginBottom: 14 }}>Nenhum horário disponível nesse dia.</div>
        )}
        {!slotsLoading && slots.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 14 }}>
            {slots.map(s => (
              <button key={s} type="button" onClick={() => setTime(s)} style={{
                padding: '8px 14px', borderRadius: T.radiusSm, cursor: 'pointer', fontFamily: T.body,
                fontSize: 13, fontWeight: 700,
                border: `1.5px solid ${time === s ? T.primary : T.line}`,
                background: time === s ? T.primarySoft : T.surface,
                color: time === s ? T.primary : T.ink,
              }}>
                {s}{totalDuration > 0 && time === s ? ` → ${addMinutes(s, totalDuration)}` : ''}
              </button>
            ))}
          </div>
        )}

        {/* Cliente */}
        <label style={lblS}>Nome da cliente</label>
        <input placeholder="Ex: Ana Lima" value={name} onChange={e => setName(e.target.value)}
          style={{ ...fldS, marginBottom: 10 }} required />

        <label style={lblS}>WhatsApp</label>
        <input type="tel" placeholder="(71) 99999-0001" value={phone}
          onChange={e => setPhone(phoneMaskFn(e.target.value))}
          style={{ ...fldS, marginBottom: 18 }} required />

        <button type="submit" disabled={loading || selIds.length === 0 || !time} style={{
          width: '100%', background: T.primary, color: T.primaryInk, border: 'none',
          borderRadius: T.radius, padding: '14px', fontSize: 15, fontWeight: 700,
          cursor: (loading || selIds.length === 0 || !time) ? 'default' : 'pointer',
          opacity: (loading || selIds.length === 0 || !time) ? 0.6 : 1, fontFamily: T.body,
        }}>
          {loading ? 'Agendando…' : 'Confirmar agendamento'}
        </button>
      </form>
    </SheetShell>
  )
}

// ── BlockSheet ───────────────────────────────────────────────────
function BlockSheet({ defaultDate, config, initial, onConfirm }: { defaultDate: string; config: StudioConfig; initial?: TimeBlock; onConfirm: (startDate:string, endDate:string, start:string, end:string, reason:string)=>void }) {
  const presets = [
    { label: 'Almoço',       start: '12:00', end: '13:00' },
    { label: 'Pausa',        start: '15:00', end: '15:30' },
    { label: 'Folga (tarde)',start: '13:00', end: config.work_end },
  ]
  const [startDate, setStartDate] = useState(initial?.start_date.slice(0, 10) ?? defaultDate)
  const [endDate, setEndDate]     = useState(initial?.end_date.slice(0, 10) ?? defaultDate)
  const [start, setStart]         = useState(initial?.start_time.slice(0, 5) ?? '12:00')
  const [end, setEnd]             = useState(initial?.end_time.slice(0, 5) ?? '13:00')
  const [reason, setReason]       = useState(initial?.reason ?? 'Almoço')
  const [err, setErr]             = useState('')
  function submit() {
    if (!/^\d{2}:\d{2}$/.test(start) || !/^\d{2}:\d{2}$/.test(end)) { setErr('Preencha os horários no formato HH:MM.'); return }
    if (end <= start) { setErr('O horário final tem que ser depois do inicial.'); return }
    setErr('')
    onConfirm(startDate, endDate, start, end, reason)
  }

  function handleStartDate(v: string) {
    setStartDate(v)
    if (endDate < v) setEndDate(v)
  }

  return (
    <SheetShell>
      <div style={{ fontFamily: T.heading, fontWeight: T.headingWeight, fontSize: 23, color: T.ink, marginBottom: 4 }}>{initial ? 'Editar bloqueio' : 'Bloquear horário'}</div>
      <p style={{ fontSize: 12.5, color: T.inkSoft, marginBottom: 16 }}>Esse período some da agenda pública.</p>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 18 }}>
        {presets.map(p => (
          <button key={p.label} onClick={() => { setStart(p.start); setEnd(p.end); setReason(p.label) }}
            style={{ border: `1px solid ${reason===p.label ? T.primary : T.line}`, background: reason===p.label ? T.primarySoft : T.surface, color: reason===p.label ? T.primary : T.inkSoft, borderRadius: 999, padding: '8px 14px', fontSize: 12.5, fontWeight: 700, cursor: 'pointer', fontFamily: T.body }}>
            {p.label}
          </button>
        ))}
      </div>

      <div style={{ display: 'flex', gap: 10, marginBottom: 14 }}>
        <div style={{ flex: 1 }}>
          <label style={lblS}>Data início</label>
          <input type="date" value={startDate} onChange={e => handleStartDate(e.target.value)} style={fldS} />
        </div>
        <div style={{ flex: 1 }}>
          <label style={lblS}>Data fim</label>
          <input type="date" value={endDate} min={startDate} onChange={e => setEndDate(e.target.value)} style={fldS} />
        </div>
      </div>

      <label style={lblS}>Motivo</label>
      <input value={reason} onChange={e => setReason(e.target.value)} style={{ ...fldS, marginBottom: 14 }} />

      <div style={{ display: 'flex', gap: 10 }}>
        <div style={{ flex: 1 }}>
          <label style={lblS}>Horário início</label>
          <TimeField value={start} onChange={setStart} label="Horário início" />
        </div>
        <div style={{ flex: 1 }}>
          <label style={lblS}>Horário fim</label>
          <TimeField value={end} onChange={setEnd} label="Horário fim" />
        </div>
      </div>

      {err && <div role="alert" style={{ marginTop: 14, fontSize: 13, color: '#b3261e', fontWeight: 600 }}>{err}</div>}
      <button onClick={submit} style={{ marginTop: 22, width: '100%', background: T.primary, color: T.primaryInk, border: 'none', borderRadius: T.radius, padding: '15px', fontWeight: 700, fontSize: 15.5, cursor: 'pointer', fontFamily: T.body }}>
        {initial ? 'Salvar alterações' : `Bloquear ${start}–${end}`}
      </button>
    </SheetShell>
  )
}

// ── BlockDetailSheet ─────────────────────────────────────────────
function BlockDetailSheet({ block, onEdit, onRemove }: { block: TimeBlock; onEdit: ()=>void; onRemove: ()=>Promise<void> | void }) {
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const fmt = (iso: string) => { const [, m, d] = iso.slice(0, 10).split('-'); return `${d}/${m}` }
  const sd = block.start_date.slice(0, 10), ed = block.end_date.slice(0, 10)
  const days = sd === ed ? fmt(sd) : `de ${fmt(sd)} a ${fmt(ed)}`
  return (
    <SheetShell>
      <div style={{ background: `repeating-linear-gradient(45deg,${BLK.bg},${BLK.bg} 8px,${BLK.stripe} 8px,${BLK.stripe} 16px)`, border: `1.5px solid ${BLK.border}`, borderRadius: T.radius, padding: '16px 18px', color: BLK.ink }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, fontWeight: 800, textTransform: 'uppercase', letterSpacing: '.06em' }}>
          <Icon name="moon" size={15} color={BLK.ink} /> Horário bloqueado
        </div>
        <div style={{ fontFamily: T.heading, fontWeight: T.headingWeight, fontSize: 24, marginTop: 6 }}>{block.reason}</div>
        <div style={{ fontSize: 14.5, fontWeight: 700, marginTop: 4 }}>{days} · {block.start_time.slice(0,5)}–{block.end_time.slice(0,5)}</div>
        <div style={{ fontSize: 12.5, marginTop: 6, opacity: 0.85 }}>Nesse período as clientes não conseguem agendar.</div>
      </div>

      <button onClick={onEdit} style={{ marginTop: 16, width: '100%', background: T.primary, color: T.primaryInk, border: 'none', borderRadius: T.radius, padding: 15, fontWeight: 700, fontSize: 15.5, cursor: 'pointer', fontFamily: T.body }}>
        Editar / ajustar horário
      </button>

      {!confirming ? (
        <button onClick={() => setConfirming(true)} style={{ marginTop: 10, width: '100%', background: 'transparent', color: '#b3261e', border: '1.5px solid #e3b4ae', borderRadius: T.radius, padding: 14, fontWeight: 700, fontSize: 15, cursor: 'pointer', fontFamily: T.body }}>
          Remover bloqueio
        </button>
      ) : (
        <div style={{ marginTop: 10, border: '1.5px solid #e3b4ae', background: '#FDF1EF', borderRadius: T.radius, padding: 14 }}>
          <div style={{ fontSize: 14, color: T.ink, fontWeight: 600, lineHeight: 1.45 }}>
            Remover o bloqueio {sd === ed ? 'deste dia' : `${days} (todos os dias)`}? O horário volta a ficar livre pras clientes.
          </div>
          <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
            <button onClick={() => setConfirming(false)} disabled={busy} style={{ flex: 1, background: T.surface, color: T.ink, border: `1px solid ${T.line}`, borderRadius: T.radius, padding: 12, fontWeight: 700, fontSize: 14.5, cursor: 'pointer', fontFamily: T.body }}>Voltar</button>
            <button onClick={async () => { setBusy(true); try { await onRemove() } finally { setBusy(false) } }} disabled={busy}
              style={{ flex: 1, background: '#b3261e', color: '#fff', border: 'none', borderRadius: T.radius, padding: 12, fontWeight: 800, fontSize: 14.5, cursor: busy ? 'wait' : 'pointer', fontFamily: T.body }}>
              {busy ? 'Removendo…' : 'Sim, remover'}
            </button>
          </div>
        </div>
      )}
    </SheetShell>
  )
}

// ── MenuSheet ────────────────────────────────────────────────────
function MenuSheet({ onServices, onPassword, onConfig, onLogout }: { onServices:()=>void; onPassword:()=>void; onConfig:()=>void; onLogout:()=>void }) {
  const row = (icon: string, title: string, sub: string, onClick: ()=>void, danger = false) => (
    <button onClick={onClick} style={{ width: '100%', display: 'flex', alignItems: 'center', gap: 14, textAlign: 'left', background: T.surfaceAlt, border: 'none', cursor: 'pointer', borderRadius: T.radius, padding: '15px 16px', marginBottom: 10, fontFamily: T.body }}>
      <div style={{ width: 44, height: 44, borderRadius: 12, background: T.surface, display: 'flex', alignItems: 'center', justifyContent: 'center', color: danger ? '#c2453b' : T.primary }}><Icon name={icon} size={22} /></div>
      <div style={{ flex: 1 }}>
        <div style={{ fontSize: 15.5, fontWeight: 700, color: danger ? '#c2453b' : T.ink }}>{title}</div>
        <div style={{ fontSize: 12.5, color: T.inkSoft, marginTop: 1 }}>{sub}</div>
      </div>
      <Icon name="chevronRight" size={18} color={T.inkSoft} />
    </button>
  )
  return (
    <SheetShell>
      <div style={{ fontFamily: T.heading, fontWeight: T.headingWeight, fontSize: 23, color: T.ink, marginBottom: 16 }}>Menu</div>
      {row('polish',   'Gerenciar serviços',  'Preços, durações e ativar/desativar',      onServices)}
      {row('calendar', 'Configurações',        'Dias e horários de funcionamento',         onConfig)}
      {row('shield',   'Alterar senha',        'Troque a senha de acesso ao painel',       onPassword)}
      {row('close',    'Sair',                 'Encerrar a sessão',                        onLogout, true)}
    </SheetShell>
  )
}

// ── ConfigSheet ───────────────────────────────────────────────────
const DAY_LABELS = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb']

function getSlug(): string {
  try {
    const token = localStorage.getItem('token') ?? ''
    const payload = JSON.parse(atob(token.split('.')[1]))
    return payload.tenant_slug ?? payload.studio_slug ?? ''
  } catch { return '' }
}

function phoneMaskInput(v: string): string {
  const d = v.replace(/\D/g, '')
  if (d.length <= 2)  return `(${d}`
  if (d.length <= 7)  return `(${d.slice(0,2)}) ${d.slice(2)}`
  if (d.length <= 11) return `(${d.slice(0,2)}) ${d.slice(2,7)}-${d.slice(7)}`
  return `(${d.slice(0,2)}) ${d.slice(2,7)}-${d.slice(7,11)}`
}

function Switch({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} onClick={() => onChange(!on)} style={{
      width: 50, height: 30, borderRadius: 999, border: 'none', cursor: 'pointer', flexShrink: 0, position: 'relative',
      background: on ? T.primary : T.line, transition: 'background .2s',
    }}>
      <span style={{ position: 'absolute', top: 3, left: on ? 23 : 3, width: 24, height: 24, borderRadius: '50%', background: '#fff', boxShadow: '0 1px 3px rgba(0,0,0,.25)', transition: 'left .2s' }} />
    </button>
  )
}

function ConfigSection({ title, hint, right, children }: { title: string; hint?: string; right?: ReactNode; children?: ReactNode }) {
  return (
    <section style={{ borderTop: `1px solid ${T.lineSoft}`, paddingTop: 18, marginTop: 18 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: children ? 14 : 0 }}>
        <div>
          <div style={{ fontSize: 15.5, fontWeight: 800, color: T.ink }}>{title}</div>
          {hint && <p style={{ fontSize: 13, color: T.inkSoft, margin: '3px 0 0', lineHeight: 1.45 }}>{hint}</p>}
        </div>
        {right}
      </div>
      {children}
    </section>
  )
}

/** Hora digitável (HH:MM, de 5 em 5 min) — no celular abre o seletor nativo. */
function TimeField({ value, onChange, label }: { value: string; onChange: (v: string) => void; label: string }) {
  return (
    <input type="time" step={300} value={value} aria-label={label} required
      onChange={e => onChange(e.target.value.slice(0, 5))}
      style={{ ...fldS, fontVariantNumeric: 'tabular-nums' }} />
  )
}

function ConfigSheet({ config, onSave }: { config: StudioConfig; onSave: (c: ConfigUpdate) => Promise<void> }) {
  // work_days é ISO (1=seg … 7=dom), igual ao banco e ao available_slots
  const [days,  setDays]  = useState<number[]>(config.work_days)
  const [start, setStart] = useState(config.work_start)
  const [end,   setEnd]   = useState(config.work_end)
  const [phone, setPhone] = useState(() => {
    // Banco guarda 55+DDD+número; a máscara trabalha só com DDD+número
    const raw = (config.notification_phone ?? '').replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '')
    return raw ? phoneMaskInput(raw) : ''
  })
  const [lunchOn, setLunchOn]       = useState(!!config.lunch_start)
  const [lunchStart, setLunchStart] = useState(config.lunch_start ?? '12:00')
  const [lunchEnd, setLunchEnd]     = useState(config.lunch_end ?? '13:00')
  const [reschedule, setReschedule] = useState(!!config.allow_reschedule)
  const [depositOn, setDepositOn]   = useState((config.deposit_percent ?? 0) > 0)
  const [depositPct, setDepositPct] = useState(config.deposit_percent || 50)
  const [timeout, setTimeoutMin]    = useState(config.payment_timeout_min ?? 30)
  const [payMode, setPayMode]       = useState<'mercadopago' | 'pix_manual'>(config.payment_mode ?? 'mercadopago')
  const [pixKey, setPixKey]         = useState(config.pix_key ?? '')
  const [pixName, setPixName]       = useState(config.pix_receiver_name ?? '')
  const [pixBank, setPixBank]       = useState(config.pix_bank ?? '')
  const [mpToken, setMpToken]       = useState('')
  const [mpSecret, setMpSecret]     = useState('')
  const [bcOn, setBcOn]             = useState(!!config.broadcast_enabled)
  const [bcNote, setBcNote]         = useState(config.broadcast_note ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError]   = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const mpConnected = !!config.mp_access_token

  const slug    = getSlug()
  const bookUrl = `${window.location.origin}/book/${slug}`

  function share() {
    if (navigator.share) {
      navigator.share({ title: 'Agende aqui', url: bookUrl })
    } else {
      navigator.clipboard.writeText(bookUrl)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    }
  }

  function toggleDay(d: number) {
    setDays(prev => prev.includes(d) ? prev.filter(x => x !== d) : [...prev, d].sort())
  }

  async function handleSave() {
    setError(null)
    const hhmm = /^([01]\d|2[0-3]):[0-5]\d$/
    if (!hhmm.test(start) || !hhmm.test(end)) { setError('Preencha os horários de abrir e fechar (ex: 09:00).'); return }
    if (end <= start) { setError('O horário de fechar tem que ser depois do de abrir.'); return }
    if (lunchOn) {
      if (!hhmm.test(lunchStart) || !hhmm.test(lunchEnd)) { setError('Preencha o horário de almoço (ex: 12:00 até 13:00).'); return }
      if (lunchEnd <= lunchStart) { setError('O fim do almoço tem que ser depois do começo.'); return }
      if (lunchStart < start || lunchEnd > end) { setError(`O almoço tem que ficar dentro do expediente (${start}–${end}).`); return }
    }
    if (depositOn && payMode === 'mercadopago' && !mpConnected && !mpToken.trim()) {
      setError('Pra cobrar sinal pelo Mercado Pago, cole o Access Token — ou escolha "PIX na minha chave".'); return
    }
    if (depositOn && payMode === 'pix_manual' && (!pixKey.trim() || !pixName.trim())) {
      setError('Pra cobrar sinal na sua chave, preencha a chave PIX e o nome como aparece no comprovante.'); return
    }
    setSaving(true)
    try {
      await onSave({
        work_days: days, work_start: start, work_end: end,
        notification_phone: phone.replace(/\D/g, '') ? `55${phone.replace(/\D/g, '')}` : '',
        lunch_start: lunchOn ? lunchStart : null, lunch_end: lunchOn ? lunchEnd : null,
        allow_reschedule: reschedule,
        deposit_percent: depositOn ? depositPct : 0,
        payment_timeout_min: payMode === 'mercadopago' ? Math.min(timeout, 30) : timeout,
        payment_mode: payMode, pix_key: pixKey.trim(), pix_receiver_name: pixName.trim(), pix_bank: pixBank.trim(),
        ...(mpToken.trim() ? { mp_access_token: mpToken.trim() } : {}),
        ...(mpSecret.trim() ? { mp_webhook_secret: mpSecret.trim() } : {}),
        broadcast_enabled: bcOn, broadcast_note: bcNote,
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Não foi possível salvar.')
    } finally {
      setSaving(false)
    }
  }

  async function disconnectMp() {
    setSaving(true); setError(null)
    try { await onSave({ mp_access_token: '', mp_webhook_secret: '', deposit_percent: 0 }) }
    catch (err) { setError(err instanceof Error ? err.message : 'Não foi possível desconectar.') }
    finally { setSaving(false) }
  }

  const hint: CSSProperties = { fontSize: 12.5, color: T.inkSoft, margin: '6px 0 0', lineHeight: 1.45 }

  return (
    <SheetShell>
      <div style={{ fontFamily: T.heading, fontWeight: T.headingWeight, fontSize: 23, color: T.ink, marginBottom: 4 }}>Configurações</div>
      <p style={{ fontSize: 12.5, color: T.inkSoft, marginBottom: 20 }}>Horários, avisos e regras de agendamento do estúdio.</p>

      <label style={lblS}>Dias de funcionamento</label>
      <div style={{ display: 'flex', gap: 8, marginBottom: 20, flexWrap: 'wrap' }}>
        {[1,2,3,4,5,6,7].map(d => {
          const on = days.includes(d)
          return (
            <button key={d} onClick={() => toggleDay(d)} aria-pressed={on} style={{
              padding: '9px 14px', borderRadius: 999, cursor: 'pointer', fontFamily: T.body,
              fontSize: 13, fontWeight: 700,
              border: `1px solid ${on ? T.primary : T.line}`,
              background: on ? T.primarySoft : T.surface,
              color: on ? T.primary : T.inkSoft,
            }}>
              {DAY_LABELS[d % 7]}
            </button>
          )
        })}
      </div>

      <div style={{ display: 'flex', gap: 10, marginBottom: 22 }}>
        <div style={{ flex: 1 }}>
          <label style={lblS}>Abre às</label>
          <TimeField value={start} onChange={setStart} label="Abre às" />
        </div>
        <div style={{ flex: 1 }}>
          <label style={lblS}>Fecha às</label>
          <TimeField value={end} onChange={setEnd} label="Fecha às" />
        </div>
      </div>

      <label style={lblS}>WhatsApp para notificações</label>
      <input
        type="tel"
        placeholder="(71) 99999-0001"
        value={phone}
        onChange={e => setPhone(phoneMaskInput(e.target.value))}
        style={{ ...fldS, marginBottom: 6 }}
      />
      <p style={{ fontSize: 11.5, color: T.inkSoft, margin: '0 0 4px' }}>
        Recebe os avisos de agendamento, o resumo do dia (com a receita) e o fechamento às 19h.
      </p>

      <ConfigSection title="Horário de almoço" hint="Some dos horários livres, no site e no WhatsApp."
        right={<Switch on={lunchOn} onChange={setLunchOn} label="Bloquear horário de almoço" />}>
        {lunchOn && (
          <div style={{ display: 'flex', gap: 10 }}>
            <div style={{ flex: 1 }}>
              <label style={lblS}>Das</label>
              <TimeField value={lunchStart} onChange={setLunchStart} label="Almoço das" />
            </div>
            <div style={{ flex: 1 }}>
              <label style={lblS}>Até</label>
              <TimeField value={lunchEnd} onChange={setLunchEnd} label="Almoço até" />
            </div>
          </div>
        )}
      </ConfigSection>

      <ConfigSection title="Clientes podem remarcar"
        hint={reschedule ? 'A cliente troca o horário sozinha (site e WhatsApp).' : 'Desligado: ela só pode cancelar e agendar de novo.'}
        right={<Switch on={reschedule} onChange={setReschedule} label="Permitir remarcação" />} />

      <ConfigSection title="Sinal via PIX" hint="Confirma o horário só depois do pagamento do sinal."
        right={<Switch on={depositOn} onChange={setDepositOn} label="Cobrar sinal" />}>
        {depositOn && (
          <>
            <label style={lblS}>Como você recebe</label>
            <div style={{ display: 'flex', gap: 8, marginBottom: 14, flexWrap: 'wrap' }}>
              {([['pix_manual', 'PIX na minha chave'], ['mercadopago', 'Mercado Pago']] as const).map(([m, lbl]) => {
                const on = payMode === m
                return (
                  <button key={m} type="button" aria-pressed={on} onClick={() => {
                    setPayMode(m)
                    if (m === 'mercadopago' && timeout > 30) setTimeoutMin(30)
                  }} style={{
                    flex: 1, minWidth: 140, padding: '10px 12px', borderRadius: T.radiusSm, cursor: 'pointer', fontFamily: T.body,
                    fontSize: 13.5, fontWeight: 700, border: `1px solid ${on ? T.primary : T.line}`,
                    background: on ? T.primarySoft : T.surface, color: on ? T.primary : T.inkSoft,
                  }}>{lbl}</button>
                )
              })}
            </div>

            <div style={{ display: 'flex', gap: 10 }}>
              <div style={{ flex: 1 }}>
                <label style={lblS}>Valor do sinal</label>
                <select value={depositPct} onChange={e => setDepositPct(Number(e.target.value))} style={fldS}>
                  {[10, 20, 30, 40, 50, 60, 70, 80, 90, 100].map(p => <option key={p} value={p}>{p}% do valor</option>)}
                </select>
              </div>
              <div style={{ flex: 1 }}>
                <label style={lblS}>Prazo pra pagar</label>
                <select value={timeout} onChange={e => setTimeoutMin(Number(e.target.value))} style={fldS}>
                  {(payMode === 'mercadopago' ? [5, 10, 15, 20, 30] : [15, 30, 60, 120, 180, 240])
                    .map(m => <option key={m} value={m}>{m < 60 ? `${m} minutos` : `${m / 60} hora${m > 60 ? 's' : ''}`}</option>)}
                </select>
              </div>
            </div>
            <p style={hint}>Se não pagar no prazo, o horário é liberado e o bot avisa a cliente.</p>

            {payMode === 'pix_manual' ? (
              <>
                <label style={{ ...lblS, marginTop: 16 }}>Sua chave PIX</label>
                <input value={pixKey} onChange={e => setPixKey(e.target.value.slice(0, 140))}
                  placeholder="CPF, celular, e-mail ou chave aleatória" style={fldS} />
                <label style={{ ...lblS, marginTop: 14 }}>Seu nome como aparece no comprovante</label>
                <input value={pixName} onChange={e => setPixName(e.target.value.slice(0, 120))}
                  placeholder="Ex: Michelle Correia da Silva" style={fldS} />
                <label style={{ ...lblS, marginTop: 14 }}>Banco onde você recebe <span style={{ fontWeight: 500, textTransform: 'none', letterSpacing: 0 }}>(opcional)</span></label>
                <input value={pixBank} onChange={e => setPixBank(e.target.value.slice(0, 80))} list="pix-banks"
                  placeholder="Ex: Nubank" style={fldS} />
                <datalist id="pix-banks">
                  {['Nubank', 'Inter', 'PicPay', 'Mercado Pago', 'C6 Bank', 'PagBank', 'Caixa', 'Banco do Brasil', 'Itaú', 'Bradesco', 'Santander', 'Sicoob', 'Sicredi', 'Neon', 'InfinitePay']
                    .map(b => <option key={b} value={b} />)}
                </datalist>
                <p style={hint}>
                  A cliente faz o PIX e manda o print do comprovante pro WhatsApp do bot. O bot confere seu nome,
                  o banco e a chave de destino (quando aparecem), o valor, a data e o código da transação
                  (que não pode ser usado duas vezes) e confirma o horário.
                  Você recebe um aviso pra conferir no extrato — e pode confirmar na mão pelo agendamento.
                </p>
              </>
            ) : (<>
            <label style={{ ...lblS, marginTop: 16 }}>Access Token do Mercado Pago</label>
            {mpConnected && (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, background: T.surfaceAlt, borderRadius: T.radiusSm, padding: '10px 12px', marginBottom: 8, fontSize: 13.5 }}>
                <span><Icon name="check" size={15} color={T.sage} sw={2.4} /> Conectado <span style={{ fontFamily: 'monospace' }}>{config.mp_access_token}</span></span>
                <button type="button" onClick={disconnectMp} disabled={saving} style={{ background: 'none', border: 'none', color: '#8F2A1F', fontWeight: 700, cursor: 'pointer', fontSize: 13, fontFamily: T.body }}>Desconectar</button>
              </div>
            )}
            <input type="password" autoComplete="off" placeholder={mpConnected ? 'Colar novo token (opcional)' : 'APP_USR-…'}
              value={mpToken} onChange={e => setMpToken(e.target.value)} style={fldS} />
            <p style={hint}>No Mercado Pago: Seu negócio → Credenciais de produção → Access Token. Fica guardado criptografado.</p>

            {config.mp_webhook_url && (
              <>
                <label style={{ ...lblS, marginTop: 16 }}>Assinatura secreta do webhook (opcional)</label>
                <input type="password" autoComplete="off" placeholder={config.mp_webhook_secret ? `Configurada ${config.mp_webhook_secret}` : 'Cole a assinatura secreta'}
                  value={mpSecret} onChange={e => setMpSecret(e.target.value)} style={fldS} />
                <p style={hint}>Em Webhooks, use a URL <span style={{ fontFamily: 'monospace', wordBreak: 'break-all' }}>{config.mp_webhook_url}</span> com o evento “Pagamentos”.</p>
              </>
            )}
            {config.secrets_enabled === false && (
              <p style={{ ...hint, color: '#8F2A1F' }}>O servidor ainda não tem SECRETS_KEY: o token não pode ser salvo.</p>
            )}
            </>)}
          </>
        )}
      </ConfigSection>

      <ConfigSection title="Lista semanal no WhatsApp" hint="Toda segunda às 9h, suas clientes recebem os horários livres da semana."
        right={<Switch on={bcOn} onChange={setBcOn} label="Enviar lista semanal" />}>
        {bcOn && (
          <>
            <label style={lblS}>Recado da semana (opcional)</label>
            <textarea value={bcNote} onChange={e => setBcNote(e.target.value.slice(0, 500))} rows={3}
              placeholder="Ex: Semana de promo no banho de gel ✨" style={{ ...fldS, resize: 'vertical', fontFamily: T.body }} />
            <p style={hint}>Vai pra quem agendou nos últimos 6 meses. Quem responder SAIR não recebe mais.</p>
          </>
        )}
      </ConfigSection>

      {error && <div role="alert" style={{ marginTop: 18, background: '#FDECEA', color: '#8F2A1F', borderRadius: T.radiusSm, padding: '10px 12px', fontSize: 13.5 }}>{error}</div>}

      <button onClick={handleSave} disabled={saving || days.length === 0} style={{ marginTop: 22, width: '100%', background: T.primary, color: T.primaryInk, border: 'none', borderRadius: T.radius, padding: '15px', fontWeight: 700, fontSize: 15.5, cursor: 'pointer', fontFamily: T.body, opacity: saving || days.length === 0 ? 0.6 : 1 }}>
        {saving ? 'Salvando…' : 'Salvar configurações'}
      </button>

      {/* Link de agendamento */}
      <div style={{ marginTop: 18, background: T.surfaceAlt, borderRadius: T.radiusSm, padding: '14px 16px' }}>
        <div style={{ fontSize: 11, fontWeight: 700, color: T.inkSoft, textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 8 }}>
          Link das clientes
        </div>
        <div style={{ fontSize: 13, color: T.ink, fontFamily: 'monospace', wordBreak: 'break-all', marginBottom: 12 }}>
          {bookUrl}
        </div>
        <button onClick={share} style={{
          width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
          background: copied ? '#16a34a' : T.surface, color: copied ? '#fff' : T.primary,
          border: `1.5px solid ${copied ? '#16a34a' : T.primary}`,
          borderRadius: T.radiusSm, padding: '11px', fontWeight: 700, fontSize: 14,
          cursor: 'pointer', fontFamily: T.body, transition: 'all .2s',
        }}>
          <Icon name={copied ? 'check' : 'whatsapp'} size={18} color={copied ? '#fff' : T.primary} sw={1.8} />
          {copied ? 'Link copiado!' : 'Compartilhar agenda'}
        </button>
      </div>

      {config.bot_whatsapp_link && config.bot_greeting && (
        <div style={{ marginTop: 12, background: T.sageSoft, borderRadius: T.radiusSm, padding: '14px 16px' }}>
          <div style={{ fontSize: 11, fontWeight: 700, color: T.green, textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 6 }}>
            Assistente no WhatsApp
          </div>
          <p style={{ fontSize: 13, color: T.ink, margin: '0 0 10px', lineHeight: 1.5 }}>
            Cole esta mensagem como <strong>saudação automática</strong> do seu WhatsApp Business (Ferramentas comerciais → Mensagem de saudação) e no Instagram. Suas clientes caem direto na assistente, já no seu estúdio.
          </p>
          <div style={{ fontSize: 12.5, color: T.inkSoft, background: T.surface, borderRadius: 10, padding: '10px 12px', wordBreak: 'break-word', marginBottom: 10 }}>
            {config.bot_greeting}
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <CopyButton text={config.bot_greeting} label="Copiar saudação" />
            <CopyButton text={config.bot_whatsapp_link} label="Copiar só o link" />
          </div>
        </div>
      )}
    </SheetShell>
  )
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false)
  return (
    <button type="button" onClick={async () => {
      try { await navigator.clipboard.writeText(text); setDone(true); setTimeout(() => setDone(false), 2000) } catch { /* sem clipboard */ }
    }} style={{
      flex: 1, background: done ? T.green : T.surface, color: done ? '#fff' : T.green,
      border: `1.5px solid ${T.green}`, borderRadius: T.radiusSm, padding: '10px', fontWeight: 700, fontSize: 13.5,
      cursor: 'pointer', fontFamily: T.body,
    }}>
      {done ? 'Copiado ✓' : label}
    </button>
  )
}

// ── ChangePasswordSheet ───────────────────────────────────────────
function ChangePasswordSheet({ onDone }: { onDone: ()=>void }) {
  const [current, setCurrent]   = useState('')
  const [next, setNext]         = useState('')
  const [confirm, setConfirm]   = useState('')
  const [saving, setSaving]     = useState(false)
  const [error, setError]       = useState<string | null>(null)
  const [show, setShow]         = useState(false)

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    if (next.length < 6)  { setError('Nova senha deve ter ao menos 6 caracteres.'); return }
    if (next !== confirm)  { setError('As senhas não coincidem.'); return }
    setSaving(true)
    try {
      await api.auth.changePassword(current, next)
      onDone()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Erro ao alterar senha.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <SheetShell>
      <div style={{ fontFamily: T.heading, fontWeight: T.headingWeight, fontSize: 23, color: T.ink, marginBottom: 4 }}>Alterar senha</div>
      <p style={{ fontSize: 12.5, color: T.inkSoft, marginBottom: 18 }}>Escolha uma senha forte de pelo menos 6 caracteres.</p>

      {error && <div style={{ background: '#fee2e2', color: '#991b1b', border: '1px solid #fca5a5', borderRadius: T.radiusSm, padding: '10px 14px', fontSize: 14, marginBottom: 14 }}>{error}</div>}

      <form onSubmit={handleSubmit}>
        <label style={lblS}>Senha atual</label>
        <div style={{ position: 'relative', marginBottom: 14 }}>
          <input type={show ? 'text' : 'password'} value={current} onChange={e => setCurrent(e.target.value)} placeholder="••••••••" style={{ ...fldS, paddingRight: 56 }} required />
          <button type="button" onClick={() => setShow(s => !s)} style={{ position: 'absolute', right: 6, top: 6, bottom: 6, width: 44, border: 'none', background: 'transparent', color: T.inkSoft, cursor: 'pointer', fontSize: 11, fontWeight: 700, fontFamily: T.body }}>{show ? 'ocultar' : 'ver'}</button>
        </div>

        <label style={lblS}>Nova senha</label>
        <input type={show ? 'text' : 'password'} value={next} onChange={e => setNext(e.target.value)} placeholder="Mínimo 6 caracteres" style={{ ...fldS, marginBottom: 14 }} required />

        <label style={lblS}>Confirmar nova senha</label>
        <input type={show ? 'text' : 'password'} value={confirm} onChange={e => setConfirm(e.target.value)} placeholder="Repita a nova senha" style={{ ...fldS, borderColor: confirm && confirm !== next ? '#fca5a5' : T.line }} required />

        <button type="submit" disabled={saving} style={{ marginTop: 22, width: '100%', background: T.primary, color: T.primaryInk, border: 'none', borderRadius: T.radius, padding: '15px', fontWeight: 700, fontSize: 15.5, cursor: 'pointer', fontFamily: T.body, opacity: saving ? 0.7 : 1 }}>
          {saving ? 'Salvando…' : 'Salvar nova senha'}
        </button>
      </form>
    </SheetShell>
  )
}

// ── style helpers ────────────────────────────────────────────────
function navBtnS(): CSSProperties  { return { width: 30, height: 30, borderRadius: 999, border: `1px solid ${T.lineSoft}`, background: T.surface, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' } }
