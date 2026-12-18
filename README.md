# evo-mcp — WhatsApp (WAHA ou Evolution API) como conector do Claude

Servidor MCP remoto que roda na VPS, na frente do **WAHA** (ou da Evolution API), e deixa o Claude usar o WhatsApp.

## WAHA (padrão quando configurado)

Desde dez/2026 o conector fala com o WAHA em `https://waha.crmblpglobal.com`. As ferramentas são as mesmas;
cada **sessão** do WAHA aparece como uma "instância".

- **Configuração automática:** a atualização automática (`update.sh`, a cada 5 min) procura a chave do WAHA
  no container do WAHA desta VPS (`WAHA_API_KEY` ou `WHATSAPP_API_KEY`), testa em `/api/sessions` e, se
  funcionar, grava no `.env` e reinicia o conector já no WAHA. Não precisa abrir o terminal.
- Se a chave do WAHA estiver guardada como hash (`sha512:...`), ponha a chave original em `WAHA_API_KEY` no `.env`.
- Variáveis: `WAHA_API_URL` (padrão `https://waha.crmblpglobal.com`), `WAHA_API_KEY`, `WAHA_SESSION`
  (sessão padrão; vazio = a primeira conectada), `WAHA_ALLOWED_SESSIONS` (lista opcional, separada por vírgula).
- `WHATSAPP_BACKEND=evolution` no `.env` volta para a Evolution (e impede a configuração automática do WAHA).
  `WHATSAPP_BACKEND=waha` força o WAHA. Sem essa variável, o conector usa o WAHA se houver `WAHA_API_KEY`.
- O vigia da recepção funciona igual no WAHA (reinicia a sessão sem pedir QR Code).

## Ferramentas

| Ferramenta | O que faz |
|---|---|
| `status_whatsapp` | Mostra se a instância está conectada |
| `listar_conversas` | Lista as conversas recentes; filtra por nome/número, só não lidas ou só arquivadas |
| `ler_mensagens` | Lê as últimas mensagens de uma conversa (contato ou grupo) |
| `ver_midia` | Abre fotos/prints (como imagem) e PDFs (texto extraído) de mensagens específicas, ex.: comprovantes |
| `diagnostico_servidor` | Versão em execução, memória da VPS, status da transcrição e log da atualização automática |
| `transcrever_audios` | Baixa e transcreve os áudios de uma conversa (precisa de chave de transcrição, veja abaixo) |
| `buscar_contatos` | Busca contatos por nome ou número |
| `verificar_numero` | Confere se um número tem WhatsApp |
| `enviar_mensagem` | Envia uma mensagem de texto (some se `READ_ONLY=true`) |
| `marcar_como_lida` | Marca como lidas conversas escolhidas, as arquivadas ou os grupos com não lidas (some se `READ_ONLY=true`) |
| `arquivar_conversa` | Arquiva ou desarquiva conversas (some se `READ_ONLY=true`) |
| `listar_instancias` | Lista as instâncias (números) que o conector pode usar, com status e número |

### Várias instâncias (vários números)

Todas as ferramentas aceitam o parâmetro opcional `instancia`: o nome como aparece no manager
(ex.: `Instituto Vert`; maiúsculas, acentos e espaços não importam), uma parte única do nome
ou o número do WhatsApp. Sem ele, tudo vai para a instância padrão do `.env` (`EVOLUTION_INSTANCE`).
Para isso a `EVOLUTION_API_KEY` precisa ser a apikey **global** da Evolution.

Para limitar quais instâncias o Claude pode usar, ponha no `.env` (a padrão sempre fica liberada):

```
EVOLUTION_ALLOWED_INSTANCES=Instituto Vert,COMERCIAL INSTITUTO VERT
```

### Vigia da recepção (roda sozinho, sem console)

O conector vigia as instâncias a cada 10 min, das 8h às 22h (horário de Brasília):

1. Se uma instância **conectada** passar **4 h sem receber nenhuma mensagem**, ele reinicia a conexão dela
   (mantém o pareamento, não pede QR Code).
2. Se continuar parada, a situação fica registrada (veja com `status_recepcao`). Aviso pelo WhatsApp
   é opcional e vem **desligado**; para ligar, `RECEPTION_ALERT=on` no `.env`.

A ferramenta `status_recepcao` mostra a situação de cada instância e os últimos eventos.
Ajustes opcionais no `.env`: `RECEPTION_WATCH=off` (desliga), `RECEPTION_ALERT=on` (manda aviso pelo WhatsApp),
`RECEPTION_STALE_HOURS`, `RECEPTION_WATCH_INTERVAL_MIN`, `RECEPTION_ALERT_AFTER_MIN`,
`RECEPTION_ACTIVE_FROM`/`RECEPTION_ACTIVE_TO` (horas), `RECEPTION_IGNORE` (instâncias separadas por vírgula).

Feito para a **Evolution API v2**. Nenhum segredo fica neste repositório: tudo vai para o `.env` na VPS.

## Instalação (um comando)

Na VPS, como root:

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/rainbowimportados-ops/evo-mcp/main/install.sh)
```

O instalador:
1. instala o Docker, se faltar;
2. baixa o código em `/opt/evo-mcp`;
3. pergunta a instância, a apikey da Evolution e o token do Cloudflare Tunnel (opcional), e gera o segredo do conector;
4. testa a Evolution, sobe os containers e mostra a URL do conector.

Rodar o mesmo comando de novo atualiza o código e mantém o `.env`.

### Consertar e pegar a URL (um comando)

Se o conector ou o túnel caírem, ou para ver a URL de novo, rode na VPS:

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/rainbowimportados-ops/evo-mcp/main/conector.sh)
```

