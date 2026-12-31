// ─────────────────────────────────────────────────────────────────────────────
// Types กลางของระบบ TTS automation
// ─────────────────────────────────────────────────────────────────────────────

export type Lang = "th" | "en" | "auto";

// ── หน่วยเนื้อหา 1 ชิ้นที่ดึงมาจากแหล่งข้อมูล (เช่น 1 บทเรียนใน Seedlings LMS) ──
export interface ContentItem {
  id: string; // id ที่คงที่ในแหล่งข้อมูล (ใช้ track ว่าเคยเรนเดอร์แล้วหรือยัง)
  source: string; // ชื่อ adapter เช่น 'seedlings'
  title: string;
  text: string; // เนื้อหาดิบ (markdown/html/plain ก็ได้ — normalize จะจัดการ)
  lang: Lang;
  priority: number; // 0–100 สูง = ทำก่อน (ใช้ตอนงบเครดิตจำกัด)
  updatedAt?: string; // ISO — ใช้เป็น watermark ชั้นแรก
  url?: string;
  voiceId?: string; // override เสียงรายชิ้น
  meta?: Record<string, unknown>;
}

// ── ท่อนข้อความที่ผ่านการ normalize แล้ว พร้อมส่งเข้า TTS ──
export interface Segment {
  index: number;
  text: string;
  chars: number;
}

export interface NormalizeIssue {
  code:
    | "empty"
    | "too_short"
    | "too_long"
    | "code_heavy"
    | "link_heavy"
    | "mixed_script"
    | "unreadable_ratio";
  detail: string;
  severity: "warn" | "block";
}

export interface NormalizeResult {
  segments: Segment[];
  chars: number; // จำนวนอักขระรวมหลัง normalize = ฐานคิดเครดิต
  rawChars: number; // ก่อนทำอะไรเลย
  cleanedChars: number; // หลังตัด markdown/html/โค้ด/ลิงก์/emoji
  strippedChars: number; // rawChars - cleanedChars = อักขระที่ "ไม่ต้องจ่าย"
  issues: NormalizeIssue[];
  blocked: boolean; // true = ไม่ควรส่งเข้า TTS (กันเผาเครดิตทิ้ง)
  langDetected: "th" | "en" | "mixed";
  thaiRatio: number; // สัดส่วนอักขระไทยต่อ (ไทย+ละติน) 0..1
  // ภาษาที่จะบอก ElevenLabs เสมอ — ห้ามเป็น undefined
  // เนื้อหาปนสองภาษา (บทฝึกคำศัพท์) ถ้าไม่บอกภาษา โมเดลจะเดาจากข้อความ
  // ที่มีอังกฤษเยอะ แล้วอ่านอักษรไทยด้วยหน่วยเสียงอังกฤษ = ฟังไม่รู้เรื่อง
  languageCode: "th" | "en";
}

// ── แผนงาน 1 ชิ้น หลังผ่าน check + revise + budget ──
export interface RenderPlan {
  item: ContentItem;
  normalized: NormalizeResult;
  renderKey: string; // hash(เนื้อหา + โปรไฟล์ + เสียง + โมเดล) — dedupe key
  voiceId: string;
  modelId: string;
  estimatedCredits: number;
  decision: "render" | "skip_unchanged" | "skip_blocked" | "skip_budget";
  reason?: string;
}

export interface RenderOutcome {
  itemId: string;
  title: string;
  renderKey: string;
  ok: boolean;
  segments: number;
  chars: number;
  credits: number; // เครดิตที่ใช้จริง (dry-run = 0)
  estimatedCredits: number; // ประเมินก่อนยิง — ใช้ดูค่าใช้จ่ายตอน dry-run
  modelId: string;
  voiceId: string;
  audioUrl?: string;
  durationMs?: number;
  error?: string;
}

// ── สรุปผล 1 รอบการทำงาน (1 cron tick) ──
export interface CycleReport {
  runId: string;
  startedAt: string;
  finishedAt: string;
  source: string;
  profileVersion: string;
  profileHash: string;
  codeRevision: string;
  codeChanged: boolean;
  fetched: number;
  planned: number;
  rendered: number;
  skipped: { unchanged: number; blocked: number; budget: number };
  creditsSpent: number; // ใช้จริงในรอบนี้
  creditsEstimated: number; // ที่ประเมินไว้สำหรับงานที่วางแผน (ดูได้แม้ dry-run)
  budget: BudgetPlan;
  outcomes: RenderOutcome[];
  errors: string[];
  dryRun: boolean;
}

// ── งบเครดิต ──
export interface BudgetPlan {
  known: boolean; // อ่านโควตาจริงจาก ElevenLabs ได้ไหม
  used: number;
  limit: number;
  remaining: number;
  daysLeftInPeriod: number;
  // "pace" = ควรใช้วันละเท่าไรถึงจะใช้โควตาที่จ่ายเงินไปแล้วให้หมดพอดี
  pacePerDay: number;
  runCap: number; // เพดานเครดิตของรอบนี้
  underPace: boolean; // ใช้ช้ากว่าที่จ่าย → เปิดโหมดคุณภาพสูง + backfill
  overPace: boolean; // ใช้เร็วเกิน → สลับไปโมเดลถูก + เข้มเรื่อง priority
  tier: "quality" | "balanced" | "economy";
}

// ── แหล่งเนื้อหา (pluggable) ──
export interface ContentSource {
  name: string;
  mode: string;
  enabled(): boolean;
  describe(): string;
  fetchItems(opts: { limit: number; since?: string }): Promise<ContentItem[]>;
}
