import { useCallback, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api, PaymentStatus } from "../lib/api";
import { Logo } from "../components/Brand";
import { PixPayment } from "../components/PixPayment";
import { T } from "../theme/terra";

const DOW = ["domingo", "segunda", "terça", "quarta", "quinta", "sexta", "sábado"];
const MON = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];
function whenLabel(date: string, time: string) {
  const [y, m, d] = date.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  return `${DOW[dt.getDay()]}, ${d} de ${MON[m - 1]} às ${time}`;
}

/** /pagar/:id — link do sinal que vai no WhatsApp: chave PIX, contador e "Anexar comprovante". */
export default function Pay() {
  const { id = "" } = useParams();
  const [st, setSt] = useState<PaymentStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try { setSt(await api.appointments.payment(id)); setError(null); }
    catch (err) { setError(err instanceof Error ? err.message : "Não encontrado."); }
  }, [id]);

  useEffect(() => { load(); }, [load]);
  // Enquanto aguarda o sinal, acompanha (a dona pode confirmar no painel, ou o comprovante pelo WhatsApp)
  useEffect(() => {
    if (st?.appointment_status !== "pending") return;
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [st?.appointment_status, load]);

  const when = st ? whenLabel(st.date, st.start_time) : "";
  const card: React.CSSProperties = { background: T.surface, border: `1px solid ${T.line}`, borderRadius: T.radius, padding: "24px 20px", marginTop: 18 };
  const title: React.CSSProperties = { fontFamily: T.heading, fontWeight: 700, fontSize: 30, color: T.ink, lineHeight: 1.1, textAlign: "center" };
  const text: React.CSSProperties = { fontSize: 15, color: T.inkSoft, marginTop: 10, lineHeight: 1.55, textAlign: "center" };

  let body: React.ReactNode;
  if (error) {
    body = <div style={card}><div style={title}>Link não encontrado</div><p style={text}>Confira se o link está completo ou fale com o estúdio.</p></div>;
  } else if (!st) {
    body = <p style={{ ...text, marginTop: 40 }}>Carregando…</p>;
  } else if (st.appointment_status === "confirmed" || st.appointment_status === "completed") {
    body = (
      <div style={card}>
        <div style={{ fontSize: 44, textAlign: "center" }}>✅</div>
        <div style={title}>Horário confirmado!</div>
        <p style={text}>
          {st.services}<br /><strong style={{ color: T.ink }}>{when}</strong><br />
          {st.payment_status === "approved" && st.amount ? <>Sinal de R$ {st.amount.toFixed(2).replace(".", ",")} recebido. </> : null}
          Te esperamos na {st.studio_name} 💅
        </p>
      </div>
    );
  } else if (st.appointment_status === "pending" && st.expires_at && st.amount != null) {
    body = (
      <div style={card}>
        <PixPayment
          appointmentId={id}
          pay={{
            mode: st.mode, amount: st.amount, pix_key: st.pix_key, receiver_name: st.receiver_name,
            pix_code: st.pix_code, pix_qr_base64: st.pix_qr_base64, expires_at: st.expires_at, pay_until: st.pay_until, owner_chat_url: st.owner_chat_url, bot_chat_url: st.bot_chat_url,
          }}
          studioName={st.studio_name}
          serviceNames={st.services}
          when={when}
          expired={false}
          onConfirmed={load}
        />
      </div>
    );
  } else {
    body = (
      <div style={card}>
        <div style={title}>Esse horário não está mais reservado</div>
        <p style={text}>O prazo do sinal terminou ou o agendamento foi cancelado. Se ainda quiser, é só escolher um novo horário.</p>
        <Link to={`/book/${st.studio_slug}`} style={{ display: "block", textAlign: "center", marginTop: 18, background: T.primary, color: T.primaryInk, borderRadius: T.radius, padding: 15, fontWeight: 800, textDecoration: "none" }}>
          Agendar de novo
        </Link>
      </div>
    );
  }

  return (
    <div style={{ minHeight: "100vh", background: T.bg, fontFamily: T.body, padding: "20px 16px 40px" }}>
      <div style={{ maxWidth: 520, margin: "0 auto" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <Logo size={20} to={null} />
          {st && <span style={{ fontSize: 13.5, fontWeight: 700, color: T.inkSoft }}>{st.studio_name}</span>}
        </div>
        {st?.client_first_name && st.appointment_status === "pending" && (
          <p style={{ fontSize: 15, color: T.ink, margin: "18px 0 0" }}>Oi, {st.client_first_name}! 💅</p>
        )}
        {body}
      </div>
    </div>
  );
}