Ele liga o conector e o túnel se estiverem parados, testa os dois e mostra a URL pronta para colar no ChatGPT ou no Claude. Não apaga nada e não faz perguntas. Se o conector não estiver instalado, roda o instalador.

## Transcrição de áudios

A ferramenta `transcrever_audios` baixa o áudio pela Evolution (`/chat/getBase64FromMediaMessage`) e
transcreve com Whisper.

**Padrão, sem chave nenhuma:** o `docker-compose.yml` sobe junto o serviço `whisper`
(whisper-asr-webservice, modelo `small`, na CPU), que roda na própria VPS e só é acessível pela rede
interna do Docker. A atualização automática já sobe ele; não precisa fazer nada. Na primeira vez ele
baixa a imagem e o modelo (alguns minutos e ~2 GB de disco). Depois de 10 minutos parado, o modelo sai
da memória.

Opcional, para ficar mais rápido ou aliviar a VPS, use um serviço externo pondo uma chave no `.env`:

| Variável | Provedor | Modelo padrão |
|---|---|---|
| `GROQ_API_KEY` | Groq | `whisper-large-v3-turbo` |
| `OPENAI_API_KEY` | OpenAI | `whisper-1` |
| `TRANSCRIBE_API_URL` + `TRANSCRIBE_API_KEY` | Qualquer serviço compatível com `/audio/transcriptions` | `whisper-1` |

Outros ajustes: `WHISPER_MODEL` (modelo local: `base` mais leve, `medium` mais preciso),
`TRANSCRIBE_MODEL`, `TRANSCRIBE_LANGUAGE` (padrão `pt`) e `WHISPER_LOCAL_URL=off` (desliga a transcrição local).

Se a Evolution já tiver a transcrição própria ligada, o texto dela é usado direto. As transcrições ficam
em cache na memória do container e o áudio não é salvo em disco.

## Atualização automática

O instalador liga um timer (`evo-mcp-update.timer`) que confere a branch `main` do GitHub a cada 5 minutos.
Se houver commit novo, a VPS baixa, recompila e reinicia sozinha, sem precisar abrir o terminal.
Se a versão nova não responder no `/health`, ela volta para a anterior automaticamente.

```bash
tail -n 20 /opt/evo-mcp/logs/update.log       # o que foi atualizado e quando
systemctl list-timers evo-mcp-update.timer   # próxima verificação
/opt/evo-mcp/update.sh --force               # forçar uma atualização agora
```

## HTTPS com Cloudflare Tunnel

O domínio fica no Cloudflare, então o acesso público é por um túnel, sem abrir porta na VPS.

1. Cloudflare → Zero Trust → Networks → Tunnels → **Create a tunnel** (Cloudflared), nome `evo-mcp`.
2. Copie o token (a parte depois de `--token` no comando que o Cloudflare mostra).
3. Em **Public Hostname**: subdomínio `mcp`, domínio `crmblpglobal.com`, serviço `HTTP` → `evo-mcp:3000`.
4. Na VPS, coloque o token em `CF_TUNNEL_TOKEN` no `/opt/evo-mcp/.env` e rode:
   ```bash
   cd /opt/evo-mcp && docker compose --profile tunnel up -d
   ```

Teste: `https://mcp.crmblpglobal.com/health` deve responder `{"ok":true}`.

## Rodar na Vercel (sem túnel)

O projeto também roda na Vercel (pelo `Dockerfile`), conectando direto na Evolution em `https://evo.crmblpglobal.com`.

1. Vercel → projeto `evo-mcp` → Settings → Environment Variables (Production):
   `EVOLUTION_API_URL`, `EVOLUTION_INSTANCE`, `EVOLUTION_API_KEY`, `MCP_SECRET` (a "senha", 32+ caracteres)
   e, para transcrever áudios, `GROQ_API_KEY` (na Vercel não existe o Whisper local).
2. Settings → Deployment Protection: desligue a Vercel Authentication (senão o Claude/ChatGPT não entram).
3. Faça um Redeploy. Teste `https://evo-mcp-three.vercel.app/health` → `{"ok":true}`.
4. URL do conector (Claude e ChatGPT): `https://evo-mcp-three.vercel.app/mcp/SEU_MCP_SECRET`, sem OAuth.

Se faltar alguma variável, o `/health` responde dizendo qual.

## Adicionar no Claude

1. Customize → Connectors → **Add custom connector**
2. Nome: `WhatsApp`
3. URL: `https://mcp.crmblpglobal.com/mcp/SEU_MCP_SECRET` (o instalador mostra a URL pronta; para ver de novo: `grep MCP_SECRET /opt/evo-mcp/.env`)
4. Deixe OAuth em branco e clique em **Add**

Se a sua conta mostrar a seção **Request headers**, dá para usar `https://mcp.crmblpglobal.com/mcp` com o cabeçalho `Authorization: Bearer SEU_MCP_SECRET`.

## Segurança

- Trate a URL com o segredo como senha: quem tiver ela lê e manda mensagens pelo seu número.
- Se vazar: gere outro com `openssl rand -hex 32`, troque `MCP_SECRET` no `.env`, rode `docker compose --profile tunnel up -d` e recadastre o conector.
- `READ_ONLY=true` tira o envio por completo.
- `MAX_SENDS_PER_HOUR` limita os envios por hora (padrão 30). O contador zera quando o container reinicia.
- Cada envio fica no log (`docker compose logs evo-mcp`), com número e tamanho, sem o texto.
- O servidor instrui o Claude a mostrar destinatário e texto e esperar sua confirmação antes de enviar.

## Comandos úteis

```bash
cd /opt/evo-mcp
docker compose --profile tunnel ps          # status
docker compose logs --tail=50 evo-mcp       # logs
docker compose --profile tunnel restart     # reiniciar
```
