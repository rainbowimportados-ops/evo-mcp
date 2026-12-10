// Transcrição de áudio por um endpoint compatível com a API da OpenAI (/audio/transcriptions).
// Escolha do provedor, pela ordem:
//   1. TRANSCRIBE_API_URL + TRANSCRIBE_API_KEY (+ TRANSCRIBE_MODEL), qualquer serviço compatível
//   2. GROQ_API_KEY   -> Groq, modelo whisper-large-v3-turbo (rápido e barato)
//   3. OPENAI_API_KEY -> OpenAI, modelo whisper-1

export interface TranscribeConfig {
  url: string;
  key: string;
  model: string;
  provider: string;
}

export function transcribeConfigFromEnv(env = process.env): TranscribeConfig | null {
  const custom = env.TRANSCRIBE_API_URL?.trim();
  const customKey = env.TRANSCRIBE_API_KEY?.trim();
  if (custom && customKey) {
    return {
      url: custom.replace(/\/+$/, ""),
      key: customKey,
      model: env.TRANSCRIBE_MODEL?.trim() || "whisper-1",
      provider: "personalizado",
    };
  }
  const groq = env.GROQ_API_KEY?.trim();
  if (groq) {
    return {
      url: "https://api.groq.com/openai/v1",
      key: groq,
      model: env.TRANSCRIBE_MODEL?.trim() || "whisper-large-v3-turbo",
      provider: "groq",
    };
  }
  const openai = env.OPENAI_API_KEY?.trim();
  if (openai) {
    return {
      url: "https://api.openai.com/v1",
      key: openai,
      model: env.TRANSCRIBE_MODEL?.trim() || "whisper-1",
      provider: "openai",
    };
  }
  // Sem chave: usa o Whisper local que roda na própria VPS (serviço "whisper" do docker-compose).
  // Na Vercel não existe o serviço "whisper": lá a transcrição precisa de uma chave (ex.: GROQ_API_KEY).
  const local = (env.WHISPER_LOCAL_URL ?? (env.VERCEL ? "off" : "http://whisper:9000/v1")).trim();
  if (local && local !== "off") {
    return { url: local.replace(/\/+$/, ""), key: "local", model: "whisper-1", provider: "whisper-local" };
  }
  return null;
}

export const TRANSCRIBE_NOT_CONFIGURED =
  process.env.VERCEL
    ? "Transcrição desligada: na Vercel, cadastre GROQ_API_KEY (ou OPENAI_API_KEY) em Settings → Environment Variables e faça um novo deploy."
    : "Transcrição desligada (WHISPER_LOCAL_URL=off e nenhuma chave de transcrição no /opt/evo-mcp/.env).";

function extensionFor(mimetype: string): string {
  const m = mimetype.toLowerCase();
  if (m.includes("ogg") || m.includes("opus")) return "ogg";
  if (m.includes("mpeg") || m.includes("mp3")) return "mp3";
  if (m.includes("mp4") || m.includes("m4a") || m.includes("aac")) return "m4a";
  if (m.includes("wav")) return "wav";
  if (m.includes("webm")) return "webm";
  return "ogg";
}

export async function transcribeAudio(
  cfg: TranscribeConfig,
  base64: string,
  mimetype = "audio/ogg",
  language = "pt"
): Promise<string> {
  const cleanMime = mimetype.split(";")[0].trim() || "audio/ogg";
  const bytes = Buffer.from(base64.replace(/^data:[^,]+,/, ""), "base64");
  if (!bytes.length) throw new Error("O áudio veio vazio da Evolution.");
  if (bytes.length > 25 * 1024 * 1024) throw new Error("Áudio maior que 25 MB, acima do limite da transcrição.");

  const form = new FormData();
  form.append("file", new Blob([bytes], { type: cleanMime }), `audio.${extensionFor(cleanMime)}`);
  form.append("model", cfg.model);
  if (language) form.append("language", language);
  form.append("response_format", "json");

  const isLocal = cfg.provider === "whisper-local";
  const ctrl = new AbortController();
  // O Whisper local roda na CPU e, na primeira vez, ainda baixa o modelo: dá mais tempo.
  const timer = setTimeout(() => ctrl.abort(), isLocal ? 300000 : 120000);
  try {
    let res: Response;
    try {
      res = await fetch(`${cfg.url}/audio/transcriptions`, {
        method: "POST",
        headers: isLocal ? {} : { Authorization: `Bearer ${cfg.key}` },
        body: form,
        signal: ctrl.signal,
      });
    } catch (err) {
      if (isLocal && (err as Error).name !== "AbortError") {
        throw new Error(
          "O Whisper local da VPS ainda não está no ar (na primeira vez ele leva alguns minutos para baixar). " +
            "Tente de novo daqui a pouco."
        );
      }
      throw err;
    }
    const text = await res.text();
    if (!res.ok) throw new Error(`Transcrição (${cfg.provider}) falhou com ${res.status}: ${text.slice(0, 300)}`);
    try {
      const data = JSON.parse(text);
      return String(data?.text ?? "").trim();
    } catch {
      return text.trim();
    }
  } catch (err) {
    if ((err as Error).name === "AbortError") throw new Error("Tempo esgotado na transcrição do áudio.");
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
