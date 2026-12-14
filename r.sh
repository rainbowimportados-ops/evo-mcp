#!/bin/bash
# Remendo BLP (evolution-api #2778): confirma as atualizações de Status no Baileys
# dentro do container da Evolution e reinicia o container. Desfazer: bash d.sh
set -u
LOG=/root/remendo-status.log
exec > >(tee -a "$LOG") 2>&1
echo "=== $(date '+%F %T') aplicando remendo"
TMP=$(mktemp /tmp/patch-status.XXXX.cjs)
cat > "$TMP" <<'FIM'
// Remendo: confirma (ack) as atualizações de Status do WhatsApp no Baileys,
// para a Evolution voltar a receber mensagens. Base: evolution-api issue #2778.
// A correção oficial já está no Baileys 7.1.0+, mas a Evolution estável (2.3.7/2.3.8) usa 7.0.0-rc.9.
// Uso: node patch-status.cjs [pasta_do_baileys]   (padrão: /evolution/node_modules/baileys)
const fs = require('fs');
const path = require('path');

const dir = process.argv[2] || '/evolution/node_modules/baileys';
const file = path.join(dir, 'lib', 'Socket', 'messages-recv.js');
const pkgFile = path.join(dir, 'package.json');

function fail(msg) { console.error('ERRO: ' + msg + '\nNada foi alterado.'); process.exit(1); }

if (!fs.existsSync(file)) fail('não achei ' + file);
const version = fs.existsSync(pkgFile) ? JSON.parse(fs.readFileSync(pkgFile, 'utf8')).version : '?';
console.log('Baileys encontrado: versão ' + version);

let src = fs.readFileSync(file, 'utf8');
if (src.includes("'CB:status'") || src.includes('"CB:status"')) {
  console.log('Este Baileys já confirma as atualizações de Status. Nada a fazer.');
  process.exit(0);
}
if (!/const sendMessageAck = async/.test(src)) fail('não achei a função sendMessageAck');
if (!/onUnexpectedError/.test(src)) fail('não achei onUnexpectedError');

const anchor = /^([ \t]*)ws\.on\(['"]CB:notification['"], async \(node\) => \{\r?\n[^\n]*\r?\n[ \t]*\}\);\r?\n/m;
const m = src.match(anchor);
if (!m) fail('não achei o trecho de CB:notification no formato esperado');
const ind = m[1];
const add =
  ind + "// REMENDO BLP: confirma as atualizações de Status (evolution-api #2778)\n" +
  ind + "ws.on('CB:status', (node) => {\n" +
  ind + "    sendMessageAck(node).catch(error => onUnexpectedError(error, 'acking status stanza'));\n" +
  ind + "});\n";

const backup = file + '.orig';
if (!fs.existsSync(backup)) fs.copyFileSync(file, backup);
src = src.replace(anchor, (whole) => whole + add);
fs.writeFileSync(file, src);
console.log('OK: remendo aplicado em ' + file);
console.log('Cópia do original: ' + backup);
if (version !== '7.0.0-rc.9') console.log('Aviso: o remendo foi testado no 7.0.0-rc.9; esta versão é ' + version + '.');
FIM
ACHOU=0
for C in $(docker ps --format '{{.Names}}'); do
  if docker exec "$C" test -f /evolution/node_modules/baileys/lib/Socket/messages-recv.js 2>/dev/null; then
    ACHOU=1
    echo "--- container: $C ($(docker inspect -f '{{.Config.Image}}' "$C"))"
    docker cp "$TMP" "$C":/tmp/patch-status.cjs || { echo "ERRO no docker cp"; continue; }
    if docker exec "$C" node /tmp/patch-status.cjs /evolution/node_modules/baileys \
       && docker exec "$C" node --check /evolution/node_modules/baileys/lib/Socket/messages-recv.js; then
      echo "Linhas do remendo no arquivo: $(docker exec "$C" grep -c 'CB:status' /evolution/node_modules/baileys/lib/Socket/messages-recv.js)"
      echo "Reiniciando $C ..."
      docker restart "$C" >/dev/null && echo "Reiniciado."
    else
      echo "ERRO: remendo não aplicado em $C (nada reiniciado)."
    fi
  fi
done
rm -f "$TMP"
[ "$ACHOU" = 1 ] || echo "ERRO: não achei nenhum container com /evolution/node_modules/baileys"
echo "=== fim. Log em $LOG"
