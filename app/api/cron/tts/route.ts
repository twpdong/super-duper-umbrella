import { NextRequest, NextResponse } from "next/server";
import { runCycle, describeBudget } from "@/lib/tts/pipeline";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

// Vercel Cron แนบ Authorization: Bearer ${CRON_SECRET} อัตโนมัติเมื่อมี env นี้
function authorized(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return true; // dev: ไม่ตั้ง secret → ปล่อยผ่าน
  return req.headers.get("authorization") === `Bearer ${secret}`;
}

// รอบงานตั้งเวลา: CHECK → REVISE → PLAN → EXECUTE → RECORD
// ?dry=1      ประเมินอย่างเดียว ไม่เสียเครดิต
// ?full=1     กวาดทั้งชุด ไม่สนใจ watermark (ใช้ไล่ backlog)
// ?limit=N    จำกัดจำนวนชิ้นที่พิจารณาในรอบนี้
export async function GET(req: NextRequest) {
  if (!authorized(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const sp = req.nextUrl.searchParams;
  const limitRaw = Number(sp.get("limit"));

  try {
    const report = await runCycle({
      source: sp.get("source") ?? undefined,
      dryRun: sp.get("dry") === "1",
      fullScan: sp.get("full") === "1",
      limit: Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : undefined,
    });

    return NextResponse.json({
      // ok = ไม่มีชิ้นไหนเรนเดอร์ล้มเหลว (คำเตือนเรื่อง config อยู่ใน notes)
      ok: report.outcomes.every((o) => o.ok),
      runId: report.runId,
      source: report.source,
      dryRun: report.dryRun,
      codeChanged: report.codeChanged,
      profile: { version: report.profileVersion, hash: report.profileHash },
      codeRevision: report.codeRevision,
      counts: {
        fetched: report.fetched,
        planned: report.planned,
        rendered: report.rendered,
        skipped: report.skipped,
      },
      creditsSpent: report.creditsSpent,
      creditsEstimated: report.creditsEstimated,
      budget: describeBudget(report.budget),
      outcomes: report.outcomes.map((o) => ({
        item: o.itemId,
        title: o.title,
        ok: o.ok,
        chars: o.chars,
        segments: o.segments,
        credits: o.credits,
        estimatedCredits: o.estimatedCredits,
        audioUrl: o.audioUrl,
        error: o.error,
      })),
      notes: report.errors,
    });
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      { status: 500 }
    );
  }
}
