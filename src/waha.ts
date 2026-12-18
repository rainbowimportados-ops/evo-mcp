// Cliente do WAHA (WhatsApp HTTP API), com as mesmas operações do EvolutionClient.
// Docs: https://waha.devlike.pro/docs
//
// Para o resto do conector não precisar mudar, as respostas do WAHA são convertidas para o
// formato que a Evolution devolve (key.id, key.remoteJid, key.fromMe, messageTimestamp, message.*).
// Cada "sessão" do WAHA aparece no conector como uma "instância".
//
// JIDs: o WAHA usa 5516...@c.us para pessoas; o conector usa 5516...@s.whatsapp.net.
// A conversão é feita aqui, nas duas direções.

import { EvolutionError } from "./evolution.js";

export interface WahaConfig {
  baseUrl: string; // ex.: https://waha.seudominio.com
  apiKey: string; // X-Api-Key do WAHA
  session: string; // nome da sessão (ex.: "default")
  timeoutMs?: number;
}

/** 5516...@s.whatsapp.net -> 5516...@c.us (formato do WAHA). Grupos e @lid ficam como estão. */
export function toWahaChatId(jid: string): string {
  return jid.endsWith("@s.whatsapp.net") ? jid.replace(/@s\.whatsapp\.net$/, "@c.us") : jid;
}

/** 5516...@c.us -> 5516...@s.whatsapp.net (formato do conector). */
export function fromWahaChatId(id: unknown): string {
  const s = typeof id === "string" ? id : (id as any)?._serialized ?? (id as any)?.id ?? String(id ?? "");
  return s.endsWith("@c.us") ? s.replace(/@c\.us$/, "@s.whatsapp.net") : s;
}

/** Status de sessão do WAHA -> estado da Evolution (open / connecting / close). */
export function wahaState(status: unknown): string {
  const s = String(status ?? "").toUpperCase();
  if (s === "WORKING") return "open";
  if (s === "STARTING" || s === "SCAN_QR_CODE") return "connecting";
  return "close";
}

const kindFromMime = (mime: string) =>
  mime.startsWith("audio/")
    ? "audio"
    : mime.startsWith("image/webp")
      ? "sticker"
      : mime.startsWith("image/")
        ? "image"
        : mime.startsWith("video/")
          ? "video"
          : "document";

/** Converte uma mensagem do WAHA para o formato da Evolution usado no resto do conector. */
export function toEvoMessage(m: any, chatId?: string): any {
  if (!m || typeof m !== "object") return m;
  const d = m._data ?? {};
  const remoteJid = fromWahaChatId(chatId ?? (m.fromMe ? m.to : m.from) ?? d?.key?.remoteJid ?? "");
  const pushName = d.notifyName ?? d.pushName ?? d?.Info?.PushName ?? undefined;
  const participant = m.participant ?? d?.author ?? d?.key?.participant ?? undefined;
  const base = {
    key: { id: m.id, remoteJid, fromMe: !!m.fromMe, ...(participant ? { participant: fromWahaChatId(participant) } : {}) },
    pushName,
    messageTimestamp: m.timestamp,
  };

  // NOWEB (Baileys) já traz a mensagem no mesmo formato da Evolution.
  if (d.message && typeof d.message === "object") {
    const message = d.message;
    const messageType = d.messageType ?? Object.keys(message).find((k) => k !== "messageContextInfo") ?? "conversation";
    return { ...base, messageType, message };
  }

  const body: string = typeof m.body === "string" ? m.body : "";
  if (!m.hasMedia) {
    const t = String(d.type ?? "");
    if (t && t !== "chat" && !body) return { ...base, messageType: t, message: {} };
    return { ...base, messageType: "conversation", message: { conversation: body } };
  }

  // WEBJS / GOWS: monta a mensagem a partir do tipo e do mimetype.
  const mimetype = String(m.media?.mimetype ?? d.mimetype ?? "").split(";")[0].trim().toLowerCase();
  const t = String(d.type ?? "");
  const kind =
    t === "ptt" || t === "audio"
      ? "audio"
      : t === "image" || t === "video" || t === "sticker" || t === "document"
        ? t
        : mimetype
          ? kindFromMime(mimetype)
          : "document";
  const fileName = m.media?.filename ?? d.filename ?? undefined;
  switch (kind) {
    case "audio":
      return {
        ...base,
        messageType: "audioMessage",
        message: { audioMessage: { mimetype: mimetype || "audio/ogg", seconds: Number(d.duration) || undefined } },
      };
    case "image":
      return { ...base, messageType: "imageMessage", message: { imageMessage: { mimetype: mimetype || "image/jpeg", caption: body || undefined } } };
    case "video":
      return { ...base, messageType: "videoMessage", message: { videoMessage: { mimetype: mimetype || "video/mp4", caption: body || undefined } } };
    case "sticker":
      return { ...base, messageType: "stickerMessage", message: { stickerMessage: { mimetype: mimetype || "image/webp" } } };
    default:
      return {
        ...base,
        messageType: "documentMessage",
        message: { documentMessage: { mimetype: mimetype || "application/octet-stream", fileName, caption: body || undefined } },
      };
  }
}

