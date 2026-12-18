// Vigia da recepção de mensagens, rodando dentro do próprio conector (não precisa de console na VPS).
//
// O problema que ele pega: a instância aparece como "conectada" (open), mas o WhatsApp para de entregar
// mensagens a ela. Nada dá erro; só não chega mais mensagem recebida.
//
// O que ele faz, a cada RECEPTION_WATCH_INTERVAL_MIN minutos, no horário ativo:
//   1. Para cada instância conectada, olha quando chegou a última mensagem RECEBIDA (de outra pessoa).
//   2. Se passou de RECEPTION_STALE_HOURS horas, reinicia a conexão da instância (sem QR Code).
//   3. Se depois do reinício continuar parada por mais RECEPTION_ALERT_AFTER_MIN minutos, avisa o dono
//      pelo WhatsApp (de outra instância conectada) que precisa reconectar com QR Code.
//   4. Se uma instância que estava conectada cair (close), avisa também.
// Tudo fica registrado e aparece na ferramenta status_recepcao.

import { asArray } from "./evolution.js";

/** O que o vigia precisa do cliente de WhatsApp (Evolution ou WAHA). */
export interface WatchClient {
  withInstance(name: string): WatchClient;
  findRecentMessages(limit: number): Promise<any>;
  restartInstance(): Promise<any>;
  sendText(number: string, text: string): Promise<any>;
}

const envNum = (name: string, def: number) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : def;
};
const envHour = (name: string, def: number) => {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n >= 0 && n <= 24 ? n : def;
};
const off = (name: string) => /^(0|false|nao|não|no|off)$/i.test(process.env[name]?.trim() ?? "");

export const WATCH = {
  enabled: !off("RECEPTION_WATCH"),
  intervalMin: envNum("RECEPTION_WATCH_INTERVAL_MIN", 10),
  staleHours: envNum("RECEPTION_STALE_HOURS", 4),
  alertAfterMin: envNum("RECEPTION_ALERT_AFTER_MIN", 60),
  restartCooldownMin: envNum("RECEPTION_RESTART_COOLDOWN_MIN", 120),
  alertRepeatHours: envNum("RECEPTION_ALERT_REPEAT_HOURS", 12),
  activeFrom: envHour("RECEPTION_ACTIVE_FROM", 8), // hora local
  activeTo: envHour("RECEPTION_ACTIVE_TO", 22), // hora local (exclusiva)
  timeZone: process.env.RECEPTION_TZ?.trim() || "America/Sao_Paulo",
  // Avisos pelo WhatsApp ficam DESLIGADOS por padrão (pedido do Bê em 15/12). Para ligar: RECEPTION_ALERT=on.
  alert: /^(1|true|sim|yes|on)$/i.test(process.env.RECEPTION_ALERT?.trim() ?? ""),
  // Instâncias ignoradas (separadas por vírgula).
  ignore: (process.env.RECEPTION_IGNORE ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
};

export interface InstanceLike {
  nome: string;
  status: string | null;
  numero: string | null;
  padrao: boolean;
}

interface Incident {
  since: number; // quando detectou a parada
  restartedAt: number | null;
  alertedAt: number | null;
}

interface InstState {
  nome: string;
  status: string | null;
  seenOpen: boolean;
  ultimaRecebida: number | null;
  verificadoEm: number | null;
  ultimoReinicio: number | null;
  reiniciosTotal: number;
  incidente: Incident | null;
  quedaDesde: number | null;
  quedaAlertada: number | null;
  erro: string | null;
}

const states = new Map<string, InstState>();
const events: string[] = [];
let lastTick: number | null = null;
let timer: NodeJS.Timeout | null = null;

function log(msg: string) {
  const line = `${new Date().toISOString()} ${msg}`;
  console.log(`[vigia] ${msg}`);
  events.push(line);
  if (events.length > 50) events.shift();
}

function localHour(d = new Date()): number {
  const h = new Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23", timeZone: WATCH.timeZone }).format(d);
  return Number(h) % 24;
}

function localTime(ms: number | null): string | null {
  if (!ms) return null;
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone: WATCH.timeZone,
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(ms));
}

const norm = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");

function tsMs(ts: unknown): number | null {
  let n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n < 1e12) n *= 1000;
  return n;
}

