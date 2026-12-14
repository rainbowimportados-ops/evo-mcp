#!/usr/bin/env bash
# Conserta e mostra o conector do WhatsApp na VPS, num comando só.
# Uso na VPS, como root:
#   bash <(curl -fsSL https://raw.githubusercontent.com/rainbowimportados-ops/evo-mcp/main/conector.sh)
# O que faz: liga o conector e o túnel se estiverem parados, testa os dois
# e mostra a URL pronta para colar no ChatGPT ou no Claude.
# Não apaga nada e não mexe na Evolution. Se não houver instalação, roda o instalador.
set -uo pipefail

DIR="/opt/evo-mcp"
REPO="rainbowimportados-ops/evo-mcp"
ok()   { printf '\033[1;32m[ok]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[!]\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31m[x]\033[0m %s\n' "$*"; exit 1; }

[ "$(id -u)" -eq 0 ] || die "Rode como root (entre com: sudo -i)."

if [ ! -f "$DIR/.env" ]; then
  warn "Conector ainda não instalado nesta VPS. Rodando o instalador..."
  exec bash <(curl -fsSL "https://raw.githubusercontent.com/$REPO/main/install.sh")
fi
cd "$DIR" || die "Não consegui abrir $DIR"

envget() { sed -n "s/^$1=//p" .env | head -1 | tr -d '\r'; }
SECRET="$(envget MCP_SECRET)"
TOKEN="$(envget CF_TUNNEL_TOKEN)"
[ -n "$SECRET" ] || die "MCP_SECRET vazio em $DIR/.env"

PROFILE=(); [ -n "$TOKEN" ] && PROFILE=(--profile tunnel)
echo "Ligando o conector${TOKEN:+ e o túnel}..."
docker compose ${PROFILE[@]+"${PROFILE[@]}"} up -d >/dev/null 2>&1 || warn "docker compose deu erro; veja: docker compose logs --tail=30"

# Espera o conector responder (até ~60s)
for _ in $(seq 1 20); do curl -fsS -m 3 http://127.0.0.1:3000/health >/dev/null 2>&1 && break; sleep 3; done
if curl -fsS -m 5 http://127.0.0.1:3000/health >/dev/null 2>&1; then
  ok "Conector respondendo na VPS"
else
  warn "Conector não respondeu. Últimas linhas do log:"
  docker compose logs --tail=15 evo-mcp 2>/dev/null
fi

if [ -z "$TOKEN" ]; then
  warn "Túnel Cloudflare não configurado (CF_TUNNEL_TOKEN vazio em $DIR/.env)."
else
  sleep 5
  LOG="$(docker compose logs --tail=60 cloudflared 2>/dev/null)"
  if echo "$LOG" | grep -q "Registered tunnel connection"; then
    ok "Túnel Cloudflare conectado"
  elif echo "$LOG" | grep -qiE "unauthorized|invalid token|not found"; then
    warn "Token do túnel recusado. Gere um novo em Cloudflare Zero Trust > Networks > Tunnels,"
    warn "troque CF_TUNNEL_TOKEN em $DIR/.env e rode este comando de novo."
  else
    warn "Túnel ainda sem confirmação. Últimas linhas:"; echo "$LOG" | tail -8
  fi
fi

cat <<EOF

------------------------------------------------------------
URL para colar no ChatGPT / Claude (é uma SENHA, não mande a ninguém):

  https://mcp.crmblpglobal.com/mcp/$SECRET

No ChatGPT: Autenticação = "Sem autenticação".
------------------------------------------------------------
EOF
