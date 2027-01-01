#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────────
// tts CLI — ควบคุมลูป TTS จากเครื่อง (ไม่มี dependency, node 18+)
//
//   npm run tts -- status                  ดูโควตา + ชุดคำสั่ง + การเชื่อมต่อ
//   npm run tts -- voices                  รายชื่อเสียง + voice_id
//   npm run tts -- preview <ไฟล์|->        ตรวจ/แก้ข้อความ + ประเมินราคา (ไม่เสียเครดิต)
//   npm run tts -- run                     รันลูปแบบ dry-run (ค่าเริ่มต้น — ปลอดภัย)
//   npm run tts -- run --live              รันจริง (เสียเครดิต)
//   npm run tts -- run --live --full       รันจริง + กวาดทั้งชุดเพื่อไล่ backlog
//   npm run tts -- run --limit 10
//
// ตั้งค่า: TTS_BASE_URL (ค่าเริ่มต้น http://localhost:3000), CRON_SECRET (ถ้าตั้งไว้)
// ─────────────────────────────────────────────────────────────────────────────

import { readFile } from "node:fs/promises";

const BASE = (process.env.TTS_BASE_URL || "http://localhost:3000").replace(/\/$/, "");
const SECRET = process.env.CRON_SECRET;

const [, , cmd, ...rest] = process.argv;

function authHeaders() {
  return SECRET ? { Authorization: `Bearer ${SECRET}` } : {};
}

function flag(name) {
  return rest.includes(`--${name}`);
}

function opt(name, fallback) {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 && rest[i + 1] ? rest[i + 1] : fallback;
}

async function api(path, init = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...authHeaders(), ...(init.headers || {}) },
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  if (!res.ok) {
    console.error(`✖ HTTP ${res.status} ${path}`);
    console.error(typeof body === "string" ? body.slice(0, 500) : JSON.stringify(body, null, 2));
    process.exit(1);
  }
  return body;
}

function n(v) {
  return Number(v ?? 0).toLocaleString();
}

// ── commands ────────────────────────────────────────────────────────────────

async function status() {
  const s = await api("/api/tts/status");
  const w = s.wiring;
  const tick = (b) => (b ? "✓" : "✗");
  console.log("── การเชื่อมต่อ ──");
  console.log(`  ${tick(w.elevenlabs)} ElevenLabs   ${tick(w.voiceConfigured)} เสียง`);
  console.log(`  ${tick(w.database)} Supabase (dedupe)   ${tick(w.storage)} Storage`);
  console.log("\n── แหล่งเนื้อหา ──");
  console.log(`  ${s.source.describe}`);
  console.log("\n── ชุดคำสั่งการอ่าน ──");
  console.log(`  v${s.profile.version} · hash ${s.profile.hash} · คำอ่าน ${s.profile.lexiconEntries} รายการ`);
  console.log(`  เปลี่ยนจากรอบก่อน: ${s.profile.changedSinceLastRun ? "ใช่ → จะเรนเดอร์ใหม่" : "ไม่"}`);
  console.log(`  code revision: ${s.codeRevision}`);
  console.log("\n── โควตา ──");
  console.log(`  ${s.budgetSummary}`);
  // โมเดลขึ้นกับภาษาของเนื้อหา จึงแสดงทั้งสองภาษา
  for (const [lang, m] of Object.entries(s.model ?? {})) {
    console.log(`  โมเดล (${lang}): ${m.id} (${m.label}, ${m.creditsPerChar} เครดิต/อักขระ)`);
  }
  if (!w.elevenlabs) console.log("\n⚠️  ยังไม่ได้ตั้ง ELEVENLABS_API_KEY — ทุกคำสั่งจะเป็น dry-run");
  if (!w.database) console.log("⚠️  ยังไม่ได้ตั้ง Supabase — ตรวจงานซ้ำไม่ได้ เสี่ยงจ่ายเครดิตซ้ำ");
  if (!w.storage) console.log("⚠️  ยังไม่ได้ตั้ง storage — เสียงจะถูกทิ้ง ระบบจะไม่ยอมจ่ายเครดิต");
}

async function voices() {
  const s = await api("/api/tts/status");
  if (!s.voices?.length) {
    console.log("ไม่พบเสียง — ตรวจ ELEVENLABS_API_KEY");
    return;
  }
  for (const v of s.voices) {
    const labels = v.labels ? Object.values(v.labels).join(", ") : "";
    console.log(`${v.voiceId}  ${v.name}${labels ? `  (${labels})` : ""}`);
  }
}

