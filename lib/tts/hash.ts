// ─────────────────────────────────────────────────────────────────────────────
// Hashing — ใช้สร้าง "content fingerprint" สำหรับ dedupe งาน TTS
// หัวใจของการประหยัดเครดิต: ข้อความเดิม + โปรไฟล์เดิม = ไม่สังเคราะห์ซ้ำ
// ─────────────────────────────────────────────────────────────────────────────

import { createHash } from "node:crypto";

export function sha256(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

// hash แบบสั้น (16 hex) — พอสำหรับ dedupe key และอ่านง่ายใน log
export function shortHash(input: string): string {
  return sha256(input).slice(0, 16);
}

// hash object แบบ stable (เรียง key) — ใช้ hash โปรไฟล์/ชุดคำสั่ง
export function stableHash(obj: unknown): string {
  return shortHash(stableStringify(obj));
}

function stableStringify(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  const keys = Object.keys(v as Record<string, unknown>).sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${stableStringify((v as Record<string, unknown>)[k])}`)
    .join(",")}}`;
}
