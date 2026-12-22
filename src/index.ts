import { timingSafeEqual } from "node:crypto";
import express, { type Request, type Response, type NextFunction } from "express";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  EvolutionClient,
  asArray,
  chatArchived,
  isAudioMessage,
  messageText,
  toJid,
  toSendNumber,
  tsToIso,
} from "./evolution.js";
import { WahaClient } from "./waha.js";
import { mountVertBridge } from "./vert-bridge.js";
import { TRANSCRIBE_NOT_CONFIGURED, transcribeAudio, transcribeConfigFromEnv } from "./transcribe.js";
import { mediaInfo, pdfText, stripDataUrl } from "./media.js";
import { serverDiagnostics, APP_VERSION } from "./diagnostics.js";
import { startWatchdog, watchdogStatus } from "./watchdog.js";

// ---------------- configuração ----------------

// Variável faltando não derruba o servidor: o /health mostra o que falta e o /mcp responde 503.
// (Na Vercel, sair com erro vira só "FUNCTION_INVOCATION_FAILED", sem dizer o motivo.)
const env = (name: string) => process.env[name]?.trim() ?? "";

// Qual servidor de WhatsApp usar: "waha" ou "evolution".
// Sem WHATSAPP_BACKEND, usa o WAHA quando WAHA_API_KEY estiver no .env; senão, a Evolution.
const BACKEND: "waha" | "evolution" = /^waha$/i.test(env("WHATSAPP_BACKEND"))
  ? "waha"
  : /^evo(lution)?$/i.test(env("WHATSAPP_BACKEND"))
    ? "evolution"
    : env("WAHA_API_KEY")
      ? "waha"
      : "evolution";
const BACKEND_NAME = BACKEND === "waha" ? "WAHA" : "Evolution API";

const REQUIRED_VARS: readonly string[] =
  BACKEND === "waha"
    ? ["WAHA_API_KEY", "MCP_SECRET"]
    : ["EVOLUTION_API_URL", "EVOLUTION_API_KEY", "EVOLUTION_INSTANCE", "MCP_SECRET"];
const missingVars = REQUIRED_VARS.filter((n) => !env(n));

const EVOLUTION_API_URL = env("EVOLUTION_API_URL");
const EVOLUTION_API_KEY = env("EVOLUTION_API_KEY");
const WAHA_API_URL = env("WAHA_API_URL") || "https://waha.crmblpglobal.com";
const WAHA_API_KEY = env("WAHA_API_KEY");
// Instância (Evolution) ou sessão (WAHA) padrão. No WAHA, vazio = a primeira sessão conectada.
let DEFAULT_INSTANCE = BACKEND === "waha" ? env("WAHA_SESSION") : env("EVOLUTION_INSTANCE");
const MCP_SECRET = env("MCP_SECRET");
const PORT = Number(process.env.PORT ?? 3000);
const READ_ONLY = /^(1|true|sim|yes)$/i.test(process.env.READ_ONLY ?? "");
const MAX_SENDS_PER_HOUR = Number(process.env.MAX_SENDS_PER_HOUR ?? 30);
const DEFAULT_COUNTRY = process.env.DEFAULT_COUNTRY_CODE ?? "55";

const CONFIG_ERROR: string | null = missingVars.length
  ? `Variáveis de ambiente ausentes: ${missingVars.join(", ")}`
  : MCP_SECRET.length < 32
    ? "MCP_SECRET precisa ter pelo menos 32 caracteres. Gere com: openssl rand -hex 32"
    : null;
if (CONFIG_ERROR) console.error(`Configuração incompleta: ${CONFIG_ERROR}`);

/** Cliente de WhatsApp: Evolution ou WAHA, com as mesmas operações. */
type WaClient = EvolutionClient | WahaClient;

let evo: WaClient =
  BACKEND === "waha"
    ? new WahaClient({ baseUrl: WAHA_API_URL, apiKey: WAHA_API_KEY, session: DEFAULT_INSTANCE || "default" })
    : new EvolutionClient({ baseUrl: EVOLUTION_API_URL, apiKey: EVOLUTION_API_KEY, instance: DEFAULT_INSTANCE });

// ---------------- várias instâncias ----------------

// Opcional: lista (separada por vírgula) das instâncias/sessões que o Claude pode usar além da padrão.
// Vazio = todas as que a chave enxerga.
const ALLOWED_INSTANCES = env(BACKEND === "waha" ? "WAHA_ALLOWED_SESSIONS" : "EVOLUTION_ALLOWED_INSTANCES")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

/** Compara nomes sem acento, maiúsculas, espaços ou pontuação. */
const normName = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");

