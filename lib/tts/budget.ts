// ─────────────────────────────────────────────────────────────────────────────
// Budget / quota pacing — แก้ปัญหา "จ่ายบิลเต็ม แต่ใช้โควตาไม่คุ้ม"
//
// ทำ 2 ทางพร้อมกัน:
//   • กันใช้เกิน  — เพดานต่อรอบ + กันทะลุโควตารอบบิล
//   • กันใช้ไม่คุ้ม — คำนวณ "pace" ที่ควรใช้ต่อวันเพื่อให้โควตาหมดพอดีตอนรีเซ็ต
//     ถ้าใช้ช้ากว่า pace → ยกระดับเป็นโมเดลคุณภาพสูง + ดึงงาน backfill เข้ามาเติม
//     ถ้าใช้เร็วเกิน  → สลับไปโมเดลประหยัด + คัดเฉพาะ priority สูง
// ─────────────────────────────────────────────────────────────────────────────

import type { BudgetPlan } from "./types";
import {
  MODEL_CATALOG,
  modelFor,
  type ModelTier,
  type Subscription,
  type TtsLang,
} from "./elevenlabs";

const DAY_MS = 86_400_000;

function num(env: string | undefined, fallback: number): number {
  const n = Number(env);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function planBudget(sub: Subscription | null, now = Date.now()): BudgetPlan {
  // เพดานแข็งต่อรอบ (กันอุบัติเหตุ เช่น source ส่งข้อมูลซ้ำมาเป็นพัน ๆ ชิ้น)
  const hardRunCap = num(process.env.TTS_MAX_CREDITS_PER_RUN, 20_000);
  // สัดส่วนโควตาคงเหลือที่ยอมใช้ได้ในรอบเดียว
  const runShare = Math.min(Math.max(Number(process.env.TTS_RUN_SHARE ?? 0.25), 0.01), 1);
  // กันสำรองไว้ไม่แตะ เผื่องานด่วนนอกลูป
  const reserve = num(process.env.TTS_RESERVE_CREDITS, 2_000);

  if (!sub || sub.characterLimit <= 0) {
    // อ่านโควตาไม่ได้ → เดินแบบระมัดระวัง ใช้เพดานต่อรอบอย่างเดียว
    return {
      known: false,
      used: 0,
      limit: 0,
      remaining: hardRunCap,
      daysLeftInPeriod: 0,
      pacePerDay: 0,
      runCap: hardRunCap,
      underPace: false,
      overPace: false,
      tier: "balanced",
    };
  }

  const remainingRaw = Math.max(sub.characterLimit - sub.characterCount, 0);
  const remaining = Math.max(remainingRaw - reserve, 0);

  const resetMs = sub.nextResetUnix ? sub.nextResetUnix * 1000 : now + 30 * DAY_MS;
  const daysLeft = Math.max(Math.ceil((resetMs - now) / DAY_MS), 1);
  const pacePerDay = Math.floor(remaining / daysLeft);

  // ควรใช้ไปแล้วกี่เครดิต ณ จุดนี้ของรอบบิล (สมมติใช้สม่ำเสมอ)
  const periodDays = num(process.env.TTS_PERIOD_DAYS, 30);
  const elapsedDays = Math.max(periodDays - daysLeft, 0);
  const expectedUsed = (sub.characterLimit * elapsedDays) / periodDays;
  const drift = sub.characterCount - expectedUsed; // ติดลบ = ใช้ช้ากว่าที่จ่าย

  const slack = sub.characterLimit * 0.1; // โซนปกติ ±10%
  const underPace = drift < -slack;
  const overPace = drift > slack;

  const tier: ModelTier = underPace ? "quality" : overPace ? "economy" : "balanced";

  // ใช้ช้ากว่ากำหนด → เร่งได้ถึง 2 เท่าของ pace รายวัน เพื่อไล่โควตาที่จ่ายไปแล้วให้ทัน
  const paceCap = underPace ? pacePerDay * 2 : pacePerDay;
  const runCap = Math.max(
    0,
    Math.min(hardRunCap, Math.floor(remaining * runShare), Math.max(paceCap, 0) || hardRunCap)
  );

  return {
    known: true,
    used: sub.characterCount,
    limit: sub.characterLimit,
    remaining,
    daysLeftInPeriod: daysLeft,
    pacePerDay,
    runCap,
    underPace,
    overPace,
    tier,
  };
}

// โมเดลขึ้นกับ "ภาษาก่อน งบทีหลัง" — เลือก tier ที่พูดภาษานั้นไม่ได้ = เสียงพัง
export function modelForBudget(
  b: BudgetPlan,
  lang: TtsLang
): { id: string; creditsPerChar: number; label: string } {
  const forced = process.env.TTS_FORCE_MODEL;
  if (forced) {
    const hit = Object.values(MODEL_CATALOG).find((m) => m.id === forced);
    if (hit) return { id: hit.id, creditsPerChar: hit.creditsPerChar, label: hit.label };
    return { id: forced, creditsPerChar: 1.0, label: "กำหนดเอง" };
  }
  return modelFor(b.tier, lang);
}

export function describeBudget(b: BudgetPlan): string {
  if (!b.known) return `โควตา: อ่านไม่ได้ — จำกัดที่ ${b.runCap.toLocaleString()} เครดิต/รอบ`;
  const pct = b.limit > 0 ? ((b.used / b.limit) * 100).toFixed(0) : "—";
  const pace = b.underPace ? "ใช้ช้ากว่าที่จ่าย ⚠️" : b.overPace ? "ใช้เร็วกว่ากำหนด" : "ตามจังหวะ";
  return (
    `โควตา ${b.used.toLocaleString()}/${b.limit.toLocaleString()} (${pct}%) · ` +
    `เหลือ ${b.remaining.toLocaleString()} · อีก ${b.daysLeftInPeriod} วันรีเซ็ต · ` +
    `ควรใช้ ~${b.pacePerDay.toLocaleString()}/วัน · ${pace} · เพดานรอบนี้ ${b.runCap.toLocaleString()}`
  );
}