export class WahaClient {
  private base: string;

  constructor(private cfg: WahaConfig) {
    this.base = cfg.baseUrl.replace(/\/+$/, "");
  }

  /** Nome da sessão que este cliente usa. */
  get instance(): string {
    return this.cfg.session;
  }

  /** Mesmo servidor e chave, outra sessão. */
  withInstance(session: string): WahaClient {
    return session === this.cfg.session ? this : new WahaClient({ ...this.cfg, session });
  }

  private get s() {
    return encodeURIComponent(this.cfg.session);
  }

  private async call<T = unknown>(
    method: "GET" | "POST" | "PUT",
    path: string,
    body?: unknown,
    timeoutMs?: number
  ): Promise<T> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs ?? this.cfg.timeoutMs ?? 20000);
    try {
      const res = await fetch(`${this.base}${path}`, {
        method,
        headers: { "Content-Type": "application/json", Accept: "application/json", "X-Api-Key": this.cfg.apiKey },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctrl.signal,
      });
      const text = await res.text();
      let data: unknown = text;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        /* resposta não-JSON */
      }
      if (!res.ok) {
        const detail = typeof data === "string" ? data : JSON.stringify(data);
        const hint = res.status === 401 ? " (confira WAHA_API_KEY no .env da VPS)" : "";
        throw new EvolutionError(`WAHA ${res.status} em ${path.split("?")[0]}${hint}: ${detail.slice(0, 500)}`, res.status);
      }
      return data as T;
    } catch (err) {
      if (err instanceof EvolutionError) throw err;
      if ((err as Error).name === "AbortError") throw new EvolutionError(`Tempo esgotado chamando o WAHA em ${path.split("?")[0]}`);
      throw new EvolutionError(`Falha de rede chamando o WAHA em ${path.split("?")[0]}: ${(err as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Lista as sessões, no formato do fetchInstances da Evolution. */
  async fetchInstances() {
    const list = await this.call<any[]>("GET", "/api/sessions?all=true");
    return (Array.isArray(list) ? list : []).map((s: any) => ({
      name: s?.name,
      connectionStatus: wahaState(s?.status),
      ownerJid: s?.me?.id ? String(s.me.id) : null,
      profileName: s?.me?.pushName ?? null,
      wahaStatus: s?.status ?? null,
    }));
  }

  async connectionState() {
    const s = await this.call<any>("GET", `/api/sessions/${this.s}`);
    return {
      instance: { instanceName: this.cfg.session, state: wahaState(s?.status) },
      waha: { status: s?.status ?? null, numero: s?.me?.id ? String(s.me.id).split("@")[0] : null, perfil: s?.me?.pushName ?? null },
    };
  }

  /** Conversas no formato da Evolution (remoteJid, name, unreadCount, archived, updatedAt, lastMessage). */
  async findChats(limit = 200) {
    let raw: any[];
    try {
      raw = await this.call<any[]>("GET", `/api/${this.s}/chats/overview?limit=${limit}`, undefined, 45000);
    } catch (err) {
      // Versões antigas do WAHA não têm o overview.
      if (!(err instanceof EvolutionError) || (err.status !== 404 && err.status !== 400)) throw err;
      raw = await this.call<any[]>(
        "GET",
        `/api/${this.s}/chats?limit=${limit}&sortBy=messageTimestamp&sortOrder=desc`,
        undefined,
        45000
      );
    }
    return (Array.isArray(raw) ? raw : []).map((c: any) => {
      const chat = c?._chat ?? c ?? {};
      const jid = fromWahaChatId(c?.id ?? chat?.id);
      const last = c?.lastMessage ?? null;
      const unread = chat.unreadCount ?? chat.unread_count ?? c?.unreadCount ?? 0;
      const archived = chat.archived ?? chat.archive ?? c?.archived;
      return {
        remoteJid: jid,
        name: c?.name ?? chat?.name ?? chat?.formattedTitle ?? null,
        unreadCount: Number(unread) || 0,
        ...(typeof archived === "boolean" ? { archived } : {}),
        updatedAt: last?.timestamp ?? chat.timestamp ?? chat.conversationTimestamp ?? null,
        lastMessage: last ? toEvoMessage(last, jid) : undefined,
      };
    });
  }

  async findContacts() {
    const raw = await this.call<any[]>("GET", `/api/contacts/all?session=${this.s}&limit=5000`, undefined, 45000);
    return (Array.isArray(raw) ? raw : []).map((c: any) => ({
      remoteJid: fromWahaChatId(c?.id),
      pushName: c?.pushname ?? c?.pushName ?? undefined,
      name: c?.name ?? c?.shortName ?? c?.verifiedName ?? undefined,
    }));
  }

  async findMessages(remoteJid: string, limit: number) {
    const chatId = toWahaChatId(remoteJid);
    const raw = await this.call<any[]>(
      "GET",
      `/api/${this.s}/chats/${encodeURIComponent(chatId)}/messages?limit=${limit}&downloadMedia=false`,
      undefined,
      45000
    );
    return (Array.isArray(raw) ? raw : []).map((m) => toEvoMessage(m, remoteJid));
  }

  /** Última mensagem de cada conversa (o WAHA não tem "mensagens da instância inteira"). Usado pelo vigia. */
  async findRecentMessages(limit: number) {
    const chats = await this.findChats(Math.max(limit, 40));
    return chats.map((c) => c.lastMessage).filter(Boolean);
  }

  /** Reinicia a sessão (mantém o pareamento; não pede QR Code). */
  async restartInstance() {
    try {
      return await this.call<any>("POST", `/api/sessions/${this.s}/restart`, {}, 60000);
    } catch (err) {
      if (!(err instanceof EvolutionError) || (err.status !== 404 && err.status !== 405)) throw err;
      // WAHA antigo: para e liga de novo.
      await this.call<any>("POST", "/api/sessions/stop", { name: this.cfg.session, logout: false }, 60000);
      return this.call<any>("POST", "/api/sessions/start", { name: this.cfg.session }, 60000);
    }
  }

  /** Confere números, no formato do whatsappNumbers da Evolution. */
  async whatsappNumbers(numbers: string[]) {
    const out = [];
    for (const n of numbers) {
      const phone = n.replace(/\D/g, "");
      try {
        const r = await this.call<any>("GET", `/api/contacts/check-exists?phone=${phone}&session=${this.s}`);
        out.push({ number: phone, exists: !!r?.numberExists, jid: r?.chatId ? fromWahaChatId(r.chatId) : null });
      } catch (err) {
        out.push({ number: phone, exists: null, erro: (err as Error).message });
      }
    }
    return out;
  }

  async sendText(number: string, text: string) {
    const chatId = number.includes("@") ? toWahaChatId(number) : `${number.replace(/\D/g, "")}@c.us`;
    const r = await this.call<any>("POST", "/api/sendText", { session: this.cfg.session, chatId, text });
    const id = r?.id?._serialized ?? r?.id ?? r?.key?.id ?? null;
    return { key: { id }, status: r?.ack ?? r?.status ?? null };
  }

  /** Marca como lidas as mensagens das conversas indicadas. */
  async markMessageAsRead(readMessages: { remoteJid: string; fromMe: boolean; id: string }[]) {
    const byChat = new Map<string, number>();
    for (const k of readMessages) byChat.set(k.remoteJid, (byChat.get(k.remoteJid) ?? 0) + 1);
    const result: Record<string, unknown> = {};
    for (const [jid, n] of byChat) {
      const chatId = toWahaChatId(jid);
      try {
        result[jid] = await this.call<any>("POST", `/api/${this.s}/chats/${encodeURIComponent(chatId)}/messages/read`, {
          messages: Math.max(n, 1),
          days: 30,
        });
      } catch (err) {
        if (!(err instanceof EvolutionError) || (err.status !== 404 && err.status !== 405)) throw err;
        // WAHA antigo
        result[jid] = await this.call<any>("POST", "/api/sendSeen", { session: this.cfg.session, chatId });
      }
    }
    return result;
  }

  async archiveChat(chat: string, _lastMessage: unknown, archive: boolean) {
    const chatId = toWahaChatId(chat);
    return this.call<any>("POST", `/api/${this.s}/chats/${encodeURIComponent(chatId)}/${archive ? "archive" : "unarchive"}`, {});
  }

  /** Baixa a mídia de uma mensagem e devolve em base64 (mesmo formato da Evolution). */
  async getBase64FromMediaMessage(key: { remoteJid: string; fromMe: boolean; id: string }) {
    const chatId = toWahaChatId(key.remoteJid);
    const m = await this.call<any>(
      "GET",
      `/api/${this.s}/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(key.id)}?downloadMedia=true`,
      undefined,
      60000
    );
    const url: string | undefined = m?.media?.url;
    if (!url) {
      const why = m?.media?.error ? ` (${JSON.stringify(m.media.error).slice(0, 200)})` : "";
      throw new EvolutionError(`O WAHA não devolveu o arquivo da mensagem${why}.`);
    }
    // A URL vem com o endereço que o WAHA acha que tem (às vezes localhost); usa o caminho no nosso endereço.
    let fileUrl = url;
    try {
      const u = new URL(url);
      fileUrl = `${this.base}${u.pathname}${u.search}`;
    } catch {
      fileUrl = `${this.base}${url.startsWith("/") ? "" : "/"}${url}`;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 60000);
    try {
      const res = await fetch(fileUrl, { headers: { "X-Api-Key": this.cfg.apiKey }, signal: ctrl.signal });
      if (!res.ok) throw new EvolutionError(`WAHA ${res.status} ao baixar o arquivo da mensagem.`, res.status);
      const buf = Buffer.from(await res.arrayBuffer());
      const mimetype = String(m?.media?.mimetype ?? res.headers.get("content-type") ?? "").split(";")[0].trim();
      return { base64: buf.toString("base64"), mimetype, fileName: m?.media?.filename ?? undefined, size: buf.length };
    } finally {
      clearTimeout(timer);
    }
  }
}
