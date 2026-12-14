#!/usr/bin/env bash
# Diagnóstico da recepção de mensagens na Evolution (só leitura; não muda nada).
# Uso na VPS: bash diag-evolution.sh
cd /opt/evo-mcp 2>/dev/null || true
EVO=evolution-api
K=$(grep '^EVOLUTION_API_KEY=' /opt/evo-mcp/.env | cut -d= -f2-)
URL=$(grep '^EVOLUTION_API_URL=' /opt/evo-mcp/.env | cut -d= -f2-)

echo "=== Evolution: container e versões"
docker ps --format '{{.Names}} | {{.Status}} | {{.Image}}' | grep -i evolution
docker exec $EVO node -e "console.log('baileys', require('/evolution/node_modules/baileys/package.json').version)" 2>/dev/null
echo "remendo BLP no messages-recv.js: $(docker exec $EVO grep -c 'REMENDO BLP' /evolution/node_modules/baileys/lib/Socket/messages-recv.js 2>/dev/null)"

echo; echo "=== Config relevante (sem segredos)"
docker exec $EVO printenv | grep -iE '^(DATABASE_SAVE|LOG_LEVEL|CONFIG_SESSION_PHONE|CACHE_REDIS_ENABLED|CACHE_LOCAL_ENABLED|DEL_INSTANCE|QRCODE_LIMIT)' | sort

echo; echo "=== Eventos no log das últimas 6h"
docker logs $EVO --since 6h > /tmp/evo6h.log 2>&1
echo "linhas: $(wc -l < /tmp/evo6h.log)"
grep -oiE 'messages\.upsert|messages\.update|messages\.set|connection\.update|chats\.upsert|contacts\.update|receipt|decrypt|bad mac|no session|stream errored|conflict|logged ?out' /tmp/evo6h.log | tr 'A-Z' 'a-z' | sort | uniq -c | sort -rn

echo; echo "=== Linhas de erro (últimas 6h)"
grep -iE 'error|fail|warn' /tmp/evo6h.log | grep -viE 'CACHE' | cut -c1-200 | tail -12

echo; echo "=== Por instância: estado e últimas mensagens"
for I in "BLP global breno" "Instituto Vert"; do
  E=$(python3 -c 'import sys,urllib.parse;print(urllib.parse.quote(sys.argv[1]))' "$I")
  echo "-- $I: $(curl -s -m 15 -H "apikey: $K" "$URL/instance/connectionState/$E")"
  curl -s -m 30 -X POST -H "apikey: $K" -H 'content-type: application/json' -d '{"page":1,"offset":3}' "$URL/chat/findMessages/$E" |
    python3 -c "
import json,sys,datetime as d
r=json.load(sys.stdin); m=r.get('messages',r); m=m.get('records',m) if isinstance(m,dict) else m
for x in m: print('  ', d.datetime.fromtimestamp(int(x['messageTimestamp'])), 'eu' if x['key'].get('fromMe') else 'recebida', x.get('messageType'))
" 2>&1 | head -4
done

echo; echo "=== Últimas 15 linhas do log"
docker logs $EVO --tail 15 2>&1 | cut -c1-180
