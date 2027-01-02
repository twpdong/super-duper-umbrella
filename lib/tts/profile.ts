// ─────────────────────────────────────────────────────────────────────────────
// Render Profile — "ชุดคำสั่ง" ที่ inject เข้าไปในทุกงาน TTS
//
// แนวคิด: กติกาการอ่านทั้งหมด (lexicon, การตัดท่อน, เสียง, โมเดล, คุณภาพ)
// ถูกรวมเป็น object เดียวที่มี "เวอร์ชัน" — แล้ว hash มันเข้าไปใน render key
//
//   renderKey = hash(ข้อความหลัง normalize + profileHash + voiceId + modelId)
//
// ผลคือ: แก้โค้ดในไฟล์นี้ (เช่น เพิ่มคำอ่าน) → profileHash เปลี่ยน →
// ระบบรู้เองว่า "code-base อัปเดตแล้ว" และจะเรนเดอร์ของเดิมใหม่ให้อัตโนมัติ
// โดยไม่ต้องไปไล่ล้าง cache ด้วยมือ  ← นี่คือส่วน "ตรวจ code-base + inject คำสั่ง"
//
// เพิ่ม PROFILE_VERSION ทุกครั้งที่แก้กติกาที่ต้องการให้เรนเดอร์ใหม่ทั้งชุด
// ─────────────────────────────────────────────────────────────────────────────

import { stableHash } from "./hash";

// 1.1.0 — หัวข้อขึ้นท่อนใหม่เสมอ (เดิมหัวข้อไปห้อยท้ายท่อนก่อนหน้า)
// 1.2.0 — บอก language_code เสมอ (เดิมเนื้อหาปนสองภาษาไม่ถูกบอกภาษา)
export const PROFILE_VERSION = "1.4.0";

export interface LexiconEntry {
  // regex string (case-insensitive, global) → คำอ่าน
  pattern: string;
  read: string;
  lang?: "th" | "en" | "both";
}

export interface RenderProfile {
  version: string;

  // ── การตัดท่อน ──
  chunk: {
    targetChars: number; // ความยาวที่อยากได้ต่อท่อน
    maxChars: number; // เพดานแข็ง
    minChars: number; // ท่อนสั้นกว่านี้จะถูกรวบกับท่อนก่อนหน้า
    joinShortTail: boolean;
  };

  // ── การทำความสะอาดข้อความ ──
  clean: {
    stripMarkdown: boolean;
    stripHtml: boolean;
    stripEmoji: boolean;
    dropCodeBlocks: boolean; // โค้ดยาว ๆ อ่านออกมาแล้วไร้ประโยชน์ + เผาเครดิต
    codeBlockPlaceholder: string;
    urlPlaceholder: string; // URL อ่านแล้วแย่มาก → แทนด้วยคำ
    collapseWhitespace: boolean;
    // false = คงเลขอารบิกไว้ ให้โมเดลอ่านเอง (v4/v3 อ่านได้ถูกและประหยัดอักขระ)
    // true  = แปลงเป็นคำไทย (1250 → หนึ่งพันสองร้อยห้าสิบ) สำหรับโมเดลรุ่นเก่า
    expandThaiNumbers: boolean;
  };

  // ── ประตูคุณภาพ (กันเผาเครดิตกับเนื้อหาขยะ) ──
  gate: {
    minChars: number;
    maxCharsPerItem: number;
    maxCodeRatio: number; // สัดส่วนโค้ด/ข้อความ ที่ยอมรับได้
    maxLinkRatio: number;
    minReadableRatio: number; // สัดส่วนอักขระที่ "อ่านออก" (ไทย/ละติน/เลข/วรรค)
  };

  // ── เสียง/โมเดล ──
  voice: {
    settings: {
      stability: number;
      similarity_boost: number;
      style: number;
      use_speaker_boost: boolean;
      speed: number;
    };
    outputFormat: string;
    // ต่อบริบทระหว่างท่อน (previous_text/next_text) ให้น้ำเสียงลื่นไม่สะดุด
    requestStitching: boolean;
    applyTextNormalization: "auto" | "on" | "off";
  };

  lexicon: LexiconEntry[];
}

