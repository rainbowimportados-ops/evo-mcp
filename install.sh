#!/usr/bin/env bash
# Instalador do evo-mcp (WhatsApp/Evolution API como conector do Claude)
# Uso na VPS, como root:
#   bash <(curl -fsSL https://raw.githubusercontent.com/rainbowimportados-ops/evo-mcp/main/install.sh)
# Rodar de novo atualiza o código e mantém o .env existente.
set -euo pipefail

REPO="rainbowimportados-ops/evo-mcp"
DIR="/opt/evo-mcp"
DEFAULT_EVO_URL="https://evo.crmblpglobal.com"

say()  { printf '\n\033[1;32m==> %s\033[0m\n' "$*"; }
warn() { printf '\n\033[1;33m[!] %s\033[0m\n' "$*"; }
die()  { printf '\n\033[1;31m[x] %s\033[0m\n' "$*"; exit 1; }
ask()  { local __v; read -r -p "$1" __v < /dev/tty; printf '%s' "$__v"; }
ask_secret() { local __v; read -r -s -p "$1" __v < /dev/tty; echo > /dev/tty; printf '%s' "$__v"; }

[ "$(id -u)" -eq 0 ] || die "Rode como root."

# ---------- Docker ----------
if ! command -v docker >/dev/null 2>&1; then
  say "Instalando Docker"
  if command -v dnf >/dev/null 2>&1; then
    dnf -y install dnf-plugins-core
    dnf config-manager --add-repo https://download.docker.com/linux/centos/docker-ce.repo
    dnf -y install docker-ce docker-ce-cli containerd.io docker-compose-plugin
  else
    curl -fsSL https://get.docker.com | sh
  fi
fi
systemctl enable --now docker >/dev/null 2>&1 || true
docker compose version >/dev/null 2>&1 || die "docker compose não encontrado. Instale o docker-compose-plugin."

# ---------- Código ----------
say "Baixando o código em $DIR"
mkdir -p "$DIR"
TMP="$(mktemp -d)"
curl -fsSL "https://github.com/$REPO/archive/refs/heads/main.tar.gz" | tar -xz -C "$TMP" --strip-components=1
[ -f "$DIR/.env" ] && cp "$DIR/.env" "$TMP/.env.keep"
cp -a "$TMP/." "$DIR/"
[ -f "$TMP/.env.keep" ] && mv "$DIR/.env.keep" "$DIR/.env"
rm -rf "$TMP"
cd "$DIR"

# ---------- Detecção automática ----------
# Procura a apikey global da Evolution nesta VPS (container Docker ou arquivo .env).
detect_evo_key() {
  local k="" c f
  if command -v docker >/dev/null 2>&1; then
    for c in $(docker ps --format '{{.Names}}' 2>/dev/null); do
      k="$(docker inspect "$c" --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null \
            | sed -n 's/^AUTHENTICATION_API_KEY=//p' | head -1)"
      [ -n "$k" ] && break
    done
  fi
  if [ -z "$k" ]; then
    while IFS= read -r f; do
      k="$(sed -n 's/^AUTHENTICATION_API_KEY=//p' "$f" | head -1 | tr -d "\"'\r")"
      [ -n "$k" ] && break
    done < <(find /root /opt /home /srv /var/www -maxdepth 5 -name '.env' 2>/dev/null)
  fi
  printf '%s' "$k"
}