async function preview() {
  const file = rest.find((a) => !a.startsWith("--"));
  if (!file) {
    console.error("ใช้: npm run tts -- preview <ไฟล์|->");
    process.exit(1);
  }
  const text =
    file === "-" ? await readStdin() : await readFile(file, "utf8");

  const r = await api("/api/tts/preview", {
    method: "POST",
    body: JSON.stringify({ text, lang: opt("lang", "auto") }),
  });

  console.log(`ภาษา: ${r.langDetected} · ชุดคำสั่ง v${r.profile.version} (${r.profile.hash})`);
  console.log(
    `อักขระ: ${n(r.rawChars)} → ${n(r.normalizedChars)} ` +
      `(ตัดทิ้ง ${n(r.charsStripped)} จาก markdown/โค้ด/ลิงก์/emoji)`
  );
  console.log(`โมเดล: ${r.model.id} → ประเมิน ${n(r.estimatedCredits)} เครดิต`);
  if (r.issues?.length) {
    console.log("\n── ข้อสังเกต ──");
    for (const i of r.issues) console.log(`  [${i.severity}] ${i.code}: ${i.detail}`);
  }
  if (r.blocked) {
    console.log("\n⛔ ถูกบล็อก — จะไม่ถูกส่งเข้า TTS (ประหยัดเครดิต)");
    return;
  }
  console.log(`\n── ท่อนที่จะอ่าน (${r.segments.length}) ──`);
  for (const s of r.segments) {
    console.log(`\n[${s.index + 1}] (${s.chars} อักขระ)`);
    console.log(s.text);
  }
}

async function run() {
  const live = flag("live");
  const limit = Number(opt("limit", 0));
  const body = {
    dryRun: !live,
    fullScan: flag("full"),
    ...(limit > 0 ? { limit } : {}),
    ...(opt("source", null) ? { source: opt("source") } : {}),
  };

  if (live) console.log("⚡ โหมดรันจริง — จะใช้เครดิตจริง\n");
  const r = await api("/api/tts/run", { method: "POST", body: JSON.stringify(body) });

  console.log(`รอบ ${r.runId} · ${r.source} · ${r.dryRun ? "DRY-RUN" : "LIVE"}`);
  console.log(`ชุดคำสั่ง v${r.profileVersion} (${r.profileHash})${r.codeChanged ? " ← เปลี่ยนจากรอบก่อน" : ""}`);
  console.log(
    `ดึงมา ${r.fetched} · วางแผน ${r.planned} · เรนเดอร์ ${r.rendered} · ` +
      `ข้าม(เดิม ${r.skipped.unchanged} / บล็อก ${r.skipped.blocked} / งบ ${r.skipped.budget})`
  );
  console.log(
    r.dryRun
      ? `เครดิตที่จะใช้ (ประเมิน): ${n(r.creditsEstimated)}`
      : `เครดิตที่ใช้: ${n(r.creditsSpent)} (ประเมินไว้ ${n(r.creditsEstimated)})`
  );

  if (r.outcomes?.length) {
    console.log("\n── ผลรายชิ้น ──");
    for (const o of r.outcomes) {
      const mark = o.ok ? "✓" : "✖";
      const credits = r.dryRun ? `~${n(o.estimatedCredits)}` : n(o.credits);
      console.log(`  ${mark} ${o.title} — ${o.segments} ท่อน, ${n(o.chars)} อักขระ, ${credits} เครดิต`);
      if (o.audioUrl) console.log(`      ${o.audioUrl}`);
      if (o.error) console.log(`      ⚠️ ${o.error}`);
    }
  }
  if (r.errors?.length) {
    console.log("\n── ปัญหา ──");
    for (const e of r.errors) console.log(`  • ${e}`);
  }
  if (r.dryRun && !live) console.log("\nพอใจแล้วสั่งจริงด้วย:  npm run tts -- run --live");
}

function readStdin() {
  return new Promise((resolve) => {
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (d) => (buf += d));
    process.stdin.on("end", () => resolve(buf));
  });
}

const COMMANDS = { status, voices, preview, run };

const handler = COMMANDS[cmd];
if (!handler) {
  console.log(`ใช้: npm run tts -- <status|voices|preview|run> [ตัวเลือก]

  status                     โควตา + ชุดคำสั่ง + การเชื่อมต่อ
  voices                     รายชื่อเสียง + voice_id
  preview <ไฟล์|->           ตรวจ/แก้ + ประเมินราคา (ไม่เสียเครดิต)
  run [--live] [--full]      รันลูป (ไม่ใส่ --live = dry-run)
       [--limit N] [--source name]

  base URL: ${BASE}  (ตั้งด้วย TTS_BASE_URL)`);
  process.exit(cmd ? 1 : 0);
}

handler().catch((e) => {
  console.error(`✖ ${e.message}`);
  process.exit(1);
});