// ── คำอ่านตั้งต้น: ศัพท์ที่ TTS มักอ่านเพี้ยนในบริบท LMS/ไทย-อังกฤษปนกัน ──
const DEFAULT_LEXICON: LexiconEntry[] = [
  { pattern: "\\bLMS\\b", read: "แอลเอ็มเอส", lang: "th" },
  { pattern: "\\bAPI\\b", read: "เอพีไอ", lang: "th" },
  { pattern: "\\bAI\\b", read: "เอไอ", lang: "th" },
  { pattern: "\\bTTS\\b", read: "ที ที เอส", lang: "th" },
  { pattern: "\\bPDF\\b", read: "พีดีเอฟ", lang: "th" },
  { pattern: "\\bURL\\b", read: "ยูอาร์แอล", lang: "th" },
  { pattern: "\\bQ ?& ?A\\b", read: "ถามตอบ", lang: "th" },
  { pattern: "\\bOK\\b", read: "โอเค", lang: "th" },
  { pattern: "\\bE-?learning\\b", read: "อีเลิร์นนิง", lang: "th" },
  { pattern: "\\bquiz\\b", read: "แบบทดสอบ", lang: "th" },
  // สัญลักษณ์/หน่วย — อ่านเป็นคำเสมอ ไม่งั้นถูกข้ามหรืออ่านผิดภาษา
  { pattern: "%", read: " เปอร์เซ็นต์ ", lang: "th" },
  { pattern: "฿", read: " บาท ", lang: "th" },
  { pattern: "°C", read: " องศาเซลเซียส ", lang: "th" },
  { pattern: "&", read: " และ ", lang: "th" },
  { pattern: "\\+", read: " บวก ", lang: "th" },
  { pattern: "\\be\\.g\\.", read: "เช่น", lang: "th" },
  { pattern: "\\betc\\.", read: "เป็นต้น", lang: "th" },
  { pattern: "\\bฯลฯ", read: "และอื่น ๆ", lang: "th" },
  { pattern: "\\bi\\.e\\.", read: "that is", lang: "en" },
  { pattern: "\\betc\\.", read: "et cetera", lang: "en" },
];

export const DEFAULT_PROFILE: RenderProfile = {
  version: PROFILE_VERSION,
  chunk: { targetChars: 900, maxChars: 1400, minChars: 120, joinShortTail: true },
  clean: {
    stripMarkdown: true,
    stripHtml: true,
    stripEmoji: true,
    dropCodeBlocks: true,
    codeBlockPlaceholder: "(ตัวอย่างโค้ด ดูในเอกสารประกอบ)",
    urlPlaceholder: "ลิงก์ในเอกสาร",
    collapseWhitespace: true,
    // ปิด: ทดสอบกับ eleven_v4 แล้วอ่าน 8,500 / 87% / 16:30 ถูกต้อง และสั้นกว่า
    // การสะกดเป็นคำ 24% (109 vs 144 อักขระ) = จ่ายน้อยลงโดยคุณภาพไม่ตก
    expandThaiNumbers: false,
  },
  gate: {
    minChars: 60,
    maxCharsPerItem: 40_000,
    maxCodeRatio: 0.45,
    maxLinkRatio: 0.3,
    minReadableRatio: 0.75,
  },
  voice: {
    settings: {
      stability: 0.5,
      similarity_boost: 0.75,
      style: 0.15,
      use_speaker_boost: true,
      speed: 1.0,
    },
    outputFormat: "mp3_44100_128",
    requestStitching: true,
    applyTextNormalization: "auto",
  },
  lexicon: DEFAULT_LEXICON,
};

// ── override บางส่วนผ่าน env (JSON) โดยไม่ต้อง deploy ใหม่ ──
// ตัวอย่าง: TTS_PROFILE_OVERRIDE={"chunk":{"targetChars":600}}
// หรือเพิ่มคำอ่าน: TTS_LEXICON_EXTRA=[{"pattern":"\\bSeedlings\\b","read":"ซีดลิงส์"}]
export function loadProfile(): RenderProfile {
  let profile: RenderProfile = structuredCloneish(DEFAULT_PROFILE);

  const raw = process.env.TTS_PROFILE_OVERRIDE;
  if (raw) {
    try {
      profile = deepMerge(profile, JSON.parse(raw) as Partial<RenderProfile>);
    } catch {
      // JSON พัง → ใช้ค่าตั้งต้น (ไม่ทำให้ cron ล้ม)
    }
  }

  const extra = process.env.TTS_LEXICON_EXTRA;
  if (extra) {
    try {
      const parsed = JSON.parse(extra);
      if (Array.isArray(parsed)) {
        // คำอ่านจาก env มาก่อน (ชนะ default เมื่อ pattern ซ้ำ)
        profile.lexicon = [...(parsed as LexiconEntry[]), ...profile.lexicon];
      }
    } catch {
      /* ignore */
    }
  }

  return profile;
}

// hash โปรไฟล์ = ลายเซ็นของ "ชุดคำสั่ง" ที่ใช้เรนเดอร์รอบนี้
export function profileHash(p: RenderProfile): string {
  return stableHash(p);
}

// ── helpers ──────────────────────────────────────────────────────────────────

function structuredCloneish<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

function deepMerge<T>(base: T, patch: Partial<T>): T {
  const out = { ...(base as object) } as Record<string, unknown>;
  for (const [k, v] of Object.entries(patch as object)) {
    const cur = out[k];
    if (v && typeof v === "object" && !Array.isArray(v) && cur && typeof cur === "object") {
      out[k] = deepMerge(cur as Record<string, unknown>, v as Record<string, unknown>);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out as T;
}
