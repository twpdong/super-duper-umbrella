// ─────────────────────────────────────────────────────────────────────────────
// Seedlings LMS — content source adapter
//
// รองรับ 3 โหมด เลือกด้วย SEEDLINGS_MODE (ไม่ตั้ง = auto เดาจาก env ที่มี):
//   http     — GET SEEDLINGS_API_URL  (+ SEEDLINGS_API_TOKEN ถ้ามี)
//   supabase — อ่านจากตารางใน Supabase (SEEDLINGS_TABLE, ค่าเริ่มต้น seedlings_lessons)
//   local    — อ่านไฟล์ .md/.mdx/.txt/.json ใน content/seedlings/
//
// การ map field ยืดหยุ่น: ตั้ง SEEDLINGS_FIELD_MAP ได้ ถ้า schema ฝั่ง LMS ใช้ชื่ออื่น
//   ตัวอย่าง: {"id":"lesson_id","title":"name","text":"body_md","updatedAt":"modified_at"}
// ─────────────────────────────────────────────────────────────────────────────

import { readdir, readFile, stat } from "node:fs/promises";
import { join, extname, relative } from "node:path";
import type { ContentItem, ContentSource, Lang } from "../types";
import { selectRows, dbEnabled } from "@/lib/db";

const DEFAULT_FIELD_MAP = {
  id: "id",
  title: "title",
  text: "content",
  lang: "lang",
  priority: "priority",
  updatedAt: "updated_at",
  url: "url",
  voiceId: "voice_id",
} as const;

type FieldMap = Record<keyof typeof DEFAULT_FIELD_MAP, string>;

function fieldMap(): FieldMap {
  const raw = process.env.SEEDLINGS_FIELD_MAP;
  if (!raw) return { ...DEFAULT_FIELD_MAP };
  try {
    return { ...DEFAULT_FIELD_MAP, ...(JSON.parse(raw) as Partial<FieldMap>) };
  } catch {
    return { ...DEFAULT_FIELD_MAP };
  }
}

function detectMode(): "http" | "supabase" | "local" | "none" {
  const forced = process.env.SEEDLINGS_MODE;
  if (forced === "http" || forced === "supabase" || forced === "local") return forced;
  if (process.env.SEEDLINGS_API_URL) return "http";
  if (dbEnabled() && process.env.SEEDLINGS_TABLE) return "supabase";
  return "local"; // อ่านโฟลเดอร์ในโปรเจกต์ — ใช้ได้เสมอ (อาจว่างเปล่า)
}

// ── แปลง record ดิบ → ContentItem ──
function toItem(rec: Record<string, unknown>, fm: FieldMap, fallbackId: string): ContentItem | null {
  const text = str(rec[fm.text]);
  if (!text) return null;
  const id = str(rec[fm.id]) || fallbackId;
  const langRaw = str(rec[fm.lang]).toLowerCase();
  const lang: Lang = langRaw === "th" || langRaw === "en" ? langRaw : "auto";
  const priorityRaw = Number(rec[fm.priority]);

  return {
    id,
    source: "seedlings",
    title: str(rec[fm.title]) || id,
    text,
    lang,
    priority: Number.isFinite(priorityRaw) ? clamp(priorityRaw, 0, 100) : 50,
    updatedAt: str(rec[fm.updatedAt]) || undefined,
    url: str(rec[fm.url]) || undefined,
    voiceId: str(rec[fm.voiceId]) || undefined,
  };
}

function str(v: unknown): string {
  return typeof v === "string" ? v : v == null ? "" : String(v);
}
function clamp(n: number, lo: number, hi: number): number {
  return Math.min(Math.max(n, lo), hi);
}