interface InstanceInfo {
  nome: string;
  status: string | null; // open | connecting | close
  numero: string | null;
  perfil: string | null;
  padrao: boolean;
}

let instanceCache: { at: number; list: InstanceInfo[] } | null = null;

async function listInstances(force = false): Promise<InstanceInfo[]> {
  if (!force && instanceCache && Date.now() - instanceCache.at < 60_000) return instanceCache.list;
  const raw = await evo.fetchInstances();
  const allowed = new Set(ALLOWED_INSTANCES.map(normName));
  let list: InstanceInfo[] = (Array.isArray(raw) ? raw : asArray(raw))
    .map((it: any): InstanceInfo => {
      const i = it?.instance ?? it ?? {};
      const nome = String(it?.name ?? i.instanceName ?? i.name ?? "");
      const owner = String(it?.ownerJid ?? i.owner ?? i.ownerJid ?? "");
      return {
        nome,
        status: it?.connectionStatus ?? i.status ?? i.connectionStatus ?? null,
        numero: owner ? owner.split("@")[0] : null,
        perfil: it?.profileName ?? i.profileName ?? null,
        padrao: false,
      };
    })
    .filter((i: InstanceInfo) => i.nome);

  // WAHA sem WAHA_SESSION: a padrão é a primeira sessão conectada (ou a primeira que existir).
  if (BACKEND === "waha" && !env("WAHA_SESSION") && list.length) {
    const escolhida = list.find((i) => i.status === "open") ?? list[0];
    if (normName(escolhida.nome) !== normName(DEFAULT_INSTANCE)) {
      DEFAULT_INSTANCE = escolhida.nome;
      evo = evo.withInstance(escolhida.nome);
    }
  }
  list = list
    .map((i) => ({ ...i, padrao: normName(i.nome) === normName(DEFAULT_INSTANCE) }))
    .filter((i) => i.padrao || !allowed.size || allowed.has(normName(i.nome)));
  instanceCache = { at: Date.now(), list };
  return list;
}

/**
 * Devolve o cliente da instância pedida (nome, parte única do nome ou número do WhatsApp).
 * Sem 'instancia', usa a padrão (EVOLUTION_INSTANCE / WAHA_SESSION).
 */
async function getEvo(instancia?: string): Promise<WaClient> {
  const pedido = instancia?.trim();
  if (BACKEND === "waha" && !env("WAHA_SESSION")) await listInstances(); // descobre a sessão padrão
  if (!pedido || normName(pedido) === normName(DEFAULT_INSTANCE)) return evo;
  const list = await listInstances();
  const want = normName(pedido);
  const digits = pedido.replace(/\D/g, "");

  let hit = list.find((i) => normName(i.nome) === want);
  if (!hit && digits.length >= 8) {
    const porNumero = list.filter((i) => i.numero && (i.numero.endsWith(digits) || digits.endsWith(i.numero)));
    if (porNumero.length === 1) hit = porNumero[0];
  }
  if (!hit && want) {
    const parcial = list.filter((i) => normName(i.nome).includes(want));
    if (parcial.length > 1) {
      throw new Error(
        `"${pedido}" bate com mais de uma instância: ${parcial.map((i) => `"${i.nome}"`).join(", ")}. Use o nome completo.`
      );
    }
    hit = parcial[0];
  }
  if (!hit) {
    throw new Error(
      `Instância "${pedido}" não encontrada ou não liberada. Disponíveis: ${list.map((i) => `"${i.nome}"`).join(", ")}.`
    );
  }
  return evo.withInstance(hit.nome);
}

const instanciaParam = z
  .string()
  .min(1)
  .optional()
  .describe(
    `Instância do WhatsApp a usar: nome (ex.: "Instituto Vert") ou número. Sem isso usa a padrão (${DEFAULT_INSTANCE ? `"${DEFAULT_INSTANCE}"` : "a primeira sessão conectada"}). ` +
      "Veja as opções com listar_instancias."
  );

const TRANSCRIBE = transcribeConfigFromEnv();
const TRANSCRIBE_LANGUAGE = process.env.TRANSCRIBE_LANGUAGE ?? "pt";

// ---------------- transcrição de áudios (com cache em memória) ----------------

const transcriptCache = new Map<string, string>();
const TRANSCRIPT_CACHE_MAX = 500;

/** Transcrição já pronta: a da própria Evolution (speechToText) ou a do cache. */
function knownTranscript(m: any): string | undefined {
  const id = m?.key?.id ? String(m.key.id) : "";
  const fromEvo = m?.message?.speechToText ?? m?.speechToText;
  if (typeof fromEvo === "string" && fromEvo.trim()) return fromEvo.trim();
  return id ? transcriptCache.get(id) : undefined;
}

