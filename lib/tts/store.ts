// ─────────────────────────────────────────────────────────────────────────────
// เก็บไฟล์เสียง — Supabase Storage (REST) ถ้าตั้งค่าไว้, ไม่งั้น no-op
// ไม่ตั้ง = ระบบยังรันครบลูป แต่ไม่เก็บไฟล์ (เหมาะกับ dry-run / ทดสอบ)
// ─────────────────────────────────────────────────────────────────────────────

const URL_ = process.env.SUPABASE_URL;
const KEY = process.env.SUPABASE_SERVICE_KEY;
const BUCKET = process.env.TTS_STORAGE_BUCKET || "tts-audio";

export function storageEnabled(): boolean {
  return Boolean(URL_ && KEY);
}

export interface UploadResult {
  ok: boolean;
  skipped?: boolean;
  path?: string;
  publicUrl?: string;
  error?: string;
}

export async function uploadAudio(
  path: string,
  bytes: Uint8Array,
  contentType = "audio/mpeg"
): Promise<UploadResult> {
  if (!storageEnabled()) return { ok: true, skipped: true };
  try {
    const res = await fetch(`${URL_}/storage/v1/object/${BUCKET}/${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${KEY}`,
        apikey: KEY!,
        "Content-Type": contentType,
        "x-upsert": "true",
        "cache-control": "public, max-age=31536000, immutable",
      },
      // Uint8Array → BodyInit ที่ fetch รับได้
      body: bytes as unknown as BodyInit,
    });
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status}: ${(await res.text()).slice(0, 200)}` };
    }
    return {
      ok: true,
      path,
      publicUrl: `${URL_}/storage/v1/object/public/${BUCKET}/${path}`,
    };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

// ต่อไฟล์ mp3 หลายท่อนเป็นไฟล์เดียว
// mp3 เป็น stream ของ frame ต่อกันได้ตรง ๆ — ไม่ต้องใช้ ffmpeg
// (ไม่เหมาะกับ format ที่มี header/container เช่น wav — จึงบังคับใช้เฉพาะ mp3)
export function concatMp3(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export function audioPath(source: string, itemId: string, renderKey: string, ext = "mp3"): string {
  const safeId = itemId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
  return `${source}/${safeId}/${renderKey}.${ext}`;
}
