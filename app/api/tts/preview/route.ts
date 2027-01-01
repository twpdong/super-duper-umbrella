import { NextRequest, NextResponse } from "next/server";
import { normalize } from "@/lib/tts/normalize";
import { loadProfile, profileHash } from "@/lib/tts/profile";
import { getSubscription, creditsPerChar } from "@/lib/tts/elevenlabs";
import { planBudget, modelForBudget } from "@/lib/tts/budget";
import type { Lang } from "@/lib/tts/types";

export const dynamic = "force-dynamic";

// ตรวจ + แก้ (CHECK/REVISE) โดยไม่เสียเครดิตแม้แต่หน่วยเดียว
// ใช้ดูว่าข้อความจะถูกอ่านออกมาหน้าตาแบบไหน ตัดท่อนยังไง และจะเสียเท่าไร
// POST { text: string, lang?: 'th'|'en'|'auto' }
export async function POST(req: NextRequest) {
  let text = "";
  let lang: Lang = "auto";
  try {
    const body = await req.json();
    text = typeof body?.text === "string" ? body.text : "";
    if (body?.lang === "th" || body?.lang === "en") lang = body.lang;
  } catch {
    return NextResponse.json({ error: "invalid body" }, { status: 400 });
  }
  if (!text.trim()) return NextResponse.json({ error: "empty text" }, { status: 400 });

  const profile = loadProfile();
  const result = normalize(text, lang, profile);

  const budget = planBudget(await getSubscription());
  const model = modelForBudget(budget, result.languageCode);
  const credits = Math.ceil(result.chars * creditsPerChar(model.id));

  return NextResponse.json({
    profile: { version: profile.version, hash: profileHash(profile) },
    langDetected: result.langDetected,
    thaiRatio: Number(result.thaiRatio.toFixed(3)),
    languageCode: result.languageCode, // ภาษาที่จะบอก ElevenLabs จริง ๆ
    blocked: result.blocked,
    issues: result.issues,
    rawChars: result.rawChars,
    cleanedChars: result.cleanedChars,
    normalizedChars: result.chars,
    // อักขระที่ "ไม่ต้องจ่าย" เพราะ markdown/โค้ด/ลิงก์/emoji ถูกตัดออกก่อนส่ง
    // (ตัวเลขสุดท้ายอาจโตขึ้นจากการขยายตัวเลขไทยเป็นคำอ่าน — แลกกับการอ่านถูก)
    charsStripped: result.strippedChars,
    model: { id: model.id, label: model.label, creditsPerChar: model.creditsPerChar },
    estimatedCredits: credits,
    segments: result.segments,
  });
}
