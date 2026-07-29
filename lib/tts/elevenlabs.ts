// ─────────────────────────────────────────────────────────────────────────────
// ElevenLabs client — fetch ตรง ไม่เพิ่ม dependency (ตามแนวเดิมของ lib/db.ts)
// Env-gated: ไม่ตั้ง ELEVENLABS_API_KEY → ระบบยังรันได้ในโหมด dry-run
// ─────────────────────────────────────────────────────────────────────────────

const API = "https://api.elevenlabs.io/v1";
const KEY = () => process.env.ELEVENLABS_API_KEY;

export function ttsEnabled(): boolean {
  return Boolean(KEY());
}

// ── โมเดล + ตัวคูณเครดิต (ราคาที่ ElevenLabs คิดต่ออักขระ) ──
// flash/turbo = ครึ่งเครดิตต่ออักขระ, multilingual v2 = เต็ม
export const MODELS = {
  quality: { id: "eleven_multilingual_v2", creditsPerChar: 1.0, label: "คุณภาพสูง" },
  balanced: { id: "eleven_turbo_v2_5", creditsPerChar: 0.5, label: "สมดุล" },
  economy: { id: "eleven_flash_v2_5", creditsPerChar: 0.5, label: "ประหยัด/เร็ว" },
} as const;

export type ModelTier = keyof typeof MODELS;

export function creditsPerChar(modelId: string): number {
  const hit = Object.values(MODELS).find((m) => m.id === modelId);
  return hit?.creditsPerChar ?? 1.0;
}

export interface Subscription {
  characterCount: number;
  characterLimit: number;
  nextResetUnix: number | null;
  tier?: string;
}

export async function getSubscription(): Promise<Subscription | null> {
  if (!ttsEnabled()) return null;
  try {
    const res = await fetch(`${API}/user/subscription`, {
      headers: { "xi-api-key": KEY()! },
      cache: "no-store",
    });
    if (!res.ok) return null;
    const d = (await res.json()) as Record<string, unknown>;
    return {
      characterCount: Number(d.character_count ?? 0),
      characterLimit: Number(d.character_limit ?? 0),
      nextResetUnix:
        d.next_character_count_reset_unix != null
          ? Number(d.next_character_count_reset_unix)
          : null,
      tier: typeof d.tier === "string" ? d.tier : undefined,
    };
  } catch {
    return null;
  }
}

export interface VoiceInfo {
  voiceId: string;
  name: string;
  labels?: Record<string, string>;
}

export async function listVoices(): Promise<VoiceInfo[]> {
  if (!ttsEnabled()) return [];
  try {
    const res = await fetch(`${API}/voices`, {
      headers: { "xi-api-key": KEY()! },
      cache: "no-store",
    });
    if (!res.ok) return [];
    const d = (await res.json()) as { voices?: Record<string, unknown>[] };
    return (d.voices ?? []).map((v) => ({
      voiceId: String(v.voice_id),
      name: String(v.name),
      labels: (v.labels as Record<string, string>) ?? undefined,
    }));
  } catch {
    return [];
  }
}

export interface SynthesizeInput {
  text: string;
  voiceId: string;
  modelId: string;
  outputFormat: string;
  voiceSettings: Record<string, unknown>;
  languageCode?: string;
  previousText?: string; // request stitching — ให้น้ำเสียงต่อเนื่องข้ามท่อน
  nextText?: string;
  applyTextNormalization?: "auto" | "on" | "off";
}

export interface SynthesizeResult {
  ok: boolean;
  audio?: Uint8Array;
  contentType?: string;
  requestId?: string;
  status?: number;
  error?: string;
}

// สังเคราะห์ 1 ท่อน พร้อม retry แบบ exponential backoff เฉพาะ error ที่ลองใหม่ได้
export async function synthesize(
  input: SynthesizeInput,
  opts: { retries?: number } = {}
): Promise<SynthesizeResult> {
  if (!ttsEnabled()) return { ok: false, error: "ELEVENLABS_API_KEY ไม่ได้ตั้งค่า" };

  const retries = opts.retries ?? 3;
  const url = `${API}/text-to-speech/${encodeURIComponent(input.voiceId)}?output_format=${encodeURIComponent(input.outputFormat)}`;

  const body: Record<string, unknown> = {
    text: input.text,
    model_id: input.modelId,
    voice_settings: input.voiceSettings,
    apply_text_normalization: input.applyTextNormalization ?? "auto",
  };
  if (input.languageCode) body.language_code = input.languageCode;
  if (input.previousText) body.previous_text = input.previousText;
  if (input.nextText) body.next_text = input.nextText;

  let lastError = "";
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) await sleep(1000 * 2 ** (attempt - 1));
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "xi-api-key": KEY()!,
          "Content-Type": "application/json",
          Accept: "audio/mpeg",
        },
        body: JSON.stringify(body),
        cache: "no-store",
      });

      if (res.ok) {
        const buf = new Uint8Array(await res.arrayBuffer());
        return {
          ok: true,
          audio: buf,
          contentType: res.headers.get("content-type") ?? "audio/mpeg",
          requestId: res.headers.get("request-id") ?? undefined,
          status: res.status,
        };
      }

      const text = (await res.text()).slice(0, 300);
      lastError = `HTTP ${res.status}: ${text}`;
      // 401/403/422 = ผิดที่คำขอ/สิทธิ์ — ลองใหม่ก็เท่าเดิม แถมเสี่ยงเสียเครดิต
      if (res.status !== 429 && res.status < 500) {
        return { ok: false, status: res.status, error: lastError };
      }
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
    }
  }
  return { ok: false, error: `ลองใหม่ ${retries} ครั้งแล้วไม่สำเร็จ — ${lastError}` };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ── เลือกเสียงตามภาษา: TTS_VOICE_MAP={"th":"<id>","en":"<id>","default":"<id>"} ──
export function resolveVoice(lang: "th" | "en" | "mixed", override?: string): string | null {
  if (override) return override;
  const raw = process.env.TTS_VOICE_MAP;
  if (raw) {
    try {
      const map = JSON.parse(raw) as Record<string, string>;
      const key = lang === "mixed" ? "th" : lang;
      const hit = map[key] ?? map.default;
      if (hit) return hit;
    } catch {
      /* ignore */
    }
  }
  return process.env.ELEVENLABS_VOICE_ID ?? null;
}
