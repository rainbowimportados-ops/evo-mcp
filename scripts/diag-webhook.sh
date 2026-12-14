#!/usr/bin/env bash
# Diagnóstico dos webhooks da Evolution (só leitura). Não imprime URLs completas nem segredos.
EVO=evolution-api
K=$(grep '^EVOLUTION_API_KEY=' /opt/evo-mcp/.env | cut -d= -f2-)
URL=$(grep '^EVOLUTION_API_URL=' /opt/evo-mcp/.env | cut -d= -f2-)

echo "=== Webhook de cada instância"
for I in "BLP global breno" "Instituto Vert" "COMERCIAL INSTITUTO VERT"; do
  E=$(python3 -c 'import sys,urllib.parse;print(urllib.parse.quote(sys.argv[1]))' "$I")
  curl -s -m 15 -H "apikey: $K" "$URL/webhook/find/$E" | python3 -c "
import json,sys,urllib.parse as u
try: w=json.load(sys.stdin) or {}
except Exception: w={}
url=w.get('url') or ''
print('-- $I: ativo=%s host=%s eventos=%s porBase64=%s' % (w.get('enabled'), u.urlparse(url).netloc or '-', len(w.get('events') or []), w.get('webhookBase64')))
"
done
echo; echo "=== Webhook global (env)"
docker exec $EVO printenv | grep -iE '^WEBHOOK_(GLOBAL_ENABLED|REQUEST_TIMEOUT|RETRY)' | sed -E 's/(URL=).*/\1(oculto)/'

echo; echo "=== O host do webhook responde?"
H=$(docker logs $EVO --tail 400 2>&1 | grep -oE "https://[a-z0-9]+\.supabase\.co" | sort -u | head -1)
echo "host: ${H:-nenhum no log}"
[ -n "$H" ] && curl -s -o /dev/null -m 15 -w "HTTP %{http_code} em %{time_total}s\n" "$H/functions/v1/" || true

echo; echo "=== Erros de webhook por dia (log completo do container)"
docker logs $EVO 2>&1 | grep -E 'sendDataWebhook|retryWebhookRequest' -c
docker logs -t $EVO 2>&1 | grep -E 'retryWebhookRequest' | cut -c1-10 | uniq -c | tail -8

echo; echo "=== Última atividade registrada no log (com hora)"
docker logs -t --tail 3 $EVO 2>&1 | cut -c1-30
