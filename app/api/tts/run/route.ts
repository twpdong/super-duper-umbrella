import { NextRequest, NextResponse } from "next/server";
import { runCycle } from "@/lib/tts/pipeline";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

// สั่งรันด้วยมือ (นอกตารางเวลา)
// POST { dryRun?: boolean, fullScan?: boolean, limit?: number, itemIds?: string[], source?: string }
//
// ค่าเริ่มต้นคือ dryRun = true โดยเจตนา — การเสียเครดิตต้องเป็นการ "สั่งชัด ๆ" เท่านั้น
export async function POST(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  let body: Record<string, unknown> = {};
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    // ไม่มี body = ใช้ค่าเริ่มต้นทั้งหมด
  }

  const limit = Number(body.limit);
  try {
    const report = await runCycle({
      source: typeof body.source === "string" ? body.source : undefined,
      dryRun: body.dryRun === false ? false : true,
      fullScan: body.fullScan === true,
      limit: Number.isFinite(limit) && limit > 0 ? limit : undefined,
      itemIds: Array.isArray(body.itemIds) ? (body.itemIds as string[]).map(String) : undefined,
    });
    return NextResponse.json(report);
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      { status: 500 }
    );
  }
}
