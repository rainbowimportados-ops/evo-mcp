// Leitura de mídia das mensagens do WhatsApp: imagens (devolvidas como imagem) e PDFs (texto extraído).
import { extractText, getDocumentProxy } from "unpdf";

export type MediaKind = "image" | "pdf" | "document" | "audio" | "video" | "sticker";

export interface MediaInfo {
  kind: MediaKind;
  mimetype: string;
  fileName?: string;
  caption?: string;
}

/** Descobre se a mensagem tem mídia e de que tipo (inclui documento com legenda). */
export function mediaInfo(m: any): MediaInfo | null {
  const msg = m?.message ?? {};
  const doc = msg.documentMessage ?? msg.documentWithCaptionMessage?.message?.documentMessage;
  if (msg.imageMessage) {
    return { kind: "image", mimetype: clean(msg.imageMessage.mimetype, "image/jpeg"), caption: msg.imageMessage.caption };
  }
  if (doc) {
    const mimetype = clean(doc.mimetype, "application/octet-stream");
    const fileName: string | undefined = doc.fileName ?? doc.title;
    const isPdf = mimetype === "application/pdf" || /\.pdf$/i.test(fileName ?? "");
    const isImage = mimetype.startsWith("image/");
    return {
      kind: isPdf ? "pdf" : isImage ? "image" : "document",
      mimetype: isPdf ? "application/pdf" : mimetype,
      fileName,
      caption: doc.caption,
    };
  }
  if (msg.audioMessage) return { kind: "audio", mimetype: clean(msg.audioMessage.mimetype, "audio/ogg") };
  if (msg.videoMessage) {
    return { kind: "video", mimetype: clean(msg.videoMessage.mimetype, "video/mp4"), caption: msg.videoMessage.caption };
  }
  if (msg.stickerMessage) return { kind: "sticker", mimetype: clean(msg.stickerMessage.mimetype, "image/webp") };
  return null;
}

function clean(mime: unknown, fallback: string): string {
  const s = typeof mime === "string" ? mime.split(";")[0].trim().toLowerCase() : "";
  return s || fallback;
}

export function stripDataUrl(base64: string): string {
  return base64.replace(/^data:[^,]+,/, "");
}

const MAX_PDF_CHARS = 20000;

/** Extrai o texto de um PDF. PDFs escaneados (só imagem) voltam sem texto. */
export async function pdfText(base64: string): Promise<{ paginas: number; texto: string; cortado: boolean }> {
  const bytes = Buffer.from(stripDataUrl(base64), "base64");
  if (!bytes.length) throw new Error("O PDF veio vazio da Evolution.");
  const pdf = await getDocumentProxy(new Uint8Array(bytes));
  const { totalPages, text } = await extractText(pdf, { mergePages: true });
  const full = String(text ?? "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return { paginas: totalPages, texto: full.slice(0, MAX_PDF_CHARS), cortado: full.length > MAX_PDF_CHARS };
}