# Lista as instâncias da Evolution e deixa escolher pelo número.
pick_instance() {
  local url="$1" key="$2" json names n i choice
  json="$(curl -fsS -m 15 -H "apikey: $key" "$url/instance/fetchInstances" 2>/dev/null || true)"
  names="$(printf '%s' "$json" | python3 -c '
import json, sys
try:
    data = json.load(sys.stdin)
except Exception:
    sys.exit(0)
for it in data if isinstance(data, list) else []:
    inst = it.get("instance", it) if isinstance(it, dict) else {}
    name = inst.get("name") or inst.get("instanceName")
    status = inst.get("connectionStatus") or inst.get("status") or ""
    if name:
        print(f"{name}\t{status}")
' 2>/dev/null || true)"
  [ -n "$names" ] || return 0
  n="$(printf '%s\n' "$names" | wc -l)"
  echo "Instâncias encontradas na Evolution:" > /dev/tty
  i=1
  while IFS=$'\t' read -r nm st; do
    printf '  %s) %s  (%s)\n' "$i" "$nm" "$st" > /dev/tty
    i=$((i+1))
  done <<< "$names"
  choice="$(ask "Escolha o número da instância [1]: ")"
  choice="${choice:-1}"
  if [[ "$choice" =~ ^[0-9]+$ ]] && [ "$choice" -ge 1 ] && [ "$choice" -le "$n" ]; then
    printf '%s\n' "$names" | sed -n "${choice}p" | cut -f1
  fi
}

# ---------- .env ----------
if [ ! -f .env ]; then
  say "Configuração (fica só na VPS, em $DIR/.env)"
  EVO_URL="$(ask "URL da Evolution API [$DEFAULT_EVO_URL]: ")"
  EVO_URL="${EVO_URL:-$DEFAULT_EVO_URL}"

  EVO_KEY="$(detect_evo_key)"
  if [ -n "$EVO_KEY" ]; then
    say "API key da Evolution encontrada automaticamente nesta VPS (${#EVO_KEY} caracteres)"
  else
    warn "Não achei a API key automaticamente."
    echo "Cole a API key e aperte Enter. Ela NÃO aparece na tela, nem ao colar (é normal)." > /dev/tty
    EVO_KEY="$(ask_secret "API key da Evolution: ")"
  fi
  [ -n "$EVO_KEY" ] || die "API key é obrigatória."

  EVO_INSTANCE="$(pick_instance "$EVO_URL" "$EVO_KEY")"
  if [ -z "$EVO_INSTANCE" ]; then
    EVO_INSTANCE="$(ask "Nome da instância do WhatsApp (como aparece no manager): ")"
  fi
  [ -n "$EVO_INSTANCE" ] || die "Instância é obrigatória."
  say "Instância escolhida: $EVO_INSTANCE"
  CF_TOKEN="$(ask_secret "Token do Cloudflare Tunnel (Enter para pular por enquanto): ")"
  GROQ_KEY="$(ask_secret "Chave da Groq para transcrever áudios (Enter para usar o Whisper local da VPS): ")"
  SECRET="$(openssl rand -hex 32 2>/dev/null || head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"

  umask 077
  cat > .env <<EOF
EVOLUTION_API_URL=$EVO_URL
EVOLUTION_API_KEY=$EVO_KEY
EVOLUTION_INSTANCE=$EVO_INSTANCE
MCP_SECRET=$SECRET
CF_TUNNEL_TOKEN=$CF_TOKEN
GROQ_API_KEY=$GROQ_KEY
READ_ONLY=false
MAX_SENDS_PER_HOUR=30
DEFAULT_COUNTRY_CODE=55
PORT=3000
EOF
  chmod 600 .env
fi

# Lê o .env literalmente (valores podem ter espaços, ex.: nome da instância)
envget() { sed -n "s/^$1=//p" .env | head -1; }
EVOLUTION_API_URL="$(envget EVOLUTION_API_URL)"
EVOLUTION_API_KEY="$(envget EVOLUTION_API_KEY)"
EVOLUTION_INSTANCE="$(envget EVOLUTION_INSTANCE)"
MCP_SECRET="$(envget MCP_SECRET)"
CF_TUNNEL_TOKEN="$(envget CF_TUNNEL_TOKEN)"
INSTANCE_URLENC="$(python3 -c 'import sys,urllib.parse;print(urllib.parse.quote(sys.argv[1],safe=""))' "$EVOLUTION_INSTANCE")"

