#!/usr/bin/env bash
# Atualização automática do evo-mcp.
# Roda pelo timer do systemd (evo-mcp-update.timer) a cada 5 minutos:
# se houver commit novo na branch main do GitHub, baixa, recompila e reinicia.
# Se o servidor novo não responder no /health, volta para a versão anterior
# e tenta essa versão de novo nos próximos ciclos (até 3 tentativas).
# Também pode ser rodado na mão:  /opt/evo-mcp/update.sh [--force]
set -euo pipefail

REPO="rainbowimportados-ops/evo-mcp"
DIR="/opt/evo-mcp"
VERSION_FILE="$DIR/.version"
FAILED_FILE="$DIR/.failed"          # "<sha> <tentativas>" da última versão que não subiu
LOG_DIR="$DIR/logs"
LOG="$LOG_DIR/update.log"
MAX_TRIES=3
FORCE="${1:-}"

mkdir -p "$LOG_DIR"
log() { printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" | tee -a "$LOG"; }

# Mantém o log pequeno
if [ -f "$LOG" ] && [ "$(wc -l < "$LOG")" -gt 2000 ]; then
  tail -n 500 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"
fi

# Evita duas atualizações ao mesmo tempo
exec 9>/var/lock/evo-mcp-update.lock
flock -n 9 || exit 0

cd "$DIR"
[ -f .env ] || { log "Sem .env em $DIR; rode o install.sh primeiro."; exit 1; }

# ---------- WAHA: configura sozinho ----------
# Se o WAHA roda nesta VPS e o .env ainda não tem WAHA_API_KEY, pega a chave do container do WAHA,
# confere se ela funciona, grava no .env e reinicia o conector já usando o WAHA.
# Para continuar na Evolution, ponha WHATSAPP_BACKEND=evolution no .env.
WAHA_NOTE="$DIR/.waha-note"
note_once() { # registra no log só quando a mensagem muda (roda a cada 5 min)
  [ "$(cat "$WAHA_NOTE" 2>/dev/null || true)" = "$*" ] && return 0
  printf '%s' "$*" > "$WAHA_NOTE"
  log "$*"
}
detect_waha_key() {
  local k="" c f
  for c in $(docker ps --format '{{.Names}}' 2>/dev/null || true); do
    k="$(docker inspect "$c" --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null \
          | sed -n 's/^WAHA_API_KEY=//p; s/^WHATSAPP_API_KEY=//p' | head -1 || true)"
    [ -n "$k" ] && break
  done
  if [ -z "$k" ]; then
    while IFS= read -r f; do
      [ "$f" = "$DIR/.env" ] && continue
      k="$(sed -n 's/^WAHA_API_KEY=//p; s/^WHATSAPP_API_KEY=//p' "$f" 2>/dev/null | head -1 | tr -d "\"'\r" || true)"
      [ -n "$k" ] && break
    done < <(find /root /opt /home /srv -maxdepth 4 -name '.env' 2>/dev/null || true)
  fi
  printf '%s' "$k"
}
sync_waha_env() {
  grep -qiE '^WHATSAPP_BACKEND=evo' .env && return 0          # escolha explícita pela Evolution
  grep -qE '^WAHA_API_KEY=.' .env && return 0                  # já configurado
  local key url code
  key="$(detect_waha_key)"
  if [ -z "$key" ]; then
    note_once "WAHA: não achei a chave (WAHA_API_KEY) nesta VPS; o conector segue na Evolution."
    return 0
  fi
  case "$key" in
    sha512:*)
      note_once "WAHA: a chave do WAHA está guardada como hash (sha512); ponha a chave original em WAHA_API_KEY no $DIR/.env."
      return 0 ;;
  esac
  url="$(sed -n 's/^WAHA_API_URL=//p' .env | head -1 | tr -d '\r')"
  url="${url:-https://waha.crmblpglobal.com}"
  code="$(curl -s -o /dev/null -w '%{http_code}' -m 15 -H "X-Api-Key: $key" "$url/api/sessions" 2>/dev/null || true)"
  if [ "$code" != "200" ]; then
    note_once "WAHA: achei a chave, mas $url/api/sessions respondeu HTTP ${code:-sem resposta}; o conector segue na Evolution."
    return 0
  fi
  umask 077
  { echo ""; echo "# WAHA (configurado automaticamente pelo update.sh em $(date '+%Y-%m-%d %H:%M'))"
    grep -qE '^WAHA_API_URL=' .env || echo "WAHA_API_URL=$url"
    echo "WAHA_API_KEY=$key"
    grep -qE '^WHATSAPP_BACKEND=' .env || echo "WHATSAPP_BACKEND=waha"
  } >> .env
  if docker compose up -d --force-recreate evo-mcp >/dev/null 2>&1; then
    log "WAHA configurado: o conector agora usa $url (chave lida do container do WAHA)."
  else
    log "WAHA configurado no .env, mas o conector não reiniciou; ele pega na próxima atualização."
  fi
  rm -f "$WAHA_NOTE"
}
sync_waha_env || log "WAHA: erro inesperado ao configurar; tento de novo no próximo ciclo."

