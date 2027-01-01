// ─────────────────────────────────────────────────────────────────────────────
// Pipeline — ลูปหลัก 1 รอบ: CHECK → REVISE → PLAN → EXECUTE → RECORD
//
//  CHECK    ดึงเนื้อหาจาก source, เทียบ watermark + ลายเซ็นชุดคำสั่ง (profileHash)
//           → รู้ว่าอะไร "ใหม่/เปลี่ยน/กติกาการอ่านเปลี่ยน" และอะไรเรนเดอร์ไปแล้ว
//  REVISE   normalize + lexicon + ตัดท่อน + ประตูคุณภาพ (บล็อกเนื้อหาขยะก่อนจ่ายเงิน)
//  PLAN     จัดลำดับตาม priority แล้วตัดตามงบเครดิตของรอบ (pacing จาก budget.ts)
//  EXECUTE  ยิง ElevenLabs ทีละท่อนแบบ request stitching → ต่อ mp3 → อัปโหลด
//  RECORD   บันทึก renders/run + audit + แจ้งเตือนเมื่อมีปัญหา
//
// ทุกชั้นถูกออกแบบให้ "ไม่จ่ายเครดิตซ้ำ": ข้อความเดิม + โปรไฟล์เดิม = ข้าม
// ─────────────────────────────────────────────────────────────────────────────

import type {
  BudgetPlan,
  ContentItem,
  CycleReport,
  RenderOutcome,
  RenderPlan,
} from "./types";
import { loadProfile, profileHash } from "./profile";
import { normalize } from "./normalize";
import { shortHash } from "./hash";
import { currentRevision, recordRun, codeRevision } from "./revision";
import { getSource } from "./sources";
import { planBudget, modelForBudget, describeBudget } from "./budget";
import {
  getSubscription,
  synthesize,
  resolveVoice,
  ttsEnabled,
  creditsPerChar,
  supportsLanguage,
} from "./elevenlabs";
import { uploadAudio, concatMp3, audioPath, storageEnabled } from "./store";
import { insertRows, selectRows, dbEnabled, logSource } from "@/lib/db";
import { sendAlert } from "@/lib/alert";

export interface RunOptions {
  source?: string;
  dryRun?: boolean; // true = คิดคำนวณ/ประเมินราคา แต่ไม่ยิง API (ไม่เสียเครดิต)
  limit?: number; // จำนวนชิ้นสูงสุดที่ดึงมาพิจารณา
  fullScan?: boolean; // ไม่สนใจ watermark — กวาดทั้งชุด (ใช้ตอน backfill)
  itemIds?: string[]; // จำกัดเฉพาะบางชิ้น (ใช้ตอนสั่งมือ)
}

// ── watermark: รอบก่อนรันเมื่อไร ──
async function lastSuccessfulRunAt(): Promise<string | undefined> {
  if (!dbEnabled()) return undefined;
  const rows = await selectRows("tts_runs", "select=started_at&order=started_at.desc&limit=1");
  const v = rows[0]?.started_at;
  return typeof v === "string" ? v : undefined;
}

// ── เคยเรนเดอร์ renderKey เหล่านี้ไปแล้วหรือยัง ──
async function existingRenderKeys(keys: string[]): Promise<Set<string>> {
  if (!dbEnabled() || keys.length === 0) return new Set();
  const found = new Set<string>();
  // แบ่งเป็นก้อนกัน URL ยาวเกิน
  for (let i = 0; i < keys.length; i += 50) {
    const batch = keys.slice(i, i + 50);
    const rows = await selectRows(
      "tts_renders",
      `select=render_key&status=eq.ok&render_key=in.(${batch.join(",")})`
    );
    for (const r of rows) if (typeof r.render_key === "string") found.add(r.render_key);
  }
  return found;
}

// เสียงสมมติสำหรับ dry-run — ทำให้ประเมินราคาได้ก่อนเลือกเสียงจริง
const PLACEHOLDER_VOICE = "voice-unset";