/** Quando chegou a última mensagem recebida (não enviada por mim) na instância. */
async function lastReceived(e: WatchClient): Promise<number | null> {
  const msgs = asArray(await e.findRecentMessages(40));
  let best: number | null = null;
  for (const m of msgs) {
    if (m?.key?.fromMe) continue;
    const t = tsMs(m?.messageTimestamp);
    if (t && (!best || t > best)) best = t;
  }
  return best;
}

export interface WatchDeps {
  base: WatchClient;
  /** Onde o usuário reconecta pelo QR Code (ex.: "painel do WAHA"). */
  painel?: string;
  listInstances: (force?: boolean) => Promise<InstanceLike[]>;
}

async function sendAlert(deps: WatchDeps, list: InstanceLike[], problema: string, text: string) {
  if (!WATCH.alert) return log(`alerta desligado (RECEPTION_ALERT=off): ${text}`);
  const dono = list.find((i) => i.padrao)?.numero;
  // Envia de uma instância conectada que não seja a com problema; prefere a padrão.
  const remetente =
    list.find((i) => i.padrao && i.status === "open" && i.nome !== problema) ??
    list.find((i) => i.status === "open" && i.nome !== problema);
  if (!dono || !remetente) {
    log(`sem como avisar pelo WhatsApp (dono=${dono ?? "?"}, remetente=${remetente?.nome ?? "nenhum"}): ${text}`);
    return;
  }
  try {
    await deps.base.withInstance(remetente.nome).sendText(dono, text);
    log(`aviso enviado de "${remetente.nome}" para o dono sobre "${problema}"`);
  } catch (err) {
    log(`falha ao enviar aviso: ${(err as Error).message}`);
  }
}

async function tick(deps: WatchDeps) {
  lastTick = Date.now();
  let list: InstanceLike[];
  try {
    list = await deps.listInstances(true);
  } catch (err) {
    log(`não consegui listar as instâncias: ${(err as Error).message}`);
    return;
  }
  const ignore = new Set(WATCH.ignore.map(norm));
  const ativo = (() => {
    const h = localHour();
    return WATCH.activeFrom <= WATCH.activeTo
      ? h >= WATCH.activeFrom && h < WATCH.activeTo
      : h >= WATCH.activeFrom || h < WATCH.activeTo;
  })();
  const now = Date.now();

  for (const inst of list) {
    if (ignore.has(norm(inst.nome))) continue;
    let st = states.get(inst.nome);
    if (!st) {
      st = {
        nome: inst.nome,
        status: inst.status,
        seenOpen: false,
        ultimaRecebida: null,
        verificadoEm: null,
        ultimoReinicio: null,
        reiniciosTotal: 0,
        incidente: null,
        quedaDesde: null,
        quedaAlertada: null,
        erro: null,
      };
      states.set(inst.nome, st);
    }
    st.status = inst.status;

    // ---- instância caiu (estava conectada e agora não está)
    if (inst.status !== "open") {
      if (st.seenOpen) {
        st.quedaDesde ??= now;
        const repetir = !st.quedaAlertada || now - st.quedaAlertada > WATCH.alertRepeatHours * 3600e3;
        if (ativo && now - st.quedaDesde > 15 * 60e3 && repetir) {
          st.quedaAlertada = now;
          await sendAlert(
            deps,
            list,
            inst.nome,
            `⚠️ Vigia do WhatsApp: a instância "${inst.nome}" está desconectada desde ${localTime(st.quedaDesde)}. ` +
              `Abra o ${deps.painel ?? "painel da Evolution"} e reconecte pelo QR Code.`
          );
        }
      }
      continue;
    }
    st.seenOpen = true;
    if (st.quedaDesde) log(`"${inst.nome}" conectada de novo`);
    st.quedaDesde = null;
    st.quedaAlertada = null;

    // ---- recepção
    const e = deps.base.withInstance(inst.nome);
    try {
      st.ultimaRecebida = await lastReceived(e);
      st.verificadoEm = now;
      st.erro = null;
    } catch (err) {
      st.erro = (err as Error).message;
      continue;
    }
    const parado = !st.ultimaRecebida || now - st.ultimaRecebida > WATCH.staleHours * 3600e3;

    if (!parado) {
      if (st.incidente) log(`"${inst.nome}" voltou a receber (última recebida ${localTime(st.ultimaRecebida)})`);
      st.incidente = null;
      continue;
    }
    if (!ativo) continue; // de madrugada é normal não chegar nada

    st.incidente ??= { since: now, restartedAt: null, alertedAt: null };
    const inc = st.incidente;
    const podeReiniciar = !st.ultimoReinicio || now - st.ultimoReinicio > WATCH.restartCooldownMin * 60e3;

    if (!inc.restartedAt && podeReiniciar) {
      try {
        await e.restartInstance();
        inc.restartedAt = now;
        st.ultimoReinicio = now;
        st.reiniciosTotal++;
        log(`"${inst.nome}" sem receber desde ${localTime(st.ultimaRecebida)}: conexão reiniciada`);
      } catch (err) {
        log(`"${inst.nome}" parada, mas o reinício falhou: ${(err as Error).message}`);
        inc.restartedAt = now; // segue para o aviso
      }
      continue;
    }

    const esperou = inc.restartedAt && now - inc.restartedAt > WATCH.alertAfterMin * 60e3;
    const repetir = !inc.alertedAt || now - inc.alertedAt > WATCH.alertRepeatHours * 3600e3;
    if (esperou && repetir) {
      inc.alertedAt = now;
      await sendAlert(
        deps,
        list,
        inst.nome,
        `⚠️ Vigia do WhatsApp: a instância "${inst.nome}" aparece conectada, mas não recebe mensagens desde ` +
          `${localTime(st.ultimaRecebida) ?? "não sei quando"}. Já reiniciei a conexão e não voltou. ` +
          `Se não for só um dia parado, reconecte pelo QR Code no ${deps.painel ?? "painel da Evolution"}.`
      );
    }
  }
}

