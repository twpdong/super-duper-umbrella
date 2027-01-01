import { NextResponse } from "next/server";
import { getSubscription, listVoices, ttsEnabled, resolveVoice } from "@/lib/tts/elevenlabs";
import { planBudget, modelForBudget, describeBudget } from "@/lib/tts/budget";
import { loadProfile, profileHash } from "@/lib/tts/profile";
import { getSource } from "@/lib/tts/sources";
import { currentRevision } from "@/lib/tts/revision";
import { dbEnabled } from "@/lib/db";
import { storageEnabled } from "@/lib/tts/store";

export const dynamic = "force-dynamic";

// สุขภาพของระบบ + โควตา + ชุดคำสั่งที่ใช้อยู่ — ดูก่อนสั่งรันจริง
export async function GET() {
  const sub = await getSubscription();
  const budget = planBudget(sub);
  // ไม่มีเนื้อหาให้ดูภาษา จึงรายงานทั้งสองภาษา — โมเดลต่างกันตามภาษา
  const modelTh = modelForBudget(budget, "th");
  const modelEn = modelForBudget(budget, "en");
  const profile = loadProfile();
  const source = getSource();
  const rev = await currentRevision();

  return NextResponse.json({
    wiring: {
      elevenlabs: ttsEnabled(),
      database: dbEnabled(),
      storage: storageEnabled(),
      voiceConfigured: Boolean(resolveVoice("th")),
    },
    source: { name: source.name, mode: source.mode, describe: source.describe() },
    profile: {
      version: profile.version,
      hash: profileHash(profile),
      previousHash: rev.previousProfileHash,
      changedSinceLastRun: rev.codeChanged,
      chunk: profile.chunk,
      lexiconEntries: profile.lexicon.length,
    },
    codeRevision: rev.codeRevision,
    model: { th: modelTh, en: modelEn },
    budget,
    budgetSummary: describeBudget(budget),
    voices: (await listVoices()).slice(0, 25),
  });
}