async function transcribeMessage(e: WaClient, m: any, jid: string): Promise<string> {
  const known = knownTranscript(m);
  if (known) return known;
  if (!TRANSCRIBE) throw new Error(TRANSCRIBE_NOT_CONFIGURED);
  const id = String(m.key.id);
  const media = await e.getBase64FromMediaMessage({
    remoteJid: m.key.remoteJid ?? jid,
    fromMe: !!m.key.fromMe,
    id,
  });
  if (!media?.base64) throw new Error(`O ${BACKEND_NAME} não devolveu o arquivo do áudio (pode ter expirado).`);
  const mimetype = media.mimetype ?? m?.message?.audioMessage?.mimetype ?? "audio/ogg";
  const text = await transcribeAudio(TRANSCRIBE, media.base64, mimetype, TRANSCRIBE_LANGUAGE);
  if (transcriptCache.size >= TRANSCRIPT_CACHE_MAX) {
    const oldest = transcriptCache.keys().next().value;
    if (oldest !== undefined) transcriptCache.delete(oldest);
  }
  transcriptCache.set(id, text);
  return text;
}

// ---------------- limite de envios (freio de segurança) ----------------

const sendLog: number[] = [];
function canSend(): boolean {
  const cutoff = Date.now() - 60 * 60 * 1000;
  while (sendLog.length && sendLog[0] < cutoff) sendLog.shift();
  return sendLog.length < MAX_SENDS_PER_HOUR;
}

// ---------------- helpers de resposta ----------------

const ok = (data: unknown) => ({
  content: [{ type: "text" as const, text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }],
});
const fail = (msg: string) => ({ content: [{ type: "text" as const, text: msg }], isError: true });

async function safe<T>(fn: () => Promise<T>) {
  try {
    return ok(await fn());
  } catch (err) {
    return fail((err as Error).message);
  }
}

function contactName(c: any): string {
  return c?.pushName ?? c?.name ?? c?.verifiedName ?? c?.notify ?? "";
}

interface ChatInfo {
  nome: string | null;
  jid: string;
  grupo: boolean;
  nao_lidas: number;
  arquivada: boolean | null; // null = a Evolution não informou
  ultima_atividade: string | null;
  ultima_mensagem?: string;
}

async function loadChats(e: WaClient): Promise<ChatInfo[]> {
  const chats = asArray(await e.findChats());
  return chats.map((c: any) => ({
    nome: contactName(c) || null,
    jid: c.remoteJid ?? c.id,
    grupo: String(c.remoteJid ?? c.id ?? "").endsWith("@g.us"),
    nao_lidas: Number(c.unreadCount ?? c.unreadMessages ?? 0) || 0,
    arquivada: chatArchived(c),
    ultima_atividade: tsToIso(c.updatedAt ?? c.lastMessage?.messageTimestamp ?? c.conversationTimestamp),
    ultima_mensagem: c.lastMessage ? messageText(c.lastMessage).slice(0, 200) : undefined,
  }));
}

const ARCHIVE_UNKNOWN =
  `O ${BACKEND_NAME} não está informando quais conversas estão arquivadas (nenhuma conversa veio com essa ` +
  "marcação). Use o filtro por grupos ou passe os contatos/JIDs diretamente.";

/** Marca como lidas as mensagens recebidas mais recentes de uma conversa. */
async function markChatRead(e: WaClient, jid: string, unread: number): Promise<number> {
  const limit = Math.min(Math.max(unread, 1), 100);
  const msgs = asArray(await e.findMessages(jid, limit));
  // A Evolution às vezes devolve a mesma mensagem duas vezes; a API recusa IDs repetidos.
  const seen = new Set<string>();
  const keys = msgs
    .filter((m: any) => m?.key?.id && !m.key.fromMe)
    .map((m: any) => ({ remoteJid: m.key.remoteJid ?? jid, fromMe: false, id: String(m.key.id) }))
    .filter((k) => (seen.has(k.id) ? false : (seen.add(k.id), true)));
  if (!keys.length) return 0;
  await e.markMessageAsRead(keys);
  return keys.length;
}

// ---------------- servidor MCP ----------------