// ── โหมด http ──
async function fetchHttp(limit: number, since?: string): Promise<ContentItem[]> {
  const base = process.env.SEEDLINGS_API_URL;
  if (!base) return [];
  const url = new URL(base);
  url.searchParams.set("limit", String(limit));
  if (since) url.searchParams.set("updated_since", since);

  const headers: Record<string, string> = { Accept: "application/json" };
  const token = process.env.SEEDLINGS_API_TOKEN;
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(url.toString(), { headers, cache: "no-store" });
  if (!res.ok) throw new Error(`Seedlings API HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);

  const data: unknown = await res.json();
  const rows = Array.isArray(data)
    ? data
    : Array.isArray((data as { items?: unknown[] })?.items)
      ? (data as { items: unknown[] }).items
      : Array.isArray((data as { data?: unknown[] })?.data)
        ? (data as { data: unknown[] }).data
        : [];

  const fm = fieldMap();
  return rows
    .map((r, i) => toItem(r as Record<string, unknown>, fm, `http-${i}`))
    .filter((x): x is ContentItem => x !== null)
    .slice(0, limit);
}

// ── โหมด supabase ──
async function fetchSupabase(limit: number, since?: string): Promise<ContentItem[]> {
  const table = process.env.SEEDLINGS_TABLE || "seedlings_lessons";
  const fm = fieldMap();
  const parts = [`select=*`, `order=${fm.updatedAt}.desc`, `limit=${limit}`];
  if (since) parts.push(`${fm.updatedAt}=gte.${encodeURIComponent(since)}`);
  const rows = await selectRows(table, parts.join("&"));
  return rows
    .map((r, i) => toItem(r, fm, `${table}-${i}`))
    .filter((x): x is ContentItem => x !== null);
}

// ── โหมด local ──
const LOCAL_EXT = new Set([".md", ".mdx", ".txt", ".json"]);

async function walk(dir: string, root: string, out: string[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return; // ไม่มีโฟลเดอร์ = ยังไม่ได้วางเนื้อหา ไม่ใช่ error
  }
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) await walk(full, root, out);
    else if (LOCAL_EXT.has(extname(e.name).toLowerCase())) out.push(full);
  }
}

async function fetchLocal(limit: number): Promise<ContentItem[]> {
  const root = join(process.cwd(), process.env.SEEDLINGS_DIR || "content/seedlings");
  const files: string[] = [];
  await walk(root, root, files);

  const fm = fieldMap();
  const items: ContentItem[] = [];

  for (const f of files.sort().slice(0, limit)) {
    const rel = relative(root, f);
    const raw = await readFile(f, "utf8");
    const mtime = (await stat(f)).mtime.toISOString();

    if (extname(f).toLowerCase() === ".json") {
      try {
        const parsed: unknown = JSON.parse(raw);
        const rows = Array.isArray(parsed) ? parsed : [parsed];
        for (const [i, r] of rows.entries()) {
          const item = toItem(r as Record<string, unknown>, fm, `${rel}#${i}`);
          if (item) items.push({ ...item, updatedAt: item.updatedAt ?? mtime });
        }
      } catch {
        /* ไฟล์ JSON พัง → ข้าม */
      }
      continue;
    }

    const { front, body } = parseFrontMatter(raw);
    if (!body.trim()) continue;
    const langRaw = (front.lang ?? "").toLowerCase();
    items.push({
      id: rel,
      source: "seedlings",
      title: front.title || rel.replace(/\.[^.]+$/, ""),
      text: body,
      lang: langRaw === "th" || langRaw === "en" ? (langRaw as Lang) : "auto",
      priority: Number.isFinite(Number(front.priority)) ? clamp(Number(front.priority), 0, 100) : 50,
      updatedAt: front.updated_at || mtime,
      url: front.url || undefined,
      voiceId: front.voice_id || undefined,
    });
  }

  return items;
}

// front matter แบบง่าย (key: value) — ไม่ดึง yaml lib เข้ามาเพิ่ม
function parseFrontMatter(raw: string): { front: Record<string, string>; body: string } {
  const m = raw.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) return { front: {}, body: raw };
  const front: Record<string, string> = {};
  for (const line of m[1].split("\n")) {
    const idx = line.indexOf(":");
    if (idx < 1) continue;
    front[line.slice(0, idx).trim()] = line
      .slice(idx + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
  }
  return { front, body: raw.slice(m[0].length) };
}

// ── source object ──
export const seedlingsSource: ContentSource = {
  name: "seedlings",
  mode: detectMode(),

  enabled(): boolean {
    const mode = detectMode();
    if (mode === "http") return Boolean(process.env.SEEDLINGS_API_URL);
    if (mode === "supabase") return dbEnabled();
    return true; // local อ่านโฟลเดอร์ได้เสมอ
  },

  describe(): string {
    const mode = detectMode();
    if (mode === "http") return `Seedlings LMS ผ่าน HTTP API (${process.env.SEEDLINGS_API_URL})`;
    if (mode === "supabase")
      return `Seedlings LMS ผ่านตาราง Supabase (${process.env.SEEDLINGS_TABLE || "seedlings_lessons"})`;
    return `Seedlings LMS จากไฟล์ในโปรเจกต์ (${process.env.SEEDLINGS_DIR || "content/seedlings"})`;
  },

  async fetchItems({ limit, since }): Promise<ContentItem[]> {
    switch (detectMode()) {
      case "http":
        return fetchHttp(limit, since);
      case "supabase":
        return fetchSupabase(limit, since);
      default:
        return fetchLocal(limit);
    }
  },
};
