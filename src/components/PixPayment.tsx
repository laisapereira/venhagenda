import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { T } from "../theme/terra";

/** O que a tela precisa do sinal — vem do POST /appointments ou do GET /appointments/:id/payment. */
export interface PixPaymentInfo {
  mode?: "mercadopago" | "pix_manual" | null;
  amount: number;
  pix_key?: string | null;
  receiver_name?: string | null;
  pix_code?: string | null;
  pix_qr_base64?: string | null;
  expires_at: string;
  pay_until?: string | null;
  owner_chat_url?: string | null;   // alternativa: mandar o comprovante pra dona
  bot_chat_url?: string | null;     // principal: mandar o comprovante pro bot (ele lê e confirma)
}

const MAX_BYTES = 6 * 1024 * 1024;

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ""));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

/**
 * Tela do sinal: contador, chave PIX (manual) ou copia e cola (Mercado Pago) e,
 * no manual, "Anexar comprovante" — a API lê, confere e confirma na hora.
 */
export function PixPayment({ appointmentId, pay, studioName, serviceNames, when, expired, onRestart, onConfirmed }: {
  appointmentId: string;
  pay: PixPaymentInfo;
  studioName: string;
  serviceNames: string;
  when: string;
  expired: boolean;
  onRestart?: () => void;
  onConfirmed: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [uploading, setUploading] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);

  const left = Math.max(0, new Date(pay.expires_at).getTime() - now);
  // PIX manual pode ter prazo de horas: 1:59:59 em vez de 119:59
  const hh = Math.floor(left / 3600000);
  const mm = String(Math.floor((left % 3600000) / 60000)).padStart(2, "0");
  const ss = String(Math.floor((left % 60000) / 1000)).padStart(2, "0");
  const countdown = hh > 0 ? `${hh}:${mm}:${ss}` : `${mm}:${ss}`;
  const money = (n: number) => `R$ ${n.toFixed(2).replace(".", ",")}`;

  const manual = pay.mode === "pix_manual" && !!pay.pix_key;
  const toCopy = manual ? pay.pix_key : pay.pix_code;
  async function copy() {
    if (!toCopy) return;
    try { await navigator.clipboard.writeText(toCopy); setCopied(true); setTimeout(() => setCopied(false), 2500); } catch { /* sem clipboard */ }
  }

  async function onFile(file: File | undefined) {
    if (!file) return;
    setResult(null);
    if (file.size > MAX_BYTES) { setResult({ ok: false, text: "Arquivo grande demais (máx. 6 MB). Mande um print da tela do comprovante." }); return; }
    setUploading(true);
    try {
      const b64 = await fileToBase64(file);
      const r = await api.appointments.uploadReceipt(appointmentId, b64, file.type || "");
      setResult({ ok: r.confirmed, text: r.message ?? (r.confirmed ? "Sinal confirmado! ✅" : "Não consegui confirmar.") });
      if (r.confirmed) setTimeout(onConfirmed, 1800);
    } catch (err) {
      setResult({ ok: false, text: err instanceof Error ? err.message : "Não consegui enviar agora. Tente de novo." });
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  if (expired || left === 0) {
    return (
      <div style={{ textAlign: "center", paddingTop: 24 }}>
        <div style={{ fontFamily: T.heading, fontWeight: 700, fontSize: 30, color: T.ink, lineHeight: 1.1 }}>O prazo do PIX terminou</div>
        <p style={{ fontSize: 15, color: T.inkSoft, marginTop: 10, lineHeight: 1.5 }}>
          O horário de {when} foi liberado. Se ainda quiser, escolha um novo horário.
        </p>
        {onRestart && (
          <button onClick={onRestart} style={{ marginTop: 22, width: "100%", background: T.primary, color: T.primaryInk, border: "none", borderRadius: T.radius, padding: 16, fontSize: 16, fontWeight: 800, cursor: "pointer", fontFamily: T.body }}>
            Escolher outro horário
          </button>
        )}
      </div>
    );
  }

  return (
    <div style={{ textAlign: "center", paddingTop: 12 }}>
      <div role="timer" style={{ display: "inline-flex", alignItems: "center", gap: 8, background: "#FCEBC7", color: "#7A4A00", fontWeight: 800, fontSize: 13, padding: "6px 14px", borderRadius: 999 }}>
        ⏳ Horário reservado por {countdown}
      </div>
      <div style={{ fontFamily: T.heading, fontWeight: 700, fontSize: 30, color: T.ink, lineHeight: 1.1, marginTop: 14 }}>
        {manual ? "Reserva feita! Falta o comprovante" : "Falta só o sinal"}
      </div>
      <p style={{ fontSize: 15, color: T.inkSoft, marginTop: 8, lineHeight: 1.5 }}>
        {serviceNames} · {when}<br />
        {manual ? (
          <>Seu horário fica <strong style={{ color: T.ink }}>guardado até as {pay.pay_until}</strong>, mas só é
            {" "}<strong style={{ color: T.ink }}>confirmado</strong> quando o comprovante do PIX de{" "}
            <strong style={{ color: T.ink }}>{money(pay.amount)}</strong> chegar. Depois disso o horário é liberado.</>
        ) : (
          <>Pague <strong style={{ color: T.ink }}>{money(pay.amount)}</strong> via PIX até as {pay.pay_until} pra confirmar.</>
        )}
      </p>

      {manual && (
        <>
          <div style={{ marginTop: 18, background: T.surface, border: `1px solid ${T.line}`, borderRadius: T.radiusSm, padding: "14px 16px", textAlign: "left" }}>
            <div style={{ fontSize: 12, fontWeight: 800, letterSpacing: ".06em", textTransform: "uppercase", color: T.inkSoft }}>1 · Faça o PIX pra esta chave</div>
            <div style={{ fontSize: 17, fontWeight: 800, color: T.ink, marginTop: 6, wordBreak: "break-all" }}>{pay.pix_key}</div>
            <div style={{ fontSize: 13.5, color: T.inkSoft, marginTop: 6 }}>
              Valor: <strong style={{ color: T.ink }}>{money(pay.amount)}</strong>
              {pay.receiver_name && <> · em nome de <strong style={{ color: T.ink }}>{pay.receiver_name}</strong></>}
            </div>
            <button onClick={copy} style={{ marginTop: 12, width: "100%", background: copied ? T.sage : T.surfaceAlt, color: copied ? "#fff" : T.ink, border: `1px solid ${copied ? T.sage : T.line}`, borderRadius: T.radius, padding: 13, fontSize: 15, fontWeight: 800, cursor: "pointer", fontFamily: T.body }}>
              {copied ? "Chave copiada ✓" : "Copiar chave PIX"}
            </button>
          </div>

          <div style={{ marginTop: 12, background: T.surface, border: `1px solid ${T.line}`, borderRadius: T.radiusSm, padding: "14px 16px", textAlign: "left" }}>
            <input ref={fileRef} type="file" accept="image/*,application/pdf" style={{ display: "none" }}
              onChange={(e) => onFile(e.target.files?.[0])} />
            {pay.bot_chat_url ? (
              // Principal: o mesmo caminho de quem agenda pelo WhatsApp (o bot lê e confirma)
              <>
                <div style={{ fontSize: 12, fontWeight: 800, letterSpacing: ".06em", textTransform: "uppercase", color: T.inkSoft }}>2 · Mande o comprovante no WhatsApp</div>
                <p style={{ fontSize: 13.5, color: T.inkSoft, margin: "6px 0 0", lineHeight: 1.5 }}>
                  Toque no botão, e na conversa que abrir mande o <strong style={{ color: T.ink }}>comprovante</strong> (print, foto ou PDF).
                  A gente confere e confirma na hora.
                </p>
                <a href={pay.bot_chat_url} target="_blank" rel="noreferrer"
                  style={{ display: "block", boxSizing: "border-box", textAlign: "center", textDecoration: "none", marginTop: 12, width: "100%", background: "#25D366", color: "#fff", borderRadius: T.radius, padding: 15, fontSize: 16, fontWeight: 800, fontFamily: T.body }}>
                  Mandar comprovante no WhatsApp
                </a>
                <p style={{ fontSize: 13, color: T.inkSoft, margin: "12px 0 0", textAlign: "center", lineHeight: 1.5 }}>
                  Está no computador?{" "}
                  <button onClick={() => fileRef.current?.click()} disabled={uploading}
                    style={{ background: "none", border: "none", padding: 0, color: T.primary, fontWeight: 800, fontSize: 13, cursor: uploading ? "wait" : "pointer", fontFamily: T.body, textDecoration: "underline" }}>
                    {uploading ? "Conferindo o comprovante…" : "Anexe o arquivo aqui"}
                  </button>
                </p>
              </>
            ) : (
              <>
                <div style={{ fontSize: 12, fontWeight: 800, letterSpacing: ".06em", textTransform: "uppercase", color: T.inkSoft }}>2 · Anexe o comprovante aqui</div>
                <p style={{ fontSize: 13.5, color: T.inkSoft, margin: "6px 0 0", lineHeight: 1.5 }}>
                  Tire um <strong style={{ color: T.ink }}>print</strong> da tela do comprovante (ou baixe o PDF) e anexe. A gente confere na hora.
                </p>
                <button onClick={() => fileRef.current?.click()} disabled={uploading}
                  style={{ marginTop: 12, width: "100%", background: T.primary, color: T.primaryInk, border: "none", borderRadius: T.radius, padding: 15, fontSize: 16, fontWeight: 800, cursor: uploading ? "wait" : "pointer", fontFamily: T.body, opacity: uploading ? 0.75 : 1 }}>
                  {uploading ? "Conferindo o comprovante…" : "Anexar comprovante"}
                </button>
              </>
            )}
            {!pay.bot_chat_url && pay.owner_chat_url && (
              <p style={{ fontSize: 13, color: T.inkSoft, margin: "12px 0 0", textAlign: "center", lineHeight: 1.5 }}>
                Não conseguiu anexar?{" "}
                <a href={pay.owner_chat_url} target="_blank" rel="noreferrer" style={{ color: T.primary, fontWeight: 800 }}>
                  Mande o comprovante pro WhatsApp da {studioName}
                </a>
              </p>
            )}
            {result && (
              <div role="status" style={{ marginTop: 12, borderRadius: T.radiusSm, padding: "11px 13px", fontSize: 14, lineHeight: 1.5,
                background: result.ok ? "#E6F2EA" : "#FFF7E6", color: result.ok ? "#1F5A36" : "#7A4A00",
                border: `1px solid ${result.ok ? "#B9DBC5" : "#F3D9A4"}` }}>
                {result.text}
              </div>
            )}
          </div>
        </>
      )}

      {!manual && pay.pix_qr_base64 && (
        <img src={`data:image/png;base64,${pay.pix_qr_base64}`} alt="QR code do PIX"
          style={{ width: 220, height: 220, margin: "18px auto 0", display: "block", background: "#fff", borderRadius: 16, padding: 10, border: `1px solid ${T.line}` }} />
      )}

      {!manual && pay.pix_code && (
        <>
          <div style={{ marginTop: 16, background: T.surface, border: `1px solid ${T.line}`, borderRadius: T.radiusSm, padding: "10px 12px", fontSize: 12, fontFamily: "monospace", color: T.inkSoft, wordBreak: "break-all", maxHeight: 64, overflow: "hidden", textAlign: "left" }}>
            {pay.pix_code}
          </div>
          <button onClick={copy} style={{ marginTop: 12, width: "100%", background: copied ? T.sage : T.primary, color: "#fff", border: "none", borderRadius: T.radius, padding: 16, fontSize: 16, fontWeight: 800, cursor: "pointer", fontFamily: T.body }}>
            {copied ? "Código copiado ✓" : "Copiar código PIX"}
          </button>
        </>
      )}
      <p style={{ fontSize: 13.5, color: T.inkSoft, marginTop: 14, lineHeight: 1.5 }}>
        {manual
          ? `Quando o sinal for confirmado, esta tela atualiza sozinha e você recebe a confirmação no WhatsApp da ${studioName}. ✅`
          : "Assim que o pagamento cair, esta tela confirma sozinha e você recebe a confirmação no WhatsApp. ✅"}
      </p>
    </div>
  );
}