function buildServer(): McpServer {
  const server = new McpServer(
    { name: "evolution-whatsapp", version: "1.0.0" },
    {
      instructions:
        `Acesso ao WhatsApp do usuário pelo ${BACKEND_NAME}. Instância padrão: ${DEFAULT_INSTANCE ? `"${DEFAULT_INSTANCE}"` : "a primeira sessão conectada"}. ` +
        "Há outras instâncias (outros números): veja com listar_instancias e passe 'instancia' nas ferramentas; " +
        "sem 'instancia' tudo vai para a padrão. Quando o usuário falar de um número ou empresa específica, use a instância dela. " +
        "Use as ferramentas de leitura livremente. Antes de usar enviar_mensagem, mostre ao usuário a instância (de qual número sai), o " +
        "destinatário e o texto exatos e espere a confirmação dele. Nunca envie a mesma mensagem para " +
        "vários contatos em massa." +
        (READ_ONLY ? " Este servidor está em modo somente leitura: não há envio." : ""),
    }
  );

  server.registerTool(
    "status_whatsapp",
    {
      title: "Status da conexão do WhatsApp",
      description: `Mostra se a instância do WhatsApp no ${BACKEND_NAME} está conectada (open), conectando ou desconectada.`,
      inputSchema: { instancia: instanciaParam },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ instancia }) => safe(async () => (await getEvo(instancia)).connectionState())
  );

  server.registerTool(
    "listar_instancias",
    {
      title: "Listar instâncias do WhatsApp",
      description:
        `Lista as instâncias (números de WhatsApp; no WAHA, as sessões) do ${BACKEND_NAME} que este conector pode usar, com status ` +
        "(open = conectada, close = desconectada), número e nome do perfil. Use o nome no parâmetro 'instancia' das outras ferramentas.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () =>
      safe(async () => {
        const instancias = await listInstances(true);
        return { servidor: BACKEND_NAME, padrao: DEFAULT_INSTANCE || null, instancias };
      })
  );

  server.registerTool(
    "listar_conversas",
    {
      title: "Listar conversas",
      description:
        "Lista as conversas mais recentes do WhatsApp, com nome, número/JID, não lidas, se está arquivada " +
        "(null quando o servidor não informa) e data da última atividade. Use 'busca' para filtrar por nome ou número.",
      inputSchema: {
        limite: z.number().int().min(1).max(100).default(20).describe("Quantas conversas retornar (1-100)"),
        busca: z.string().optional().describe("Filtra por parte do nome ou do número"),
        somente_nao_lidas: z.boolean().default(false).describe("Retorna só conversas com mensagens não lidas"),
        somente_arquivadas: z.boolean().default(false).describe("Retorna só conversas arquivadas"),
        instancia: instanciaParam,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ limite, busca, somente_nao_lidas, somente_arquivadas, instancia }) =>
      safe(async () => {
        const e = await getEvo(instancia);
        let list = await loadChats(e);
        const termo = busca?.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
        if (termo) {
          list = list.filter((c) =>
            `${c.nome ?? ""}${c.jid ?? ""}`.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "").includes(termo)
          );
        }
        if (somente_nao_lidas) list = list.filter((c) => c.nao_lidas > 0);
        if (somente_arquivadas) {
          if (!list.some((c) => c.arquivada !== null)) throw new Error(ARCHIVE_UNKNOWN);
          list = list.filter((c) => c.arquivada === true);
        }
        list.sort((a, b) => (b.ultima_atividade ?? "").localeCompare(a.ultima_atividade ?? ""));
        return { instancia: e.instance, total_encontrado: list.length, conversas: list.slice(0, limite) };
      })
  );

  server.registerTool(
    "ler_mensagens",
    {
      title: "Ler mensagens de uma conversa",
      description:
        "Lê as mensagens mais recentes de uma conversa. Aceita número com DDD (ex.: 16999990000), " +
        "com DDI (5516999990000) ou o JID retornado por listar_conversas (inclusive grupos @g.us).",
      inputSchema: {
        contato: z.string().min(3).describe("Número ou JID da conversa"),
        limite: z.number().int().min(1).max(100).default(20).describe("Quantas mensagens retornar (1-100)"),
        instancia: instanciaParam,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ contato, limite, instancia }) =>
      safe(async () => {
        const e = await getEvo(instancia);
        const jid = toJid(contato, DEFAULT_COUNTRY);
        const msgs = asArray(await e.findMessages(jid, limite));
        const out = msgs
          .map((m: any) => {
            const audio = isAudioMessage(m);
            const transcricao = audio ? knownTranscript(m) : undefined;
            return {
              id: m.key?.id ?? null,
              data: tsToIso(m.messageTimestamp),
              de: m.key?.fromMe ? "eu" : m.pushName ?? m.key?.participant ?? jid,
              tipo: m.messageType,
              texto: transcricao ? `[áudio transcrito] ${transcricao}` : messageText(m),
              ...(audio ? { duracao_s: Number(m.message?.audioMessage?.seconds) || null } : {}),
            };
          })
          .sort((a, b) => (a.data ?? "").localeCompare(b.data ?? ""));
        return { instancia: e.instance, jid, quantidade: out.length, mensagens: out };
      })
  );

  server.registerTool(
    "transcrever_audios",
    {
      title: "Transcrever áudios de uma conversa",
      description:
        "Baixa e transcreve (em texto) os áudios/mensagens de voz de uma conversa. Por padrão transcreve os " +
        "áudios entre as últimas 'limite' mensagens; passe 'ids' (o campo id de ler_mensagens) para áudios " +
        "específicos. Use 'somente_recebidos' para ignorar os áudios que o próprio usuário mandou. " +
        "Devolve a conversa em ordem, com os áudios já transcritos no lugar.",
      inputSchema: {
        contato: z.string().min(3).describe("Número ou JID da conversa"),
        limite: z.number().int().min(1).max(100).default(30).describe("Quantas mensagens recentes olhar (1-100)"),
        ids: z.array(z.string().min(1)).max(20).optional().describe("IDs de mensagens de áudio específicas"),
        somente_recebidos: z.boolean().default(false).describe("Transcreve só os áudios recebidos"),
        max_audios: z.number().int().min(1).max(20).default(10).describe("Máximo de áudios por chamada"),
        instancia: instanciaParam,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ contato, limite, ids, somente_recebidos, max_audios, instancia }) =>
      safe(async () => {
        const e = await getEvo(instancia);
        const jid = toJid(contato, DEFAULT_COUNTRY);
        const msgs = asArray(await e.findMessages(jid, ids?.length ? 100 : limite)).sort((a: any, b: any) =>
          (tsToIso(a.messageTimestamp) ?? "").localeCompare(tsToIso(b.messageTimestamp) ?? "")
        );
        const wanted = ids?.length ? new Set(ids) : null;
        const isTarget = (m: any) =>
          isAudioMessage(m) &&
          m?.key?.id &&
          (!wanted || wanted.has(String(m.key.id))) &&
          (!somente_recebidos || !m.key.fromMe);

        const targets = msgs.filter(isTarget);
        if (!targets.length) {
          throw new Error(
            wanted ? "Nenhum áudio com esses IDs nas últimas 100 mensagens." : "Nenhum áudio nas mensagens olhadas."
          );
        }
        const chosen = targets.slice(-max_audios);
        const chosenIds = new Set(chosen.map((m: any) => String(m.key.id)));

        const transcripts = new Map<string, { texto?: string; erro?: string }>();
        for (const m of chosen) {
          try {
            transcripts.set(String(m.key.id), { texto: await transcribeMessage(e, m, jid) });
          } catch (err) {
            transcripts.set(String(m.key.id), { erro: (err as Error).message });
          }
        }

        const conversa = (wanted ? chosen : msgs).map((m: any) => {
          const id = m?.key?.id ? String(m.key.id) : null;
          const t = id && chosenIds.has(id) ? transcripts.get(id) : undefined;
          return {
            id,
            data: tsToIso(m.messageTimestamp),
            de: m.key?.fromMe ? "eu" : m.pushName ?? m.key?.participant ?? jid,
            tipo: m.messageType,
            texto: t?.texto !== undefined ? `[áudio transcrito] ${t.texto || "(áudio sem fala)"}` : messageText(m),
            ...(t?.erro ? { erro_transcricao: t.erro } : {}),
            ...(isAudioMessage(m) ? { duracao_s: Number(m.message?.audioMessage?.seconds) || null } : {}),
          };
        });

        console.log(`[transcrição] ${new Date().toISOString()} -> ${chosen.length} áudio(s) de ${jid}`);
        return {
          instancia: e.instance,
          jid,
          provedor: TRANSCRIBE?.provider ?? null,
          audios_transcritos: [...transcripts.values()].filter((t) => t.texto !== undefined).length,
          audios_com_erro: [...transcripts.values()].filter((t) => t.erro).length,
          audios_nao_processados: targets.length - chosen.length,
          conversa,
        };
      })
  );

  server.registerTool(
    "ver_midia",
    {
      title: "Ver fotos e PDFs de uma conversa",
      description:
        "Abre a mídia de mensagens específicas de uma conversa: fotos, prints e comprovantes voltam como imagem " +
        "para você ler; PDFs (comprovantes, boletos, contratos) voltam com o texto extraído. Passe os 'ids' das " +
        "mensagens de imagem ou documento que aparecem em ler_mensagens. Para áudios use transcrever_audios.",
      inputSchema: {
        contato: z.string().min(3).describe("Número ou JID da conversa"),
        ids: z.array(z.string().min(1)).min(1).max(6).describe("IDs das mensagens de imagem ou PDF (até 6)"),
        instancia: instanciaParam,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ contato, ids, instancia }) => {
      try {
        const e = await getEvo(instancia);
        const jid = toJid(contato, DEFAULT_COUNTRY);
        const msgs = asArray(await e.findMessages(jid, 100));
        const byId = new Map<string, any>();
        for (const m of msgs) if (m?.key?.id && !byId.has(String(m.key.id))) byId.set(String(m.key.id), m);

        const content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] = [];
        for (const id of ids) {
          const m = byId.get(id);
          if (!m) {
            content.push({ type: "text", text: `${id}: mensagem não encontrada nas últimas 100 da conversa.` });
            continue;
          }
          const info = mediaInfo(m);
          const head =
            `${id} · ${tsToIso(m.messageTimestamp)} · ${m.key.fromMe ? "enviada por mim" : "recebida"}` +
            (info?.fileName ? ` · arquivo: ${info.fileName}` : "") +
            (info?.caption ? ` · legenda: ${info.caption}` : "");
          if (!info || (info.kind !== "image" && info.kind !== "pdf")) {
            content.push({
              type: "text",
              text: `${head}: ${info ? `é ${info.kind} (${info.mimetype}), não imagem nem PDF.` : "não tem mídia."}` +
                (info?.kind === "audio" ? " Use transcrever_audios." : ""),
            });
            continue;
          }
          try {
            const media = await e.getBase64FromMediaMessage({
              remoteJid: m.key.remoteJid ?? jid,
              fromMe: !!m.key.fromMe,
              id,
            });
            if (!media?.base64) throw new Error(`o ${BACKEND_NAME} não devolveu o arquivo (pode ter expirado)`);
            if (info.kind === "image") {
              const mimeType = String(media.mimetype ?? info.mimetype).split(";")[0].trim() || "image/jpeg";
              content.push({ type: "text", text: head });
              content.push({ type: "image", data: stripDataUrl(media.base64), mimeType });
            } else {
              const pdf = await pdfText(media.base64);
              const corpo = pdf.texto
                ? pdf.texto + (pdf.cortado ? "\n[...texto cortado; PDF muito longo]" : "")
                : "(PDF sem texto selecionável, provavelmente escaneado. Peça para reenviar como foto.)";
              content.push({ type: "text", text: `${head} · PDF com ${pdf.paginas} página(s):\n${corpo}` });
            }
          } catch (err) {
            content.push({ type: "text", text: `${head}: erro ao abrir (${(err as Error).message}).` });
          }
        }
        console.log(`[mídia] ${new Date().toISOString()} -> ${ids.length} arquivo(s) de ${jid}`);
        return { content };
      } catch (err) {
        return fail((err as Error).message);
      }
    }
  );

  server.registerTool(
    "diagnostico_servidor",
    {
      title: "Diagnóstico do servidor",
      description:
        "Mostra a saúde do servidor do conector na VPS: versão em execução, memória da VPS, se a transcrição " +
        "(Whisper/Groq) está respondendo e as últimas linhas do log de atualização automática.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () =>
      safe(async () => ({
        whatsapp: { servidor: BACKEND_NAME, url: BACKEND === "waha" ? WAHA_API_URL : EVOLUTION_API_URL, padrao: DEFAULT_INSTANCE || null },
        ...(await serverDiagnostics()),
      }))
  );

  server.registerTool(
    "status_recepcao",
    {
      title: "Vigia da recepção de mensagens",
      description:
        "Mostra o vigia que roda dentro do conector: para cada instância, quando chegou a última mensagem recebida, " +
        "se está recebendo normalmente ou parada, quantas vezes o vigia reiniciou a conexão e os últimos eventos. " +
        "O vigia reinicia sozinho uma instância que parou de receber e avisa pelo WhatsApp se não resolver.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => safe(async () => watchdogStatus())
  );

  server.registerTool(
    "buscar_contatos",
    {
      title: "Buscar contatos",
      description: "Busca contatos salvos/conhecidos pela instância por parte do nome ou do número.",
      inputSchema: {
        termo: z.string().min(2).describe("Parte do nome ou do número"),
        limite: z.number().int().min(1).max(50).default(15),
        instancia: instanciaParam,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ termo, limite, instancia }) =>
      safe(async () => {
        const e = await getEvo(instancia);
        const t = termo.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
        const contatos = asArray(await e.findContacts())
          .map((c: any) => ({ nome: contactName(c) || null, jid: c.remoteJid ?? c.id }))
          .filter((c) => `${c.nome ?? ""}${c.jid ?? ""}`.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "").includes(t));
        return { instancia: e.instance, total_encontrado: contatos.length, contatos: contatos.slice(0, limite) };
      })
  );

  server.registerTool(
    "verificar_numero",
    {
      title: "Verificar se número tem WhatsApp",
      description: "Confere se um ou mais números têm WhatsApp e retorna o JID correto de cada um.",
      inputSchema: {
        numeros: z.array(z.string().min(8)).min(1).max(20).describe("Números com DDD (DDI 55 é adicionado se faltar)"),
        instancia: instanciaParam,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ numeros, instancia }) =>
      safe(async () =>
        (await getEvo(instancia)).whatsappNumbers(numeros.map((n) => toSendNumber(n, DEFAULT_COUNTRY)))
      )
  );

  if (!READ_ONLY) {
    server.registerTool(
      "enviar_mensagem",
      {
        title: "Enviar mensagem de texto",
        description:
          "Envia UMA mensagem de texto pelo WhatsApp do usuário. Só use depois que o usuário confirmar " +
          "o destinatário, o texto e a instância (de qual número sai) exatos. Para grupos, passe o JID terminado em @g.us.",
        inputSchema: {
          numero: z.string().min(3).describe("Número com DDD/DDI ou JID"),
          texto: z.string().min(1).max(4000).describe("Texto da mensagem"),
          instancia: instanciaParam,
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      async ({ numero, texto, instancia }) => {
        if (!canSend()) {
          return fail(`Limite de ${MAX_SENDS_PER_HOUR} envios por hora atingido. Tente mais tarde.`);
        }
        return safe(async () => {
          const e = await getEvo(instancia);
          const destino = toSendNumber(numero, DEFAULT_COUNTRY);
          const res = await e.sendText(destino, texto);
          sendLog.push(Date.now());
          console.log(`[envio] ${new Date().toISOString()} [${e.instance}] -> ${destino} (${texto.length} caracteres)`);
          return { enviado: true, instancia: e.instance, destino, id: res?.key?.id ?? null, status: res?.status ?? null };
        });
      }
    );

    server.registerTool(
      "marcar_como_lida",
      {
        title: "Marcar conversas como lidas",
        description:
          "Marca como lidas as mensagens recebidas de conversas do WhatsApp (envia a confirmação de leitura). " +
          "Passe 'contatos' (números ou JIDs) ou use os filtros 'somente_arquivadas' e/ou 'somente_grupos', que " +
          "pegam só conversas com mensagens não lidas. Atenção: quem mandou a mensagem pode ver o tique azul.",
        inputSchema: {
          contatos: z.array(z.string().min(3)).max(50).optional().describe("Números ou JIDs a marcar como lidos"),
          somente_arquivadas: z.boolean().default(false).describe("Marca as conversas arquivadas com não lidas"),
          somente_grupos: z.boolean().default(false).describe("Marca os grupos com não lidas"),
          max_conversas: z.number().int().min(1).max(200).default(50).describe("Limite de conversas por chamada"),
          instancia: instanciaParam,
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      async ({ contatos, somente_arquivadas, somente_grupos, max_conversas, instancia }) =>
        safe(async () => {
          const e = await getEvo(instancia);
          const chats = await loadChats(e);
          let alvos: { jid: string; nome: string | null; nao_lidas: number }[];
          if (contatos?.length) {
            alvos = contatos.map((c) => {
              const jid = toJid(c, DEFAULT_COUNTRY);
              const info = chats.find((x) => x.jid === jid);
              return { jid, nome: info?.nome ?? null, nao_lidas: info?.nao_lidas ?? 20 };
            });
          } else {
            if (!somente_arquivadas && !somente_grupos) {
              throw new Error("Informe 'contatos' ou ative 'somente_arquivadas' e/ou 'somente_grupos'.");
            }
            let list = chats.filter((c) => c.nao_lidas > 0);
            if (somente_arquivadas) {
              if (!chats.some((c) => c.arquivada !== null)) throw new Error(ARCHIVE_UNKNOWN);
              list = list.filter((c) => c.arquivada === true);
            }
            if (somente_grupos) list = list.filter((c) => c.grupo);
            alvos = list;
          }
          const pendentes = alvos.length;
          alvos = alvos.slice(0, max_conversas);
          const resultado = [];
          for (const a of alvos) {
            try {
              const marcadas = await markChatRead(e, a.jid, a.nao_lidas);
              resultado.push({ jid: a.jid, nome: a.nome, mensagens_marcadas: marcadas });
            } catch (err) {
              resultado.push({ jid: a.jid, nome: a.nome, erro: (err as Error).message });
            }
          }
          console.log(`[lidas] ${new Date().toISOString()} -> ${resultado.length} conversa(s)`);
          return {
            instancia: e.instance,
            conversas_processadas: resultado.length,
            restantes: Math.max(pendentes - alvos.length, 0),
            resultado,
          };
        })
    );

    server.registerTool(
      "arquivar_conversa",
      {
        title: "Arquivar ou desarquivar conversas",
        description:
          "Arquiva (ou desarquiva, com arquivar=false) conversas do WhatsApp. Só use depois que o usuário " +
          "confirmar quais conversas.",
        inputSchema: {
          contatos: z.array(z.string().min(3)).min(1).max(20).describe("Números ou JIDs das conversas"),
          arquivar: z.boolean().default(true).describe("true arquiva, false desarquiva"),
          instancia: instanciaParam,
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      async ({ contatos, arquivar, instancia }) =>
        safe(async () => {
          const e = await getEvo(instancia);
          const resultado = [];
          for (const c of contatos) {
            const jid = toJid(c, DEFAULT_COUNTRY);
            try {
              const [ultima] = asArray(await e.findMessages(jid, 1));
              if (!ultima?.key?.id) throw new Error("Nenhuma mensagem encontrada nessa conversa");
              await e.archiveChat(
                jid,
                {
                  key: { remoteJid: ultima.key.remoteJid ?? jid, fromMe: !!ultima.key.fromMe, id: String(ultima.key.id) },
                  messageTimestamp: ultima.messageTimestamp,
                },
                arquivar
              );
              resultado.push({ jid, ok: true });
            } catch (err) {
              resultado.push({ jid, ok: false, erro: (err as Error).message });
            }
          }
          return { instancia: e.instance, arquivar, resultado };
        })
    );
  }

  return server;
}

// ---------------- HTTP ----------------

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", true);
app.use(express.json({ limit: "1mb" }));
mountVertBridge(app);

function secretMatches(candidate: string | undefined): boolean {
  if (!candidate) return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(MCP_SECRET);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Aceita o segredo no caminho (/mcp/<segredo>) ou em "Authorization: Bearer <segredo>" em /mcp
function auth(req: Request, res: Response, next: NextFunction) {
  if (CONFIG_ERROR) {
    res.status(503).json({ jsonrpc: "2.0", error: { code: -32002, message: "Servidor sem configuração completa" }, id: null });
    return;
  }
  const fromPath = typeof req.params.secret === "string" ? req.params.secret : undefined;
  const header = req.headers.authorization;
  const fromHeader = header?.startsWith("Bearer ") ? header.slice(7).trim() : undefined;
  if (secretMatches(fromPath) || secretMatches(fromHeader)) return next();
  res.status(401).json({ jsonrpc: "2.0", error: { code: -32001, message: "Não autorizado" }, id: null });
}

async function handleMcp(req: Request, res: Response) {
  // Modo stateless: um servidor e um transporte novos por requisição
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    transport.close().catch(() => {});
    server.close().catch(() => {});
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("Erro no MCP:", err);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Erro interno" }, id: null });
    }
  }
}

const methodNotAllowed = (_req: Request, res: Response) =>
  res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Método não permitido" }, id: null });

for (const path of ["/mcp", "/mcp/:secret"]) {
  app.post(path, auth, handleMcp);
  app.get(path, auth, methodNotAllowed);
  app.delete(path, auth, methodNotAllowed);
}

app.get("/health", (_req, res) => {
  if (CONFIG_ERROR) {
    res.status(503).json({ ok: false, version: APP_VERSION, erro: CONFIG_ERROR });
    return;
  }
  res.json({ ok: true, version: APP_VERSION });
});

app.listen(PORT, () => {
  if (!CONFIG_ERROR) {
    startWatchdog({
      // Sempre o cliente atual (no WAHA a sessão padrão pode ser descoberta depois).
      base: { withInstance: (n: string) => evo.withInstance(n) } as any,
      listInstances,
      painel: BACKEND === "waha" ? "painel do WAHA (Dashboard)" : "painel da Evolution",
    });
  }
  console.log(
    `evo-mcp ouvindo na porta ${PORT} | ${BACKEND_NAME} | instância "${DEFAULT_INSTANCE || "(primeira conectada)"}" | ` +
      (READ_ONLY ? "SOMENTE LEITURA" : `envio liberado (máx. ${MAX_SENDS_PER_HOUR}/hora)`) +
      ` | transcrição: ${TRANSCRIBE ? `${TRANSCRIBE.provider} (${TRANSCRIBE.model})` : "desligada (sem chave)"}`
  );
});