LATEST="$(curl -fsSL -m 20 -H 'Accept: application/vnd.github.sha' \
  "https://api.github.com/repos/$REPO/commits/main" 2>/dev/null || true)"
# Alternativa caso a API do GitHub limite ou recuse
if ! [[ "$LATEST" =~ ^[0-9a-f]{40}$ ]] && command -v git >/dev/null 2>&1; then
  LATEST="$(timeout 30 git ls-remote "https://github.com/$REPO.git" refs/heads/main 2>/dev/null | cut -f1 || true)"
fi
if ! [[ "$LATEST" =~ ^[0-9a-f]{40}$ ]]; then
  log "Não consegui consultar o GitHub agora; tento de novo no próximo ciclo."
  exit 0
fi

CURRENT="$(cat "$VERSION_FILE" 2>/dev/null || true)"
if [ "$LATEST" = "$CURRENT" ] && [ "$FORCE" != "--force" ]; then
  exit 0
fi

# Versão que já falhou várias vezes: só tenta de novo com --force ou num commit novo
read -r FAILED_SHA FAILED_TRIES < "$FAILED_FILE" 2>/dev/null || { FAILED_SHA=""; FAILED_TRIES=0; }
if [ "$FAILED_SHA" = "$LATEST" ] && [ "${FAILED_TRIES:-0}" -ge "$MAX_TRIES" ] && [ "$FORCE" != "--force" ]; then
  exit 0
fi

log "Atualizando ${CURRENT:0:7} -> ${LATEST:0:7}"

BACKUP="$(mktemp -d)"
TMP="$(mktemp -d)"
BUILD_OUT="$(mktemp)"
trap 'rm -rf "$TMP" "$BACKUP" "$BUILD_OUT"' EXIT

# Esvazia a pasta mantendo .env, versão, falhas e logs
clean_dir() {
  find "$DIR" -mindepth 1 -maxdepth 1 ! -name .env ! -name .version ! -name .failed ! -name .waha-note ! -name logs -exec rm -rf {} +
}

# Guarda a versão atual para poder voltar (sem o log e o registro de falhas, que nunca voltam atrás)
cp -a "$DIR/." "$BACKUP/"
rm -rf "$BACKUP/logs" "$BACKUP/.failed"

curl -fsSL -m 120 "https://github.com/$REPO/archive/$LATEST.tar.gz" | tar -xz -C "$TMP" --strip-components=1
[ -f "$TMP/package.json" ] || { log "Download incompleto; tento no próximo ciclo."; exit 0; }
clean_dir
cp -a "$TMP/." "$DIR/"
chmod +x "$DIR/update.sh" "$DIR/install.sh" 2>/dev/null || true

profile_args() {
  if [ -n "$(sed -n 's/^CF_TUNNEL_TOKEN=//p' "$DIR/.env" | head -1)" ]; then echo "--profile tunnel"; fi
}

healthy() {
  for _ in $(seq 1 30); do
    curl -fsS -m 5 http://127.0.0.1:3000/health >/dev/null 2>&1 && return 0
    sleep 3
  done
  return 1
}

# Libera memória para a compilação: o Whisper é parado e volta no "up" logo abaixo
docker compose stop whisper >/dev/null 2>&1 || true

export APP_VERSION="$LATEST"
# shellcheck disable=SC2046
if docker compose $(profile_args) up -d --build >"$BUILD_OUT" 2>&1 && healthy; then
  echo "$LATEST" > "$VERSION_FILE"
  rm -f "$FAILED_FILE"
  docker image prune -f >/dev/null 2>&1 || true
  log "OK: rodando ${LATEST:0:7}"
else
  TRIES=1
  [ "$FAILED_SHA" = "$LATEST" ] && TRIES=$(( ${FAILED_TRIES:-0} + 1 ))
  echo "$LATEST $TRIES" > "$FAILED_FILE"
  log "ERRO: versão ${LATEST:0:7} não subiu (tentativa $TRIES de $MAX_TRIES). Últimas linhas:"
  tail -n 25 "$BUILD_OUT" | sed 's/^/    | /' | tee -a "$LOG"
  free -m 2>/dev/null | sed 's/^/    | /' | tee -a "$LOG" || true
  log "Voltando para ${CURRENT:0:7}."
  clean_dir
  cp -a "$BACKUP/." "$DIR/"
  export APP_VERSION="$CURRENT"
  # shellcheck disable=SC2046
  docker compose $(profile_args) up -d --build >>"$LOG" 2>&1 || true
  exit 1
fi
