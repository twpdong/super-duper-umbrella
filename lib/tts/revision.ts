// ─────────────────────────────────────────────────────────────────────────────
// Revision tracking — "ตรวจว่ามี code-base อัปเดตใหม่ไหม"
//
// สองชั้น:
//   1. codeRevision  — SHA ของ deployment (Vercel ใส่ให้อัตโนมัติ) ใช้ log/ตรวจสอบ
//   2. profileHash   — ลายเซ็นของ "ชุดคำสั่ง" ที่ใช้เรนเดอร์จริง (lib/tts/profile.ts)
//
// ตัวที่ทำให้ "เรนเดอร์ใหม่" คือ (2) เพราะมันคือสิ่งที่กระทบผลลัพธ์เสียงจริง ๆ
// การ deploy ที่ไม่ได้แตะกติกาการอ่าน จะไม่ทำให้เผาเครดิตซ้ำโดยเปล่าประโยชน์
// ─────────────────────────────────────────────────────────────────────────────

import { selectRows, insertRows, dbEnabled } from "@/lib/db";
import { loadProfile, profileHash, PROFILE_VERSION } from "./profile";

export interface RevisionState {
  codeRevision: string;
  profileVersion: string;
  profileHash: string;
  previousProfileHash: string | null;
  codeChanged: boolean; // กติกาการอ่านเปลี่ยนจากรอบก่อน → ของเดิม "เก่า" แล้ว
}

export function codeRevision(): string {
  return (
    process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 12) ||
    process.env.GIT_COMMIT_SHA?.slice(0, 12) ||
    "local"
  );
}

export async function currentRevision(): Promise<RevisionState> {
  const profile = loadProfile();
  const hash = profileHash(profile);

  let previous: string | null = null;
  if (dbEnabled()) {
    const rows = await selectRows(
      "tts_runs",
      "select=profile_hash&order=started_at.desc&limit=1"
    );
    const p = rows[0]?.profile_hash;
    previous = typeof p === "string" ? p : null;
  }

  return {
    codeRevision: codeRevision(),
    profileVersion: PROFILE_VERSION,
    profileHash: hash,
    previousProfileHash: previous,
    codeChanged: previous != null && previous !== hash,
  };
}

// บันทึกผลรอบการทำงาน (ใช้เป็น watermark ของรอบถัดไปด้วย)
export async function recordRun(row: Record<string, unknown>): Promise<void> {
  await insertRows("tts_runs", [row]);
}
