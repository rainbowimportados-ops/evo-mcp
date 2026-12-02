#!/usr/bin/env bash
# Atualização automática do evo-mcp.
# Roda pelo timer do systemd (evo-mcp-update.timer) a cada 5 minutos:
# se houver commit novo na branch main do GitHub, baixa, recompila e reinicia.
# Se o servidor novo não responder no /health, volta para a versão anterior.
# Também pode ser rodado na mão:  /opt/evo-mcp/update.sh [--force]
set -euo pipefail

REPO="rainbowimportados-ops/evo-mcp"
DIR="/opt/evo-mcp"
VERSION_FILE="$DIR/.version"
LOG="/var/log/evo-mcp-update.log"
FORCE="${1:-}"

log() { printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" | tee -a "$LOG"; }

# Evita duas atualizações ao mesmo tempo
exec 9>/var/lock/evo-mcp-update.lock
flock -n 9 || exit 0

cd "$DIR"
[ -f .env ] || { log "Sem .env em $DIR; rode o install.sh primeiro."; exit 1; }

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

log "Atualizando ${CURRENT:0:7} -> ${LATEST:0:7}"

BACKUP="$(mktemp -d)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP" "$BACKUP"' EXIT

# Guarda a versão atual para poder voltar
cp -a "$DIR/." "$BACKUP/"

# Esvazia a pasta mantendo só o .env e o .version
clean_dir() { find "$DIR" -mindepth 1 -maxdepth 1 ! -name .env ! -name .version -exec rm -rf {} +; }

curl -fsSL -m 120 "https://github.com/$REPO/archive/$LATEST.tar.gz" | tar -xz -C "$TMP" --strip-components=1
[ -f "$TMP/package.json" ] || { log "Download incompleto; tento no próximo ciclo."; exit 0; }
clean_dir
cp -a "$TMP/." "$DIR/"
chmod +x "$DIR/update.sh" "$DIR/install.sh" 2>/dev/null || true

profile_args() {
  if [ -n "$(sed -n 's/^CF_TUNNEL_TOKEN=//p' "$DIR/.env" | head -1)" ]; then echo "--profile tunnel"; fi
}

healthy() {
  for _ in $(seq 1 20); do
    curl -fsS -m 5 http://127.0.0.1:3000/health >/dev/null 2>&1 && return 0
    sleep 3
  done
  return 1
}

# shellcheck disable=SC2046
if docker compose $(profile_args) up -d --build >>"$LOG" 2>&1 && healthy; then
  echo "$LATEST" > "$VERSION_FILE"
  docker image prune -f >/dev/null 2>&1 || true
  log "OK: rodando ${LATEST:0:7}"
else
  log "ERRO: versão ${LATEST:0:7} não subiu. Voltando para ${CURRENT:0:7}."
  clean_dir
  cp -a "$BACKUP/." "$DIR/"
  # shellcheck disable=SC2046
  docker compose $(profile_args) up -d --build >>"$LOG" 2>&1 || true
  # Marca a versão quebrada como vista para não ficar tentando a cada 5 min
  echo "$LATEST" > "$VERSION_FILE"
  log "Rollback concluído. Corrija no GitHub; o próximo commit é aplicado automaticamente."
  exit 1
fi
