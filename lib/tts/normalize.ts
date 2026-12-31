// ─────────────────────────────────────────────────────────────────────────────
// Normalize ("Revise" ในลูป) — เนื้อหาดิบ → ท่อนข้อความมาตรฐานพร้อมเข้า TTS
//
// รับผิดชอบ 3 อย่าง:
//   1. ทำความสะอาด  — markdown/html/emoji/โค้ด/URL ออก (สิ่งพวกนี้กินเครดิตฟรี)
//   2. ทำให้อ่านถูก  — lexicon คำอ่าน + ขยายตัวเลขไทยเป็นคำ
//   3. ตัดท่อน       — ตัดที่ขอบประโยค ไม่ตัดกลางคำ/กลาง cluster ภาษาไทย
//
// พร้อม "ประตูคุณภาพ" ที่บล็อกเนื้อหาขยะก่อนจ่ายเครดิต
// ─────────────────────────────────────────────────────────────────────────────

import type { Lang, NormalizeIssue, NormalizeResult, Segment } from "./types";
import type { RenderProfile } from "./profile";

// ── เครื่องหมายภายในสำหรับ "ที่นี่เคยเป็นหัวข้อ" ──
// พอ clean() ตัด '#' ของ markdown ทิ้ง หัวข้อจะเหลือเป็นบรรทัดที่ไม่มีเครื่องหมาย
// จบประโยค ตัวตัดท่อนจึงมองเป็นข้อความไหลต่อเนื่อง แล้วเอาหัวข้อไปต่อ "ท้าย"
// ท่อนก่อนหน้า — หัวข้อจึงหลุดจากเนื้อหาที่มันเกริ่น
// เราจึงปักหมุดไว้ตอนทำความสะอาด แล้วให้ตัวตัดท่อนขึ้นท่อนใหม่ตรงนั้นเสมอ
// (อักขระนี้ถูกถอดออกก่อนเข้า TTS และก่อนนับอักขระ — ไม่มีทางหลุดไปเป็นเสียง)
const HEADING_MARK = "\u0001";
const HEADING_MARK_RE = /\u0001/g;

// ── ตรวจภาษา (คร่าว ๆ แต่พอสำหรับเลือกเสียง/คำอ่าน) ──
const THAI_RE = /[฀-๿]/g;
const LATIN_RE = /[A-Za-z]/g;

export function thaiRatio(text: string): number {
  const thai = (text.match(THAI_RE) ?? []).length;
  const latin = (text.match(LATIN_RE) ?? []).length;
  const total = thai + latin;
  return total === 0 ? 0 : thai / total;
}

export function detectLang(text: string): "th" | "en" | "mixed" {
  const thai = (text.match(THAI_RE) ?? []).length;
  const latin = (text.match(LATIN_RE) ?? []).length;
  if (thai + latin === 0) return "en";
  const r = thai / (thai + latin);
  if (r > 0.8) return "th";
  if (r < 0.2) return "en";
  return "mixed";
}

// ── ภาษาที่จะ "บอก" ElevenLabs ──
// ต้องได้ค่าเสมอ ห้ามคืน undefined: การไม่บอกภาษาแปลว่าปล่อยให้โมเดลเดาเอง
// จากข้อความ และบทเรียนสอนภาษาจะมีศัพท์อังกฤษปนเยอะจนเดาพลาดเป็นอังกฤษ
// แล้วอ่านอักษรไทยด้วยหน่วยเสียงอังกฤษ ผลคือเสียงที่ฟังไม่ออกทั้งสองภาษา
// เนื้อหาปน ให้ยึด "สคริปต์ที่เป็นเนื้อหลัก" เป็นภาษาของเสียง
export function resolveLanguageCode(detected: "th" | "en" | "mixed", ratio: number): "th" | "en" {
  if (detected === "th") return "th";
  if (detected === "en") return "en";
  return ratio >= 0.5 ? "th" : "en";
}

// ── ตัวเลขไทย: 1,250 → หนึ่งพันสองร้อยห้าสิบ ──
const TH_DIGITS = ["ศูนย์", "หนึ่ง", "สอง", "สาม", "สี่", "ห้า", "หก", "เจ็ด", "แปด", "เก้า"];
const TH_UNITS = ["", "สิบ", "ร้อย", "พัน", "หมื่น", "แสน"];

function readBelowMillion(n: number): string {
  if (n === 0) return "";
  const s = String(n);
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const d = Number(s[i]);
    const pos = s.length - i - 1;
    if (d === 0) continue;
    if (pos === 1 && d === 1) out += "สิบ";
    else if (pos === 1 && d === 2) out += "ยี่สิบ";
    else if (pos === 0 && d === 1 && s.length > 1) out += "เอ็ด";
    else out += TH_DIGITS[d] + TH_UNITS[pos];
  }
  return out;
}

