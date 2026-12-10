// Diagnóstico do servidor, para conferir a VPS sem abrir o terminal.
import { readFile } from "node:fs/promises";
import os from "node:os";
import { transcribeConfigFromEnv } from "./transcribe.js";

export const APP_VERSION = (process.env.APP_VERSION ?? "dev").slice(0, 7);
const UPDATE_LOG = process.env.UPDATE_LOG_PATH ?? "/app/host-logs/update.log";
const startedAt = new Date();

const mb = (n: number) => `${Math.round(n / 1024 / 1024)} MB`;

async function tail(path: string, lines: number): Promise<string[] | string> {
  try {
    const txt = await readFile(path, "utf8");
    return txt.trimEnd().split("\n").slice(-lines);
  } catch {
    return "log de atualização ainda não disponível (nenhuma atualização registrada desde a instalação)";
  }
}

/** Considera "no ar" qualquer resposta HTTP do serviço local de transcrição. */
async function reachable(url: string): Promise<string> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    return `respondendo (HTTP ${res.status})`;
  } catch (err) {
    return `fora do ar (${(err as Error).name === "AbortError" ? "sem resposta em 5 s" : (err as Error).message})`;
  } finally {
    clearTimeout(timer);
  }
}

export async function serverDiagnostics() {
  const t = transcribeConfigFromEnv();
  let transcricao: Record<string, string> = { provedor: "desligada" };
  if (t) {
    transcricao = { provedor: t.provider, modelo: t.model };
    if (t.provider === "whisper-local") {
      transcricao.whisper = await reachable(t.url.replace(/\/v1$/, "") + "/docs");
    }
  }
  const mem = process.memoryUsage();
  return {
    versao: APP_VERSION,
    no_ar_desde: startedAt.toISOString(),
    vps: {
      memoria_total: mb(os.totalmem()),
      memoria_livre: mb(os.freemem()),
      nucleos: os.cpus().length,
      carga_1_5_15min: os.loadavg().map((n) => n.toFixed(2)).join(" / "),
    },
    conector_memoria: mb(mem.rss),
    transcricao,
    leitura_de_pdf: "ativa",
    hospedagem: process.env.VERCEL ? "Vercel" : "VPS",
    log_atualizacao: process.env.VERCEL
      ? "não se aplica: a Vercel publica sozinha a cada commit na main"
      : await tail(UPDATE_LOG, 15),
  };
}
