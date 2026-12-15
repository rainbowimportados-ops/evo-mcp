#!/usr/bin/env bash
# Diagnóstico do travamento da recepção na Evolution (só leitura; não muda nada nem imprime segredos).
# Uso na VPS: curl -sL <raw>/scripts/diag-travamento.sh | bash
EVO=evolution-api
OUT=/root/diag-travamento-$(date +%Y%m%d-%H%M).txt
exec > >(tee "$OUT") 2>&1

echo "=== Containers"
docker ps -a --format '{{.Names}} | {{.Status}}' | grep -iE 'evolution|redis|postgres'
echo "reinícios do evolution-api: $(docker inspect -f '{{.RestartCount}}' $EVO) | iniciado em: $(docker inspect -f '{{.State.StartedAt}}' $EVO)"
free -h | head -2

echo; echo "=== Config que afeta a recepção (sem segredos)"
docker exec $EVO printenv | grep -iE '^(CONFIG_SESSION_PHONE|CACHE_|DATABASE_SAVE|DATABASE_DELETE|LOG_LEVEL|LOG_BAILEYS|WEBHOOK_GLOBAL_ENABLED|CHATWOOT_ENABLED|OPENAI_ENABLED|TYPEBOT_ENABLED|RABBITMQ_ENABLED|S3_ENABLED|QRCODE_LIMIT|DEL_INSTANCE)' \
  | sed -E 's/(URI|URL|KEY|SECRET|PASSWORD)=.*/\1=(oculto)/I' | sort

echo; echo "=== Redis responde?"
R=$(docker ps --format '{{.Names}}' | grep -i redis | head -1)
[ -n "$R" ] && docker exec "$R" redis-cli ping 2>&1 | head -1 && docker exec "$R" redis-cli info memory 2>/dev/null | grep -E 'used_memory_human|maxmemory_human'

echo; echo "=== Eventos no log das últimas 30h (contagem por tipo)"
docker logs $EVO --since 30h > /tmp/evo30h.log 2>&1
echo "linhas: $(wc -l < /tmp/evo30h.log)"
grep -oiE 'messages\.upsert|messages\.update|messages\.set|connection\.update|chats\.(upsert|update)|contacts\.(upsert|update)|presence\.update|offline|history|bad mac|no session|decrypt|stream errored|timed out|timeout|ECONNRESET|ETIMEDOUT|prisma|redis|heap|out of memory|unhandled|rejection' /tmp/evo30h.log \
  | tr 'A-Z' 'a-z' | sort | uniq -c | sort -rn | head -25

echo; echo "=== Mensagens de erro/aviso distintas (últimas 30h, sem CACHE)"
grep -E 'ERROR|WARN|Error|error' /tmp/evo30h.log | grep -v CACHE \
  | sed -E 's/[0-9]{1,2}:[0-9]{2}:[0-9]{2}//; s/[0-9a-f]{8}-[0-9a-f-]{27,}/<id>/g; s/[0-9]{10,}/<n>/g' \
  | cut -c1-170 | sort | uniq -c | sort -rn | head -20

echo; echo "=== Log com hora, em volta do travamento (14/12 entre 09:30 e 12:30, horário de Brasília = 12:30-15:30 UTC)"
docker logs -t $EVO --since 2026-12-14T12:30:00Z --until 2026-12-14T15:30:00Z 2>&1 | grep -v CACHE | grep -iE 'error|warn|connection|close|open|offline|upsert|restart|stream' | cut -c1-170 | tail -30

echo; echo "=== Últimas 25 linhas (sem CACHE)"
docker logs -t --tail 300 $EVO 2>&1 | grep -v -iE 'cache|cached|updateKey|secondsSinceEpoch|messageTimestamp|^\s*[{}]' | cut -c1-170 | tail -25

echo; echo "(relatório salvo em $OUT)"
