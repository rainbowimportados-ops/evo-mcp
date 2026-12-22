// Cliente mínimo da Evolution API v2.
// Docs: https://doc.evolution-api.com/v2

export interface EvolutionConfig {
  baseUrl: string; // ex.: https://evo.seudominio.com
  apiKey: string; // apikey global ou da instância
  instance: string; // nome da instância (ex.: "vert")
  timeoutMs?: number;
}

export class EvolutionError extends Error {
  constructor(message: string, public status?: number) {
    super(message);
  }
}

export class EvolutionClient {
  private base: string;

  constructor(private cfg: EvolutionConfig) {
    this.base = cfg.baseUrl.replace(/\/+$/, "");
  }

  /** Nome da instância que este cliente usa. */
  get instance(): string {
    return this.cfg.instance;
  }

  /** Mesmo servidor e chave, outra instância. */
  withInstance(instance: string): EvolutionClient {
    return instance === this.cfg.instance ? this : new EvolutionClient({ ...this.cfg, instance });
  }

  /** Lista todas as instâncias do servidor (precisa da apikey global). */
  fetchInstances() {
    return this.call<any>("GET", "/instance/fetchInstances", undefined, undefined, false);
  }

  private async call<T = unknown>(
    method: "GET" | "POST" | "PUT",
    path: string,
    body?: unknown,
    timeoutMs?: number,
    withInstance = true
  ): Promise<T> {
    const url = withInstance ? `${this.base}${path}/${encodeURIComponent(this.cfg.instance)}` : `${this.base}${path}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs ?? this.cfg.timeoutMs ?? 20000);
    try {
      const res = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json", apikey: this.cfg.apiKey },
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
        throw new EvolutionError(`Evolution API ${res.status} em ${path}: ${detail.slice(0, 500)}`, res.status);
      }
      return data as T;
    } catch (err) {
      if (err instanceof EvolutionError) throw err;
      if ((err as Error).name === "AbortError") throw new EvolutionError(`Tempo esgotado chamando ${path}`);
      throw new EvolutionError(`Falha de rede chamando ${path}: ${(err as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  connectionState() {
    return this.call<any>("GET", "/instance/connectionState");
  }

  findChats() {
    return this.call<any>("POST", "/chat/findChats", {});
  }

  findContacts() {
    return this.call<any>("POST", "/chat/findContacts", { where: {} });
  }

  findMessages(remoteJid: string, limit: number) {
    return this.call<any>("POST", "/chat/findMessages", {
      where: { key: { remoteJid } },
      page: 1,
      offset: limit,
    });
  }

  /** Mensagens mais recentes da instância inteira (todas as conversas), da mais nova para a mais antiga. */
  findRecentMessages(limit: number) {
    return this.call<any>("POST", "/chat/findMessages", { page: 1, offset: limit });
  }

  /** Reinicia a conexão da instância com o WhatsApp (mantém o pareamento; não pede QR Code). */
  async restartInstance() {
    try {
      return await this.call<any>("POST", "/instance/restart", undefined, 30000);
    } catch (err) {
      // Algumas versões da Evolution v2 usam PUT nessa rota.
      if (err instanceof EvolutionError && (err.status === 404 || err.status === 405)) {
        return this.call<any>("PUT", "/instance/restart", undefined, 30000);
      }
      throw err;
    }
  }

  whatsappNumbers(numbers: string[]) {
    return this.call<any>("POST", "/chat/whatsappNumbers", { numbers });
  }

  sendText(number: string, text: string) {
    return this.call<any>("POST", "/message/sendText", { number, text });
  }

  /** Envia confirmação de leitura para as mensagens indicadas. */
  markMessageAsRead(readMessages: { remoteJid: string; fromMe: boolean; id: string }[]) {
    return this.call<any>("POST", "/chat/markMessageAsRead", { readMessages });
  }

  /** Arquiva ou desarquiva uma conversa (precisa da chave da última mensagem). */
  archiveChat(
    chat: string,
    lastMessage: { key: { remoteJid: string; fromMe: boolean; id: string }; messageTimestamp?: unknown },
    archive: boolean
  ) {
    return this.call<any>("POST", "/chat/archiveChat", { chat, lastMessage, archive });
  }

  /** Baixa a mídia (áudio, imagem, documento) de uma mensagem em base64. */
  getBase64FromMediaMessage(key: { remoteJid: string; fromMe: boolean; id: string }) {
    return this.call<{ base64?: string; mimetype?: string; fileName?: string; size?: unknown }>(
      "POST",
      "/chat/getBase64FromMediaMessage",
      { message: { key }, convertToMp4: false },
      60000
    );
  }
}

/** Mensagens de voz/áudio. */
export function isAudioMessage(m: any): boolean {
  return m?.messageType === "audioMessage" || !!m?.message?.audioMessage;
}

/** Lê a marcação de arquivada que a Evolution devolver, se devolver alguma. */
export function chatArchived(c: any): boolean | null {
  const v = c?.archived ?? c?.archive ?? c?.isArchived;
  return typeof v === "boolean" ? v : null;
}

// ---------- utilitários de normalização ----------

/** Aceita "+55 (16) 99999-9999", "16999999999", "5516...@s.whatsapp.net" ou "...@g.us". */
export function toJid(input: string, defaultCountry = "55"): string {
  const s = input.trim();
  if (s.includes("@")) return s;
  let digits = s.replace(/\D/g, "");
  if (!digits) throw new Error(`Número inválido: "${input}"`);
  // Número brasileiro sem DDI (10 ou 11 dígitos com DDD)
  if (defaultCountry && (digits.length === 10 || digits.length === 11)) digits = defaultCountry + digits;
  return `${digits}@s.whatsapp.net`;
}

/**
 * Para envio: pessoas com número vão como só dígitos; grupos e contatos sem número (@lid,
 * identificador interno do WhatsApp) vão como JID. Tirar o "@lid" deixava só o identificador,
 * que virava um telefone inexistente (ex.: 1007...@c.us) e o envio esgotava o tempo.
 */
export function toSendNumber(input: string, defaultCountry = "55"): string {
  const jid = toJid(input, defaultCountry);
  return jid.endsWith("@s.whatsapp.net") || jid.endsWith("@c.us") ? jid.split("@")[0] : jid;
}

export function asArray(data: any): any[] {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.records)) return data.records;
  if (Array.isArray(data?.messages?.records)) return data.messages.records;
  if (Array.isArray(data?.messages)) return data.messages;
  if (Array.isArray(data?.data)) return data.data;
  return [];
}

export function messageText(m: any): string {
  const msg = m?.message ?? {};
  return (
    msg.conversation ??
    msg.extendedTextMessage?.text ??
    msg.imageMessage?.caption ??
    msg.videoMessage?.caption ??
    msg.documentMessage?.caption ??
    msg.buttonsResponseMessage?.selectedDisplayText ??
    msg.listResponseMessage?.title ??
    (m?.messageType ? `[${m.messageType}]` : "[mensagem sem texto]")
  );
}

export function tsToIso(ts: unknown): string | null {
  if (ts === null || ts === undefined || ts === "") return null;
  if (typeof ts === "string" && Number.isNaN(Number(ts))) {
    const d = new Date(ts);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  let n = Number(ts);
  if (!Number.isFinite(n)) return null;
  if (n < 1e12) n *= 1000; // segundos -> ms
  return new Date(n).toISOString();
}