// ── สร้างแผนรายชิ้น (REVISE + คิดราคา) ──
function buildPlan(
  item: ContentItem,
  phash: string,
  budget: BudgetPlan,
  dryRun: boolean
): RenderPlan | null {
  const profile = loadProfile();
  const normalized = normalize(item.text, item.lang, profile);

  // โมเดลต้องเลือก "ต่อชิ้น" เพราะแต่ละชิ้นภาษาไม่เหมือนกัน และโมเดลที่พูด
  // ภาษานั้นไม่ได้จะให้เสียงที่ฟังไม่ออก (หรือ 400 ถ้าส่ง language_code ไปด้วย)
  const modelId = modelForBudget(budget, normalized.languageCode).id;

  // เลือกเสียงด้วยภาษาที่สรุปแล้ว ไม่ใช่ "mixed" ที่ตัดสินใจอะไรไม่ได้
  const voiceId =
    resolveVoice(normalized.languageCode, item.voiceId) ?? (dryRun ? PLACEHOLDER_VOICE : null);

  if (!voiceId) return null; // ไม่มีเสียงให้ใช้ → ผู้เรียกจัดการเป็น error รวม

  // dedupe key: ข้อความ "หลัง" normalize เท่านั้น — แก้ typo ที่ถูก strip ทิ้งอยู่แล้ว
  // จะไม่ทำให้ต้องจ่ายเรนเดอร์ใหม่
  const renderKey = shortHash(
    [normalized.segments.map((s) => s.text).join("\u0000"), phash, voiceId, modelId].join("\u0001")
  );

  return {
    item,
    normalized,
    renderKey,
    voiceId,
    modelId,
    estimatedCredits: Math.ceil(normalized.chars * creditsPerChar(modelId)),
    decision: normalized.blocked ? "skip_blocked" : "render",
    reason: normalized.blocked
      ? normalized.issues.filter((i) => i.severity === "block").map((i) => i.detail).join("; ")
      : undefined,
  };
}