export function thaiNumber(n: number): string {
  if (!Number.isFinite(n)) return String(n);
  if (n < 0) return "ลบ" + thaiNumber(-n);
  if (!Number.isInteger(n)) {
    const [i, f = ""] = String(n).split(".");
    const frac = f
      .split("")
      .map((d) => TH_DIGITS[Number(d)] ?? d)
      .join("");
    return `${thaiNumber(Number(i))}จุด${frac}`;
  }
  if (n === 0) return "ศูนย์";
  const millions = Math.floor(n / 1_000_000);
  const rest = n % 1_000_000;
  return (millions > 0 ? thaiNumber(millions) + "ล้าน" : "") + readBelowMillion(rest);
}

// แปลงเฉพาะเลขที่ "อ่านเป็นจำนวน" — ข้ามเวอร์ชัน/วันที่/เวลา/รหัส (1.2.3, 12/05, 09:30)
function expandNumbers(text: string): string {
  return text.replace(/(?<![\d.:/\-\w])(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)(?![\d.:/\-]|\s*\d)/g, (m) => {
    const n = Number(m.replace(/,/g, ""));
    if (!Number.isFinite(n)) return m;
    if (n > 999_999_999) return m; // เลขยาวผิดปกติ = น่าจะเป็นรหัส ปล่อยไว้
    return thaiNumber(n);
  });
}

