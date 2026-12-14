#!/usr/bin/env bash
# Desativa o webhook da instância "Instituto Vert" (projeto Supabase pausado) mantendo a configuração
# para poder reativar depois, reinicia a Evolution e confere a recepção. Não imprime URL nem segredos.
EVO=evolution-api
K=$(grep '^EVOLUTION_API_KEY=' /opt/evo-mcp/.env | cut -d= -f2-)
URL=$(grep '^EVOLUTION_API_URL=' /opt/evo-mcp/.env | cut -d= -f2-)
I="Instituto%20Vert"

echo "=== 1) Desativando o webhook da Instituto Vert"
curl -s -m 15 -H "apikey: $K" "$URL/webhook/find/$I" > /root/wh-vert-backup.json
python3 - <<'PY' > /tmp/wh-vert-off.json
import json
w = json.load(open('/root/wh-vert-backup.json')) or {}
print(json.dumps({"webhook": {
    "enabled": False,
    "url": w.get("url") or "",
    "headers": w.get("headers") or {},
    "byEvents": bool(w.get("webhookByEvents")),
    "base64": bool(w.get("webhookBase64")),
    "events": w.get("events") or [],
}}))
PY
curl -s -m 20 -X POST -H "apikey: $K" -H 'content-type: application/json' -d @/tmp/wh-vert-off.json "$URL/webhook/set/$I" \
  | python3 -c "import json,sys; w=json.load(sys.stdin); print('ativo agora:', w.get('enabled', str(w)[:150]))" 2>&1 | cut -c1-200
rm -f /tmp/wh-vert-off.json
echo "(configuração anterior guardada em /root/wh-vert-backup.json para reativar)"

echo; echo "=== 2) Reiniciando o container evolution-api"
docker restart $EVO >/dev/null && echo "reiniciado"
for n in $(seq 1 24); do
  sleep 5
  C=$(curl -sk -o /dev/null -m 5 -w '%{http_code}' "$URL/")
  [ "$C" = "200" ] && { echo "Evolution respondendo após $((n*5))s"; break; }
done
sleep 30

echo; echo "=== 3) Estado e últimas mensagens"
for N in "BLP global breno" "Instituto Vert"; do
  E=$(python3 -c 'import sys,urllib.parse;print(urllib.parse.quote(sys.argv[1]))' "$N")
  echo "-- $N: $(curl -s -m 15 -H "apikey: $K" "$URL/instance/connectionState/$E" | grep -o '"state":"[a-z]*"')"
  curl -s -m 30 -X POST -H "apikey: $K" -H 'content-type: application/json' -d '{"page":1,"offset":3}' "$URL/chat/findMessages/$E" |
    python3 -c "
import json,sys,datetime as d
r=json.load(sys.stdin); m=r.get('messages',r); m=m.get('records',m) if isinstance(m,dict) else m
for x in m: print('  ', d.datetime.fromtimestamp(int(x['messageTimestamp'])), 'eu' if x['key'].get('fromMe') else 'recebida')
" 2>&1 | head -3
done
echo; echo "=== 4) Log desde o reinício"
docker logs $EVO --since 2m 2>&1 | grep -iE 'error|connection|open|upsert' | grep -v CACHE | cut -c1-160 | tail -8