// ── EXECUTE: สังเคราะห์ทุกท่อนของ 1 ชิ้น ──
async function renderItem(plan: RenderPlan, dryRun: boolean): Promise<RenderOutcome> {
  const started = Date.now();
  const base: RenderOutcome = {
    itemId: plan.item.id,
    title: plan.item.title,
    renderKey: plan.renderKey,
    ok: false,
    segments: plan.normalized.segments.length,
    chars: plan.normalized.chars,
    credits: 0,
    estimatedCredits: plan.estimatedCredits,
    modelId: plan.modelId,
    voiceId: plan.voiceId,
  };

  if (dryRun) {
    return { ...base, ok: true, credits: 0, durationMs: 0 };
  }

  const profile = loadProfile();
  const segs = plan.normalized.segments;
  const parts: Uint8Array[] = [];
  let credits = 0;

  for (let i = 0; i < segs.length; i++) {
    const res = await synthesize({
      text: segs[i].text,
      voiceId: plan.voiceId,
      modelId: plan.modelId,
      outputFormat: profile.voice.outputFormat,
      voiceSettings: profile.voice.settings,
      // บอกภาษาเมื่อโมเดลรับเท่านั้น — ส่งไปหาโมเดลที่ไม่รองรับได้ 400
      // unsupported_language ทั้งคำขอ (ไม่ใช่แค่เสียงเพี้ยน)
      languageCode: supportsLanguage(plan.modelId, plan.normalized.languageCode)
        ? plan.normalized.languageCode
        : undefined,
      applyTextNormalization: profile.voice.applyTextNormalization,
      // ต่อบริบทหน้า/หลัง เพื่อให้น้ำเสียงข้ามท่อนไม่สะดุด
      previousText: profile.voice.requestStitching ? segs[i - 1]?.text : undefined,
      nextText: profile.voice.requestStitching ? segs[i + 1]?.text : undefined,
    });

    if (!res.ok || !res.audio) {
      return {
        ...base,
        credits,
        durationMs: Date.now() - started,
        error: `ท่อน ${i + 1}/${segs.length}: ${res.error ?? "ไม่ทราบสาเหตุ"}`,
      };
    }
    parts.push(res.audio);
    credits += Math.ceil(segs[i].chars * creditsPerChar(plan.modelId));
  }

  const audio = concatMp3(parts);
  const path = audioPath(plan.item.source, plan.item.id, plan.renderKey);
  const up = await uploadAudio(path, audio);

  return {
    ...base,
    ok: true,
    credits,
    durationMs: Date.now() - started,
    audioUrl: up.publicUrl,
    error: up.ok ? undefined : `อัปโหลดไม่สำเร็จ: ${up.error}`,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// ลูปหลัก
// ─────────────────────────────────────────────────────────────────────────────
export async function runCycle(opts: RunOptions = {}): Promise<CycleReport> {
  const startedAt = new Date().toISOString();
  const runId = shortHash(`${startedAt}:${Math.random()}`);
  const errors: string[] = [];
  const dryRun = opts.dryRun ?? false;

  // ── 1. CHECK: ชุดคำสั่ง/โค้ดเปลี่ยนไหม ──
  const rev = await currentRevision();
  const phash = rev.profileHash;

  // ── 2. งบเครดิต (ต้องรู้ก่อน เพราะมันกำหนด tier → โมเดล → กระทบ renderKey) ──
  // โมเดลจริงเลือกใน buildPlan เพราะขึ้นกับภาษาของแต่ละชิ้น
  const sub = await getSubscription();
  const budget = planBudget(sub);

  // ไม่มี DB = dedupe ไม่ได้ → จำกัดวงเงินไว้ก่อน กันเรนเดอร์ซ้ำทุกรอบ
  if (!dbEnabled()) {
    const cap = Number(process.env.TTS_NO_DB_CAP ?? 5000);
    budget.runCap = Math.min(budget.runCap, cap);
    errors.push(
      `ไม่ได้ตั้ง Supabase — ตรวจงานซ้ำไม่ได้ จำกัดรอบนี้ที่ ${cap.toLocaleString()} เครดิต`
    );
  }

  // ── 3. ดึงเนื้อหา ──
  // ใช้ช้ากว่าที่จ่าย → กวาดทั้งชุดเพื่อหา backlog ที่ยังไม่เคยทำเสียง (ใช้โควตาให้คุ้ม)
  const fullScan = opts.fullScan ?? budget.underPace;
  const since = fullScan ? undefined : await lastSuccessfulRunAt();
  const source = getSource(opts.source);
  const limit = opts.limit ?? Number(process.env.TTS_ITEMS_PER_RUN ?? 50);

  let items: ContentItem[] = [];
  try {
    items = await source.fetchItems({ limit, since });
    await logSource(`tts:${source.name}`, "ok", undefined, {
      mode: source.mode,
      fetched: items.length,
      fullScan,
      since: since ?? null,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    errors.push(`ดึงเนื้อหาไม่สำเร็จ: ${msg}`);
    await logSource(`tts:${source.name}`, "error", undefined, { error: msg });
  }

  if (opts.itemIds?.length) {
    const want = new Set(opts.itemIds);
    items = items.filter((i) => want.has(i.id));
  }

  // ไม่มี API key = ยิงจริงไม่ได้อยู่แล้ว → ถอยเป็น dry-run แทนที่จะล้มทั้งรอบ
  // ไม่มีที่เก็บไฟล์ = จ่ายเครดิตแล้วเสียงถูกทิ้ง → ถอยเป็น dry-run เหมือนกัน
  // (เจอจากการรันจริง: สองรอบเสีย 760 เครดิต ไม่ได้ไฟล์เสียงสักไฟล์)
  const noStorage = !storageEnabled() && process.env.TTS_ALLOW_NO_STORAGE !== "1";
  const effectiveDryRun = dryRun || !ttsEnabled() || noStorage;
  if (!ttsEnabled() && !dryRun) {
    errors.push("ไม่ได้ตั้ง ELEVENLABS_API_KEY — รันเป็น dry-run แทน");
  }
  if (noStorage && !dryRun && ttsEnabled()) {
    errors.push(
      "ไม่ได้ตั้ง storage — เสียงที่เรนเดอร์จะถูกทิ้ง จึงไม่ยอมจ่ายเครดิต " +
        "(รันเป็น dry-run แทน; ตั้ง TTS_ALLOW_NO_STORAGE=1 ถ้าตั้งใจทิ้งจริง)"
    );
  }

  // ── 4. REVISE + คิดราคา ──
  const plans: RenderPlan[] = [];
  let missingVoice = 0;
  for (const item of items) {
    const p = buildPlan(item, phash, budget, effectiveDryRun);
    if (!p) {
      missingVoice++;
      continue;
    }
    plans.push(p);
  }
  if (missingVoice > 0) {
    errors.push(
      `${missingVoice} ชิ้นไม่มีเสียงที่ใช้ได้ — ตั้ง ELEVENLABS_VOICE_ID หรือ TTS_VOICE_MAP`
    );
  }

  // ── 5. ตรวจว่าเคยทำไปแล้วหรือยัง (dedupe = ตัวประหยัดเครดิตหลัก) ──
  const done = await existingRenderKeys(
    plans.filter((p) => p.decision === "render").map((p) => p.renderKey)
  );
  for (const p of plans) {
    if (p.decision === "render" && done.has(p.renderKey)) {
      p.decision = "skip_unchanged";
      p.reason = "เนื้อหา+ชุดคำสั่งเดิม เคยเรนเดอร์แล้ว";
    }
  }

  // ── 6. PLAN: เรียงตาม priority แล้วตัดตามงบ ──
  const queue = plans
    .filter((p) => p.decision === "render")
    .sort((a, b) => b.item.priority - a.item.priority || a.estimatedCredits - b.estimatedCredits);

  let budgeted = 0;
  const toRender: RenderPlan[] = [];
  for (const p of queue) {
    if (budgeted + p.estimatedCredits > budget.runCap) {
      p.decision = "skip_budget";
      p.reason = `เกินงบรอบนี้ (ใช้ไป ${budgeted.toLocaleString()}/${budget.runCap.toLocaleString()})`;
      continue;
    }
    budgeted += p.estimatedCredits;
    toRender.push(p);
  }

  // ── 7. EXECUTE ──
  const outcomes: RenderOutcome[] = [];
  let creditsSpent = 0;
  for (const p of toRender) {
    const out = await renderItem(p, effectiveDryRun);
    creditsSpent += out.credits;
    outcomes.push(out);
    if (!out.ok) errors.push(`${p.item.title}: ${out.error}`);
    // เจอ error ติดกันหลายชิ้น = น่าจะโควตาหมด/คีย์มีปัญหา → หยุดกันเผาเวลา+เงิน
    if (outcomes.filter((o) => !o.ok).length >= 3) {
      errors.push("ล้มเหลวติดกัน 3 ชิ้น — หยุดรอบนี้เพื่อความปลอดภัย");
      break;
    }
  }

  // ── 8. RECORD ──
  const finishedAt = new Date().toISOString();
  const skipped = {
    unchanged: plans.filter((p) => p.decision === "skip_unchanged").length,
    blocked: plans.filter((p) => p.decision === "skip_blocked").length,
    budget: plans.filter((p) => p.decision === "skip_budget").length,
  };

  if (!effectiveDryRun && outcomes.length > 0) {
    await insertRows(
      "tts_renders",
      outcomes.map((o) => ({
        render_key: o.renderKey,
        source: source.name,
        item_id: o.itemId,
        title: o.title,
        profile_hash: phash,
        profile_version: rev.profileVersion,
        model_id: o.modelId,
        voice_id: o.voiceId,
        chars: o.chars,
        segments: o.segments,
        credits: o.credits,
        audio_url: o.audioUrl ?? null,
        status: o.ok ? "ok" : "error",
        error: o.error ?? null,
        duration_ms: o.durationMs ?? null,
      })),
      { upsert: true }
    );
  }

  const report: CycleReport = {
    runId,
    startedAt,
    finishedAt,
    source: source.name,
    profileVersion: rev.profileVersion,
    profileHash: phash,
    codeRevision: rev.codeRevision,
    codeChanged: rev.codeChanged,
    fetched: items.length,
    planned: toRender.length,
    rendered: outcomes.filter((o) => o.ok).length,
    skipped,
    creditsSpent,
    creditsEstimated: budgeted,
    budget,
    outcomes,
    errors,
    dryRun: effectiveDryRun,
  };

  await recordRun({
    run_id: runId,
    source: source.name,
    started_at: startedAt,
    finished_at: finishedAt,
    profile_hash: phash,
    profile_version: rev.profileVersion,
    code_revision: rev.codeRevision,
    full_scan: fullScan,
    dry_run: effectiveDryRun,
    fetched: items.length,
    rendered: report.rendered,
    skipped_unchanged: skipped.unchanged,
    skipped_blocked: skipped.blocked,
    skipped_budget: skipped.budget,
    credits_spent: creditsSpent,
    quota_used: budget.known ? budget.used : null,
    quota_limit: budget.known ? budget.limit : null,
    errors: errors.length ? errors : null,
  });

  await maybeAlert(report);
  return report;
}

// ── แจ้งเตือนเฉพาะเรื่องที่ต้องลงมือ (ไม่สแปมทุกรอบ) ──
async function maybeAlert(r: CycleReport): Promise<void> {
  const failed = r.outcomes.filter((o) => !o.ok).length;

  if (failed > 0) {
    await sendAlert({
      level: "high",
      title: `🔇 TTS ล้มเหลว ${failed} ชิ้น (${r.source})`,
      body:
        `รอบ ${r.runId} · เรนเดอร์สำเร็จ ${r.rendered}/${r.planned}\n` +
        r.errors.slice(0, 5).join("\n"),
    });
  }

  // "จ่ายบิลแล้วใช้ไม่คุ้ม" — เตือนเมื่อใกล้รีเซ็ตแต่โควตายังเหลือเยอะ
  if (r.budget.known && r.budget.underPace && r.budget.daysLeftInPeriod <= 7) {
    const leftPct = ((r.budget.remaining / Math.max(r.budget.limit, 1)) * 100).toFixed(0);
    await sendAlert({
      level: "info",
      title: `💸 โควตา ElevenLabs เหลือ ${leftPct}% อีก ${r.budget.daysLeftInPeriod} วันรีเซ็ต`,
      body:
        `${describeBudget(r.budget)}\n` +
        `คงค้างรอทำ: ${r.skipped.budget} ชิ้น — ปรับ TTS_RUN_SHARE / TTS_MAX_CREDITS_PER_RUN เพื่อเร่งใช้โควตา`,
    });
  }
}

export { describeBudget, codeRevision };