export function startWatchdog(deps: WatchDeps) {
  if (!WATCH.enabled) {
    console.log("[vigia] desligado (RECEPTION_WATCH=off)");
    return;
  }
  let running = false;
  const run = async () => {
    if (running) return; // nunca duas checagens ao mesmo tempo
    running = true;
    try {
      await tick(deps);
    } catch (err) {
      log(`erro inesperado: ${(err as Error).message}`);
    } finally {
      running = false;
    }
  };
  // Primeira checagem 1 min depois de subir, para a Evolution assentar.
  setTimeout(run, Math.min(60_000, WATCH.intervalMin * 60_000)).unref();
  timer = setInterval(run, WATCH.intervalMin * 60_000);
  timer.unref();
  console.log(
    `[vigia] ligado: a cada ${WATCH.intervalMin} min, parada = ${WATCH.staleHours} h sem receber, ` +
      `horário ${WATCH.activeFrom}h–${WATCH.activeTo}h (${WATCH.timeZone}), avisos ${WATCH.alert ? "ligados" : "desligados"}`
  );
}

export function watchdogStatus() {
  return {
    ligado: WATCH.enabled,
    regras: {
      checa_a_cada_min: WATCH.intervalMin,
      parada_se_sem_receber_ha_horas: WATCH.staleHours,
      horario_ativo: `${WATCH.activeFrom}h às ${WATCH.activeTo}h (${WATCH.timeZone})`,
      avisa_pelo_whatsapp: WATCH.alert,
      ignoradas: WATCH.ignore,
    },
    ultima_checagem: localTime(lastTick),
    instancias: [...states.values()].map((s) => ({
      nome: s.nome,
      status: s.status,
      ultima_mensagem_recebida: localTime(s.ultimaRecebida),
      horas_sem_receber: s.ultimaRecebida ? Math.round(((Date.now() - s.ultimaRecebida) / 3600e3) * 10) / 10 : null,
      situacao:
        s.status !== "open"
          ? s.seenOpen
            ? "desconectada"
            : "desconectada (já estava assim quando o vigia começou)"
          : s.incidente
            ? s.incidente.alertedAt
              ? "parada: reiniciei, não voltou, avisei"
              : s.incidente.restartedAt
                ? "parada: reiniciei, aguardando voltar"
                : "parada"
            : "recebendo normalmente",
      reinicios_desde_que_subiu: s.reiniciosTotal,
      ultimo_reinicio: localTime(s.ultimoReinicio),
      erro: s.erro,
    })),
    ultimos_eventos: events.slice(-15),
  };
}
