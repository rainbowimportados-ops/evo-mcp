#!/bin/bash
# Desfaz o remendo BLP: volta o arquivo original do Baileys e reinicia a Evolution.
F=/evolution/node_modules/baileys/lib/Socket/messages-recv.js
for C in $(docker ps --format '{{.Names}}'); do
  if docker exec "$C" test -f "$F.orig" 2>/dev/null; then
    docker exec "$C" cp "$F.orig" "$F" && echo "Original restaurado em $C" && docker restart "$C" >/dev/null && echo "Reiniciado $C"
  fi
done
