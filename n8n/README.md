# n8n no venhagenda — arquitetura híbrida

O n8n cuida do **canal e da IA**. A API Express cuida das **regras e do dinheiro**.
O n8n nunca escreve no banco: só chama `/api/bot/*` com a `BOT_API_KEY`.

```mermaid
flowchart LR
  C[Cliente no WhatsApp] -->|texto ou áudio| U[UazAPI]
  U -->|webhook| N1

  subgraph n8n [n8n · canal + IA]
    N1[Normaliza mensagem] --> A{É áudio?}
    A -->|sim| T[Baixa áudio + transcreve<br/>gpt-4o-mini-transcribe]
    A -->|não| X
    T --> X[POST /api/bot/context]
    X --> P[Monta prompt com<br/>serviços + regras do estúdio]
    P --> L[LLM interpreta<br/>devolve JSON: action + data]
    L --> Y[POST /api/bot/turn]
  end

  subgraph api [API · fonte da verdade]
    X -.-> S[(Postgres)]
    Y --> R[Regras: almoço, bloqueios,<br/>sinal PIX, sem remarcação]
    R --> S
    R -->|resposta| U
    MP[Mercado Pago] -->|webhook PIX| W[/api/payments/.../webhook/]
    W --> S
  end
```

**Por que dividir assim**

- O LLM **nunca marca horário**. Ele só diz o que a cliente quer (`check_slots`, `create_appointment`, `cancel_appointment`…). Quem confere se o horário existe, marca, cobra sinal e responde é a API, com as mesmas regras do site.
- **Pagamento fica no código.** O webhook do Mercado Pago precisa de assinatura, idempotência (o MP reenvia o mesmo aviso) e transação junto com a reserva do horário. Em nó de n8n isso fica frágil.
- **O n8n faz o que faz bem:** integrar canal, áudio e LLM, e orquestrar envios com intervalo (transmissão semanal), tudo visível e editável no editor.

## Fluxos

| Arquivo | O que faz |
|---|---|
| `venhagenda-bot.json` | Bot de atendimento: webhook da UazAPI → (áudio → texto) → contexto da API → LLM → ação na API. **Imagem ou PDF** (comprovante do sinal) → baixa pela UazAPI e manda o link pra `/api/bot/receipt`; a API lê com o modelo de visão, confere e confirma ou chama a dona. 23 nós (o fluxo antigo tinha 46). |
| `venhagenda-transmissao-semanal.json` | Segunda 09:00: pede a lista à API (horários livres da semana + recado da dona) e envia uma a uma com intervalo de 8–20 s. A API garante 1 rodada por semana e respeita quem respondeu **SAIR**. |
| `legacy/` | Fluxos antigos, só como histórico: o bot v5 fazia SQL direto na tabela `studios` (quebrava depois da migration 003); lembrete e resumo usavam Supabase/Evolution e hoje são cron na API. |

## Como subir

1. **Variáveis do n8n** (já estão no `docker-compose.yaml`): `VENHAGENDA_API_URL`, `BOT_API_KEY`, `UAZAPI_URL` e `N8N_BLOCK_ENV_ACCESS_IN_NODE=false`.
2. **Importe** os dois JSON (menu ⋯ → Import from file).
3. **Credenciais:** *OpenAI account* (tipo OpenAI) e *UazAPI token* — tipo **Header Auth** (padrão do n8n, sem pacote extra), com **Name** `token` e **Value** = token da instância UazAPI. Só os nós "Baixar áudio" e "Baixar arquivo" usam a UazAPI (a leitura do comprovante é na API, com `OPENAI_API_KEY` nas variáveis dela); as respostas saem pela API. Se o n8n não achar a credencial pelo nome ao importar, abra o nó e selecione.
4. **Desative o fluxo antigo** e **ative o novo**. O webhook usa o mesmo caminho do antigo (`…/webhook/uazapi-webhook`), então a URL configurada na UazAPI não muda. O n8n não deixa dois fluxos ativos no mesmo caminho.
5. Em outra instalação, copie a URL de produção do nó **Webhook UazAPI** e configure no painel da UazAPI. O número e a sessão do WhatsApp continuam os mesmos.
6. **Confira um payload real** (aba *Executions*) e ajuste o nó **Normalizar mensagem** se algum campo vier com outro nome. Os nomes seguem o fluxo v5, que já recebia mensagens dessa instância.

**Número central (plano basic):** a mesma instância atende vários estúdios. A API descobre o estúdio por, nesta ordem:
1. `#slug` na mensagem;
2. o nome do estúdio na mensagem (o link da saudação, gerado no painel, já vem com "Quero agendar um horário com a <estúdio>");
3. a conversa das últimas 24 h;
4. o último agendamento da cliente;
5. `BOT_DEFAULT_TENANT` (estúdio padrão do número, útil enquanto só um estúdio usa o número do bot).

**Instância própria (premium):** o estúdio sai direto de `tenants.whatsapp_instance`.

**Chamar a dona:** se a cliente pede pra falar com uma pessoa, ou pergunta algo que o bot não resolve, o LLM devolve `handoff`. A API avisa a dona com um link pra responder direto e silencia o bot **só naquela conversa** por 12 h.

## Testar sem WhatsApp

```bash
curl -X POST "$API/api/bot/context" -H "x-api-key: $BOT_API_KEY" -H "content-type: application/json" \
  -d '{"phone":"71999990000","text":"oi #studio-bella quero fazer mão","push_name":"Ana"}'
```

Os testes de integração da API (`server/test/integration.test.ts`) cobrem o caminho completo do bot com UazAPI e Mercado Pago simulados.