# ---------- Teste da Evolution ----------
say "Testando acesso à Evolution"
STATE="$(curl -fsS -m 15 -H "apikey: $EVOLUTION_API_KEY" "$EVOLUTION_API_URL/instance/connectionState/$INSTANCE_URLENC" 2>&1 || true)"
echo "$STATE"
echo "$STATE" | grep -q '"state"' || warn "A Evolution não respondeu como esperado. Confira URL, apikey e instância em $DIR/.env e rode o instalador de novo."

# ---------- Subir ----------
PROFILE_ARGS=()
if [ -n "${CF_TUNNEL_TOKEN:-}" ]; then PROFILE_ARGS=(--profile tunnel); fi
# Versão instalada (aparece no /health e no diagnóstico) e pasta do log de atualização
mkdir -p "$DIR/logs"
APP_VERSION="$(curl -fsSL -m 20 -H 'Accept: application/vnd.github.sha' \
  "https://api.github.com/repos/$REPO/commits/main" 2>/dev/null || true)"
[[ "$APP_VERSION" =~ ^[0-9a-f]{40}$ ]] || APP_VERSION="$(timeout 30 git ls-remote "https://github.com/$REPO.git" refs/heads/main 2>/dev/null | cut -f1 || true)"
export APP_VERSION="${APP_VERSION:-dev}"
rm -f "$DIR/.failed"

say "Subindo os containers"
docker compose "${PROFILE_ARGS[@]}" up -d --build

sleep 3
if curl -fsS -m 5 http://127.0.0.1:3000/health >/dev/null; then
  say "evo-mcp rodando"
else
  warn "O evo-mcp não respondeu. Veja: cd $DIR && docker compose logs --tail=50"
fi

# ---------- Atualização automática ----------
# Registra a versão instalada e liga um timer que confere o GitHub a cada 5 minutos.
if [[ "$APP_VERSION" =~ ^[0-9a-f]{40}$ ]]; then echo "$APP_VERSION" > "$DIR/.version"; else rm -f "$DIR/.version"; fi
chmod +x "$DIR/update.sh"

if command -v systemctl >/dev/null 2>&1; then
  cat > /etc/systemd/system/evo-mcp-update.service <<EOF
[Unit]
Description=Atualiza o evo-mcp a partir do GitHub
After=docker.service network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=$DIR/update.sh
EOF
  cat > /etc/systemd/system/evo-mcp-update.timer <<EOF
[Unit]
Description=Confere atualizações do evo-mcp a cada 5 minutos

[Timer]
OnBootSec=2min
OnUnitActiveSec=5min
Persistent=true

[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload
  systemctl enable --now evo-mcp-update.timer >/dev/null
  say "Atualização automática ligada (a cada 5 min). Log: $DIR/logs/update.log"
else
  ( crontab -l 2>/dev/null | grep -v 'evo-mcp/update.sh'; echo "*/5 * * * * $DIR/update.sh >/dev/null 2>&1" ) | crontab -
  say "Atualização automática ligada via cron (a cada 5 min). Log: $DIR/logs/update.log"
fi

# ---------- Diagnóstico ----------
say "Diagnóstico (pode mandar isto para o Claude; não contém segredos)"
echo "Docker: $(docker --version)"
echo "Containers:"; docker ps --format '  {{.Names}}  {{.Image}}  {{.Ports}}'
echo "Portas 80/443/8080 em uso:"; (ss -ltnp 2>/dev/null | grep -E ':(80|443|8080)\s' || echo "  nenhuma") | sed 's/^/  /'
echo "Tunnel Cloudflare: $([ -n "${CF_TUNNEL_TOKEN:-}" ] && echo configurado || echo 'não configurado ainda')"

cat <<EOF

------------------------------------------------------------
URL do conector para colar no Claude (trate como SENHA):

  https://mcp.crmblpglobal.com/mcp/$MCP_SECRET

Ver de novo depois:  grep MCP_SECRET $DIR/.env
------------------------------------------------------------
EOF
