// Isolated read-only bridge for the private Instituto Vert connector.
import { timingSafeEqual } from "node:crypto";
import type { Express, Request, Response } from "express";
import { WahaClient } from "./waha.js";
import { asArray, isAudioMessage, messageText, tsToIso } from "./evolution.js";

type Channel = "atendimento" | "comercial";
const accounts = {
  atendimento: { variable: "API_Key_vert_atendimento", number: "5516999657667" },
  comercial: { variable: "API_KEY_vert_adm_comercial", number: "5516988094942" }
} as const;
const clean = (v: unknown) => typeof v === "string" ? v.trim() : "";
const isChannel = (v: unknown): v is Channel => v === "atendimento" || v === "comercial";
function authorized(req: Request) {
  const secret = clean(process.env.VERT_BRIDGE_SECRET);
  const candidate = clean(req.get("x-vert-bridge-key"));
  if (secret.length < 64 || candidate.length !== secret.length) return false;
  const a = Buffer.from(secret), b = Buffer.from(candidate);
  return a.length === b.length && timingSafeEqual(a, b);
}
function count(v: unknown, max: number, fallback: number) {
  return typeof v === "number" && Number.isInteger(v) ? Math.min(max, Math.max(1, v)) : fallback;
}
function chatId(v: unknown) {
  const s = clean(v);
  if (/^\d{10,16}@(s\.whatsapp\.net|c\.us|lid)$/.test(s)) return s;
  if (/^\+?\d{10,15}$/.test(s)) {
    const n = s.replace(/^\+/, "");
    return (n.length === 10 || n.length === 11 ? "55"+n : n)+"@c.us";
  }
  throw Error("Contato inválido ou conversa de grupo.");
}
async function connect(channel: Channel) {
  const cfg = accounts[channel], apiKey = clean(process.env[cfg.variable]);
  if (!apiKey) throw Error("Credencial da sessão ausente.");
  const e = new WahaClient({ baseUrl: clean(process.env.WAHA_API_URL) || "https://waha.crmblpglobal.com", apiKey, session: channel });
  const status = await e.connectionState();
  const observed = status.waha.numero?.split(":")[0]?.replace(/\D/g, "");
  if (observed && observed !== cfg.number) throw Error("Identidade inesperada da sessão.");
  return {e, status, ready: status.waha.status === "WORKING" && observed === cfg.number};
}
export function mountVertBridge(app: Express) {
  app.post("/vert/bridge", async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    if (!authorized(req)) { res.status(401).json({error:"Não autorizado"}); return; }
    const {op, channel = "atendimento", contato, limite} = req.body || {};
    if (!isChannel(channel) || !["status","chats","messages"].includes(op) || (channel !== "atendimento" && op !== "status")) {
      res.status(403).json({error:"Operação ou sessão não liberada."}); return;
    }
    try {
      const {e,status,ready} = await connect(channel);
      if (op === "status") { res.json({instance:channel,state:ready?"open":status.instance.state==="open"?"unverified":status.instance.state,final:accounts[channel].number.slice(-4)}); return; }
      if (!ready) { res.status(503).json({error:"Sessão sem identidade conectada e verificada."}); return; }
      if (op === "chats") {
        const rows = asArray(await e.findChats(80))
          .filter((c:any)=> /^\d+@(s\.whatsapp\.net|c\.us|lid)$/.test(String(c.remoteJid??"")))
          .map((c:any)=> ({jid:c.remoteJid,nome:c.name??null,nao_lidas:Number(c.unreadCount)||0,ultima_atividade:tsToIso(c.updatedAt),ultima_mensagem:c.lastMessage?messageText(c.lastMessage).slice(0,180):null}))
          .sort((a:any,b:any)=>(b.ultima_atividade??"").localeCompare(a.ultima_atividade??""));
        res.json({instance:channel,conversas:rows.slice(0,count(limite,40,20))});return;
      }
      const id = chatId(contato);
      const rows = asArray(await e.findMessages(id,count(limite,50,20))).map((m:any)=> ({
        id:m.key?.id??null,deNos:!!m.key?.fromMe,data:tsToIso(m.messageTimestamp),tipo:m.messageType,texto:messageText(m),audio:isAudioMessage(m)
      })).sort((a:any,b:any)=>(a.data??"").localeCompare(b.data??""));
      res.json(rows);
    } catch (err) {
      // Do not return upstream bodies, authorization details, or patient data in errors.
      const known = ["Credencial da sessão ausente.","Identidade inesperada da sessão.","Contato inválido ou conversa de grupo."];
      const msg = err instanceof Error && known.includes(err.message) ? err.message : "Não foi possível consultar a sessão no WAHA.";
      res.status(502).json({error:msg});
    }
  });
}
