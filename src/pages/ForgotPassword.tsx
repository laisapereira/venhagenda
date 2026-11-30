import { useState, FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api } from "../lib/api";
import { Icon } from "../components/Icon";
import { AuthLayout, ErrorBox, PasswordField, fieldStyle, labelStyle, primaryButtonStyle } from "../components/Brand";

// Esqueci minha senha: código de 6 dígitos chega no WhatsApp de avisos do estúdio.
export default function ForgotPassword() {
  const navigate = useNavigate();
  const [step, setStep] = useState<"email" | "code">("email");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [showPass, setShowPass] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  async function requestCode(e?: FormEvent) {
    e?.preventDefault();
    setLoading(true);
    setError(null);
    try {
      const { message } = await api.auth.forgotPassword(email);
      setInfo(message);
      setStep("code");
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Não deu pra enviar o código agora.");
    } finally {
      setLoading(false);
    }
  }

  async function resetPassword(e: FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError(null);
    try {
      const { token } = await api.auth.resetPassword(email, code, password);
      localStorage.setItem("token", token);
      const payload = JSON.parse(atob(token.split(".")[1]));
      navigate(`/${payload.tenant_slug ?? payload.studio_slug}/admin`);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Código inválido.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <AuthLayout
      title="Esqueci minha senha"
      sub={step === "email"
        ? "Informe o e-mail do painel. Mandamos um código no WhatsApp de avisos do seu estúdio."
        : "Digite o código que chegou no WhatsApp e escolha uma senha nova."}
      sideTitle={<>Acontece com todo mundo. <span style={{ fontStyle: "italic", color: "#F2C9A8" }}>Em 1 minuto você volta.</span></>}
      sidePoints={[
        "O código chega no WhatsApp cadastrado pra receber os avisos",
        "Vale por 15 minutos",
        "Depois é só entrar com a senha nova",
      ]}
      footer={<>Lembrou? <Link to="/login">Voltar pro login</Link></>}
    >
      {error && <ErrorBox>{error}</ErrorBox>}

      {step === "email" ? (
        <form onSubmit={requestCode} style={{ display: "flex", flexDirection: "column", gap: 20 }}>
          <div>
            <label htmlFor="forgot-email" style={labelStyle}>E-mail</label>
            <input id="forgot-email" style={fieldStyle} type="email" autoComplete="email" placeholder="voce@seuestudio.com"
              value={email} onChange={(e) => setEmail(e.target.value)} required />
          </div>
          <button type="submit" disabled={loading} style={{ ...primaryButtonStyle(loading), marginTop: 6 }}>
            {loading ? "Enviando…" : "Enviar código no WhatsApp"}
            {!loading && <Icon name="arrowRight" size={19} color="currentColor" sw={2.2} />}
          </button>
        </form>
      ) : (
        <form onSubmit={resetPassword} style={{ display: "flex", flexDirection: "column", gap: 20 }}>
          {info && <p style={{ margin: 0, fontSize: 14, lineHeight: 1.5, opacity: 0.8 }}>{info}</p>}
          <div>
            <label htmlFor="forgot-code" style={labelStyle}>Código</label>
            <input id="forgot-code" style={{ ...fieldStyle, letterSpacing: "0.3em", fontSize: 20 }}
              inputMode="numeric" autoComplete="one-time-code" maxLength={6} placeholder="000000"
              value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} required />
          </div>
          <div>
            <label htmlFor="forgot-pass" style={labelStyle}>Nova senha</label>
            <PasswordField id="forgot-pass" value={password} onChange={setPassword} show={showPass}
              onToggle={() => setShowPass((s) => !s)} autoComplete="new-password" placeholder="Mínimo 6 caracteres" />
          </div>
          <button type="submit" disabled={loading || code.length !== 6 || password.length < 6}
            style={{ ...primaryButtonStyle(loading), marginTop: 6 }}>
            {loading ? "Salvando…" : "Salvar e entrar"}
            {!loading && <Icon name="arrowRight" size={19} color="currentColor" sw={2.2} />}
          </button>
          <button type="button" onClick={() => requestCode()} disabled={loading}
            style={{ background: "none", border: "none", padding: 0, cursor: "pointer", color: "inherit",
              textDecoration: "underline", fontSize: 14, alignSelf: "center", opacity: 0.75 }}>
            Não chegou? Enviar de novo
          </button>
        </form>
      )}
    </AuthLayout>
  );
}