// ── ทำความสะอาด ──
function clean(raw: string, p: RenderProfile): { text: string; codeChars: number; linkChars: number } {
  let t = raw;
  let codeChars = 0;
  let linkChars = 0;

  // front matter (--- ... ---) เป็น metadata ไม่ใช่เนื้อหา — ห้ามอ่านออกเสียง
  t = t.replace(/^﻿?\s*---\r?\n[\s\S]*?\r?\n---[ \t]*\r?\n?/, "");

  // code fence
  t = t.replace(/```[\s\S]*?```/g, (m) => {
    codeChars += m.length;
    return p.clean.dropCodeBlocks ? ` ${p.clean.codeBlockPlaceholder} ` : m;
  });
  // inline code
  t = t.replace(/`([^`\n]+)`/g, (_m, inner: string) => {
    codeChars += inner.length;
    return p.clean.dropCodeBlocks ? " " : inner;
  });

  if (p.clean.stripHtml) {
    t = t.replace(/<script[\s\S]*?<\/script>/gi, " ");
    t = t.replace(/<style[\s\S]*?<\/style>/gi, " ");
    t = t.replace(/<br\s*\/?>/gi, "\n");
    t = t.replace(/<\/(p|div|li|h[1-6])>/gi, "\n");
    t = t.replace(/<[^>]+>/g, " ");
    t = decodeEntities(t);
  }

  if (p.clean.stripMarkdown) {
    t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, " "); // รูป
    t = t.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1"); // ลิงก์ → เก็บแต่ข้อความ
    // หัวข้อ: ตัด '#' ทิ้งแต่ปักหมุดไว้ ให้ตัวตัดท่อนรู้ว่าต้องขึ้นท่อนใหม่
    t = t.replace(/^\s{0,3}#{1,6}\s+(.*)$/gm, `${HEADING_MARK}$1`);
    t = t.replace(/^\s{0,3}>\s?/gm, ""); // blockquote
    t = t.replace(/^\s*[-*+]\s+/gm, ""); // bullet
    t = t.replace(/^\s*\d+[.)]\s+/gm, ""); // เลขข้อ
    t = t.replace(/^\s*[-*_]{3,}\s*$/gm, "\n"); // hr
    t = t.replace(/\|/g, " "); // ตาราง
    t = t.replace(/(\*\*|__|\*|_|~~)/g, ""); // เน้นข้อความ
  }

  // URL ที่เหลือ
  t = t.replace(/https?:\/\/\S+|www\.\S+/gi, (m) => {
    linkChars += m.length;
    return ` ${p.clean.urlPlaceholder} `;
  });

  if (p.clean.stripEmoji) {
    t = t.replace(
      /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{1F1E6}-\u{1F1FF}\u{2190}-\u{21FF}\u{2B00}-\u{2BFF}]/gu,
      " "
    );
  }

  if (p.clean.collapseWhitespace) {
    t = t.replace(/\r\n?/g, "\n");
    t = t.replace(/[ \t ]+/g, " ");
    t = t.replace(/\n{3,}/g, "\n\n");
    t = t.replace(/[ \t]*\n[ \t]*/g, "\n");
  }

  return { text: t.trim(), codeChars, linkChars };
}

function decodeEntities(s: string): string {
  const map: Record<string, string> = {
    "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&apos;": "'", "&nbsp;": " ",
  };
  return s
    .replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (m) => map[m] ?? m)
    .replace(/&#(\d+);/g, (_m, d: string) => String.fromCodePoint(Number(d)));
}

// ── lexicon ──
function applyLexicon(text: string, p: RenderProfile, lang: "th" | "en" | "mixed"): string {
  let t = text;
  for (const e of p.lexicon) {
    const scope = e.lang ?? "both";
    if (scope !== "both") {
      // 'mixed' ใช้ทั้งสองชุด ส่วนภาษาเดียวใช้เฉพาะชุดของตัวเอง
      if (lang !== "mixed" && lang !== scope) continue;
    }
    try {
      t = t.replace(new RegExp(e.pattern, "gi"), e.read);
    } catch {
      // pattern พัง (มาจาก env) → ข้ามไป ไม่ล้มทั้งรอบ
    }
  }
  return t.replace(/[ \t]{2,}/g, " ");
}

// ── ตัดท่อน ──
// ลำดับ: ย่อหน้า → ประโยค → วรรค (ภาษาไทยใช้เว้นวรรคแทนจุด) → หั่นแข็ง
interface Piece {
  text: string;
  breakBefore: boolean; // true = ต้องขึ้นท่อนใหม่ก่อนชิ้นนี้ (หัวข้อ)
}

function splitSentences(text: string): Piece[] {
  const paras = text.split(/\n{2,}/);
  const out: Piece[] = [];
  for (const para of paras) {
    const lines = para.split(/\n/);
    for (const line of lines) {
      const parts = line.split(/(?<=[.!?…。！？])\s+/);
      for (const s of parts) {
        const raw = s.trim();
        if (!raw) continue;
        const breakBefore = raw.startsWith(HEADING_MARK);
        // ถอดหมุดออกให้หมดก่อนส่งต่อ — ข้อความที่เข้า TTS ต้องสะอาดเสมอ
        const cleaned = raw.replace(HEADING_MARK_RE, "").trim();
        if (cleaned) out.push({ text: cleaned, breakBefore });
      }
    }
  }
  return out;
}

// หั่นข้อความยาวเกินเพดาน โดยพยายามตัดที่ช่องว่าง และไม่ตัดกลาง grapheme
function hardSplit(s: string, maxChars: number): string[] {
  const out: string[] = [];
  let rest = s;
  while (rest.length > maxChars) {
    let cut = rest.lastIndexOf(" ", maxChars);
    if (cut < maxChars * 0.5) cut = maxChars; // ไม่มีช่องว่างที่เหมาะ → ตัดแข็ง
    cut = safeBoundary(rest, cut);
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out.filter(Boolean);
}

// ขยับจุดตัดไม่ให้ไปลงกลางสระ/วรรณยุกต์ไทย หรือกลาง surrogate pair
const THAI_COMBINING = /[ัิ-ฺ็-๎]/;
function safeBoundary(s: string, idx: number): number {
  let i = Math.min(Math.max(idx, 1), s.length);
  let guard = 0;
  while (i > 1 && guard++ < 16) {
    const ch = s[i];
    const prev = s.charCodeAt(i - 1);
    const isLowSurrogate = s.charCodeAt(i) >= 0xdc00 && s.charCodeAt(i) <= 0xdfff;
    const prevIsHighSurrogate = prev >= 0xd800 && prev <= 0xdbff;
    if ((ch && THAI_COMBINING.test(ch)) || (isLowSurrogate && prevIsHighSurrogate)) i--;
    else break;
  }
  return i;
}

function chunk(pieces: Piece[], p: RenderProfile): string[] {
  const { targetChars, maxChars, minChars, joinShortTail } = p.chunk;
  const chunks: string[] = [];
  let cur = "";

  for (const s of pieces) {
    const parts = s.text.length > maxChars ? hardSplit(s.text, maxChars) : [s.text];
    for (let i = 0; i < parts.length; i++) {
      const piece = parts[i];
      // หัวข้อต้อง "นำ" ท่อนของตัวเอง ไม่ใช่ไปห้อยท้ายท่อนก่อนหน้า
      const forceBreak = s.breakBefore && i === 0;
      if (!cur) {
        cur = piece;
      } else if (!forceBreak && cur.length + 1 + piece.length <= targetChars) {
        cur += " " + piece;
      } else {
        chunks.push(cur);
        cur = piece;
      }
    }
  }
  if (cur) chunks.push(cur);

  // รวบท่อนท้ายที่สั้นเกินไปเข้ากับท่อนก่อนหน้า (ท่อนสั้นทำให้น้ำเสียงห้วน)
  if (joinShortTail && chunks.length > 1) {
    const last = chunks[chunks.length - 1];
    const prev = chunks[chunks.length - 2];
    if (last.length < minChars && prev.length + last.length + 1 <= maxChars) {
      chunks.splice(chunks.length - 2, 2, `${prev} ${last}`);
    }
  }

  return chunks;
}

// ── ประตูคุณภาพ ──
const READABLE_RE = /[฀-๿ A-Za-z0-9.,!?;:'"()\-–—\n]/g;

function gate(
  text: string,
  p: RenderProfile,
  stats: { codeChars: number; linkChars: number; rawLen: number }
): NormalizeIssue[] {
  const issues: NormalizeIssue[] = [];
  const len = text.length;

  if (len === 0) {
    issues.push({ code: "empty", detail: "ไม่มีข้อความหลังทำความสะอาด", severity: "block" });
    return issues;
  }
  if (len < p.gate.minChars) {
    issues.push({
      code: "too_short",
      detail: `${len} อักขระ (ขั้นต่ำ ${p.gate.minChars}) — สั้นเกินกว่าจะคุ้มค่าเรนเดอร์`,
      severity: "block",
    });
  }
  if (len > p.gate.maxCharsPerItem) {
    issues.push({
      code: "too_long",
      detail: `${len} อักขระ (เพดาน ${p.gate.maxCharsPerItem}) — ตัดท้ายทิ้งเพื่อคุมค่าใช้จ่าย`,
      severity: "warn",
    });
  }

  const base = Math.max(stats.rawLen, 1);
  const codeRatio = stats.codeChars / base;
  if (codeRatio > p.gate.maxCodeRatio) {
    issues.push({
      code: "code_heavy",
      detail: `สัดส่วนโค้ด ${(codeRatio * 100).toFixed(0)}% — เนื้อหาเป็นโค้ดเป็นหลัก ไม่เหมาะทำเสียง`,
      severity: "block",
    });
  }
  const linkRatio = stats.linkChars / base;
  if (linkRatio > p.gate.maxLinkRatio) {
    issues.push({
      code: "link_heavy",
      detail: `สัดส่วนลิงก์ ${(linkRatio * 100).toFixed(0)}% — น่าจะเป็นหน้ารวมลิงก์`,
      severity: "block",
    });
  }

  const readable = (text.match(READABLE_RE) ?? []).length / len;
  if (readable < p.gate.minReadableRatio) {
    issues.push({
      code: "unreadable_ratio",
      detail: `อักขระอ่านออกเพียง ${(readable * 100).toFixed(0)}% — น่าจะเป็นตาราง/ข้อมูลดิบ`,
      severity: "block",
    });
  }

  return issues;
}

// ── entry point ──
export function normalize(raw: string, lang: Lang, p: RenderProfile): NormalizeResult {
  const rawLen = raw.length;
  const cleaned = clean(raw, p);
  // หมุดหัวข้อเป็นเรื่องภายใน ห้ามนับเป็นอักขระและห้ามให้ประตูคุณภาพเห็น
  const cleanedLen = cleaned.text.replace(HEADING_MARK_RE, "").length;
  const detected = lang === "auto" ? detectLang(cleaned.text) : lang === "th" ? "th" : "en";

  let text = applyLexicon(cleaned.text, p, detected);
  if (p.clean.expandThaiNumbers && (detected === "th" || detected === "mixed")) {
    text = expandNumbers(text);
  }
  text = text.replace(/[ \t]{2,}/g, " ").trim();

  if (text.length > p.gate.maxCharsPerItem) {
    text = text.slice(0, safeBoundary(text, p.gate.maxCharsPerItem)).trim();
  }

  // วัดสัดส่วนจากข้อความสุดท้ายที่จะถูกพูดจริง ไม่ใช่ต้นฉบับดิบ
  const ratio = thaiRatio(text.replace(HEADING_MARK_RE, ""));

  const issues = gate(text.replace(HEADING_MARK_RE, ""), p, {
    codeChars: cleaned.codeChars,
    linkChars: cleaned.linkChars,
    rawLen,
  });
  const blocked = issues.some((i) => i.severity === "block");

  const segments: Segment[] = blocked
    ? []
    : chunk(splitSentences(text), p).map((t, i) => ({ index: i, text: t, chars: t.length }));

  return {
    segments,
    chars: segments.reduce((a, s) => a + s.chars, 0),
    rawChars: rawLen,
    cleanedChars: cleanedLen,
    strippedChars: Math.max(rawLen - cleanedLen, 0),
    issues,
    blocked,
    langDetected: detected,
    thaiRatio: ratio,
    languageCode: resolveLanguageCode(detected, ratio),
  };
}
