// ─────────────────────────────────────────────────────────────────────────────
// Registry ของแหล่งเนื้อหา — เพิ่มระบบอื่นทีหลังได้โดยไม่แตะ pipeline
// ─────────────────────────────────────────────────────────────────────────────

import type { ContentSource } from "../types";
import { seedlingsSource } from "./seedlings";

export const SOURCES: Record<string, ContentSource> = {
  seedlings: seedlingsSource,
};

export function getSource(name?: string): ContentSource {
  const key = name || process.env.TTS_SOURCE || "seedlings";
  return SOURCES[key] ?? seedlingsSource;
}

export { seedlingsSource };
