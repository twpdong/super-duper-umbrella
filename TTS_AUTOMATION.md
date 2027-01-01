# 🔊 TTS Automation (ElevenLabs) — ลูปตั้งเวลา check → revise → execute

ระบบอัตโนมัติที่ **วนทำงานเดิมซ้ำตามตารางเวลา**: ตรวจว่ามีเนื้อหาใหม่/เปลี่ยน →
แปลงเป็นข้อความมาตรฐานสำหรับอ่านออกเสียง → สังเคราะห์เสียงด้วย ElevenLabs →
บันทึกผล — โดยมี **ตัวคุมค่าใช้จ่าย** อยู่ทุกชั้น

แหล่งเนื้อหาตั้งต้นคือ **Seedlings LMS** (เปลี่ยน/เพิ่มแหล่งอื่นได้โดยไม่แตะ pipeline)

---

## 1. ปัญหาที่ระบบนี้แก้

> "ใช้ Token ไม่เต็มประสิทธิภาพ กับบิลที่จ่าย"

ปัญหานี้มีสองด้าน และระบบจัดการทั้งสองด้าน:

| ด้าน | อาการ | กลไกที่ใช้แก้ |
|---|---|---|
| **จ่ายทิ้ง** | เรนเดอร์ของเดิมซ้ำ, อ่าน markdown/โค้ด/URL ออกเสียง, เรนเดอร์เนื้อหาขยะ | dedupe ด้วย `render_key` · normalize ตัดสัญลักษณ์ทิ้ง · ประตูคุณภาพ |
| **ใช้ไม่คุ้ม** | โควตารายเดือนเหลือค้างตอนรีเซ็ต ทั้งที่จ่ายเต็ม | **quota pacing** — คำนวณจังหวะที่ควรใช้ต่อวัน แล้วเร่ง/ผ่อนอัตโนมัติ |

### quota pacing ทำงานยังไง

ทุกรอบระบบอ่านโควตาจริงจาก ElevenLabs (`/v1/user/subscription`) แล้วเทียบว่า
"ณ วันนี้ของรอบบิล ควรใช้ไปแล้วเท่าไร" กับ "ใช้จริงเท่าไร":

- **ใช้ช้ากว่าที่จ่าย** → เปิดโหมด **full scan** เพื่อไล่ backlog ที่ยังไม่เคยทำเสียง,
  เพิ่มเพดานรอบเป็น 2 เท่า, และยกระดับ tier โมเดล
- **ตามจังหวะ** → tier กลาง
- **ใช้เร็วเกิน** → tier ประหยัด + เข้มเรื่องลำดับความสำคัญ

> **tier แปลเป็นโมเดลอะไร ขึ้นกับภาษาของเนื้อหาด้วย** — ภาษาอังกฤษไล่
> `multilingual_v2` → `turbo_v2_5` → `flash_v2_5` ตาม tier ส่วน**ภาษาไทยชี้
> `eleven_v4` ทุก tier** เพราะสามตัวนั้นพูดไทยไม่ได้ (ดูข้อ 7)
> เนื้อหาไทยจึงคุมค่าใช้จ่ายผ่าน "ปริมาณงานต่อรอบ" แทนการลดเกรดโมเดล

เมื่อเหลือ ≤ 7 วันก่อนรีเซ็ตแต่โควตายังค้างเยอะ → ส่งแจ้งเตือน LINE พร้อมจำนวนงานที่ยังรออยู่

---

## 2. ลูป 1 รอบทำอะไรบ้าง

```
CHECK    ดึงเนื้อหาจาก source (ใช้ watermark จากรอบก่อน)
         เทียบ "ลายเซ็นชุดคำสั่ง" (profileHash) → รู้ว่ากติกาการอ่านเปลี่ยนไหม
   ↓
REVISE   ตัด front matter / markdown / html / โค้ด / URL / emoji
         ใส่คำอ่านจาก lexicon · ตัดท่อนที่ขอบประโยค
         ผ่านประตูคุณภาพ → บล็อกเนื้อหาที่ไม่คุ้มเรนเดอร์
   ↓
PLAN     เรียงตาม priority → ตัดตามงบเครดิตของรอบ (pacing)
   ↓
EXECUTE  ยิง ElevenLabs ทีละท่อนแบบ request stitching → ต่อ mp3 → อัปโหลด Storage
   ↓
RECORD   บันทึก tts_renders + tts_runs + audit → แจ้งเตือนเมื่อมีเรื่องต้องลงมือ
```

### "ตรวจว่ามี code-base อัปเดตใหม่" ทำงานยังไง

กติกาการอ่านทั้งหมดอยู่ใน `lib/tts/profile.ts` เป็น object เดียวที่ถูก hash:

```
renderKey = hash(ข้อความหลัง normalize + profileHash + voiceId + modelId)
```

- แก้ lexicon / กติกาการตัดท่อน / ค่าเสียง → `profileHash` เปลี่ยน →
  **ทุกชิ้นถูกเรนเดอร์ใหม่อัตโนมัติ** ไม่ต้องไล่ล้าง cache เอง
- deploy ที่ไม่ได้แตะกติกาการอ่าน → hash เท่าเดิม → **ไม่เผาเครดิตซ้ำ**
- แก้ typo ในส่วนที่ถูก strip ทิ้งอยู่แล้ว (เช่น markdown) → ข้อความหลัง normalize เท่าเดิม → ไม่เรนเดอร์ใหม่

`GET /api/tts/status` บอกได้ว่า hash ปัจจุบันต่างจากรอบก่อนหรือไม่ (`changedSinceLastRun`)

---

## 3. เชื่อมต่อ Seedlings LMS

เลือกโหมดด้วย `SEEDLINGS_MODE` (ไม่ตั้ง = เดาจาก env ที่มี)

### โหมด `http` — LMS มี API อยู่แล้ว

```bash
SEEDLINGS_MODE=http
SEEDLINGS_API_URL=https://lms.example.com/api/lessons
SEEDLINGS_API_TOKEN=...        # ถ้าต้องใช้
```

ระบบยิง `GET {URL}?limit=50&updated_since=<ISO>` และรับได้ทั้ง
`[...]`, `{"items":[...]}` หรือ `{"data":[...]}`

### โหมด `supabase` — เนื้อหาอยู่ในตาราง

```bash
SEEDLINGS_MODE=supabase
SEEDLINGS_TABLE=seedlings_lessons     # schema อยู่ใน supabase/schema.sql
```

### โหมด `local` — ไฟล์ในโปรเจกต์ (ค่าเริ่มต้น)

วาง `.md` / `.mdx` / `.txt` / `.json` ไว้ใน `content/seedlings/` รองรับ front matter:

```markdown
---
title: บทที่ 1 — เริ่มต้น
lang: th
priority: 80
---

เนื้อหาบทเรียน...
```

### ถ้าชื่อฟิลด์ไม่ตรง

```bash
SEEDLINGS_FIELD_MAP={"id":"lesson_id","title":"name","text":"body_md","updatedAt":"modified_at"}
```

ฟิลด์ที่ระบบใช้: `id`, `title`, `text`, `lang`, `priority` (0–100), `updatedAt`, `url`, `voiceId`

---

## 4. เริ่มใช้งาน

```bash
npm install
npm run dev            # อีกหน้าต่างหนึ่ง

npm run tts -- status              # ดูโควตา + ชุดคำสั่ง + การเชื่อมต่อ
npm run tts -- voices              # หา voice_id
npm run tts -- preview <ไฟล์>      # ดูว่าจะถูกอ่านยังไง + ราคา (ไม่เสียเครดิต)
npm run tts -- run                 # ลูปแบบ dry-run
npm run tts -- run --live          # รันจริง
npm run tts -- run --live --full   # รันจริง + ไล่ backlog ทั้งชุด
```

> `run` **ตั้งต้นเป็น dry-run เสมอ** — การเสียเครดิตต้องสั่งชัดด้วย `--live`

ตั้งค่าอย่างน้อย 2 ตัวก่อนรันจริง: `ELEVENLABS_API_KEY` และ `ELEVENLABS_VOICE_ID`
(ดู `.env.example` สำหรับตัวแปรทั้งหมด)

### แนะนำให้ตั้ง Supabase ด้วย

ถ้าไม่มี DB ระบบ **ตรวจงานซ้ำไม่ได้** จึงจำกัดตัวเองไว้ที่ `TTS_NO_DB_CAP` (5,000 เครดิต/รอบ)
และจะเรนเดอร์ของเดิมซ้ำทุกรอบ รัน `supabase/schema.sql` แล้วสร้าง bucket ชื่อ `tts-audio`

---

## 5. API

| Endpoint | ใช้ทำอะไร | เสียเครดิตไหม |
|---|---|---|
| `GET /api/tts/status` | โควตา + ชุดคำสั่ง + การเชื่อมต่อ + รายชื่อเสียง | ไม่ |
| `POST /api/tts/preview` | `{text, lang?}` → ท่อนที่จะอ่าน + ประเมินราคา | ไม่ |
| `POST /api/tts/run` | สั่งรันด้วยมือ (`dryRun` ตั้งต้น `true`) | เมื่อ `dryRun:false` |
| `GET /api/cron/tts` | ลูปตั้งเวลา — `?dry=1` `?full=1` `?limit=N` | เมื่อไม่ใส่ `dry=1` |

`/api/cron/tts` และ `/api/tts/run` ต้องมี `Authorization: Bearer $CRON_SECRET` เมื่อตั้ง `CRON_SECRET`
(Vercel Cron แนบให้เอง)

---

## 6. ตารางเวลา

`vercel.json` — รันทุกวัน 09:30 ICT (`30 2 * * *` UTC)

```json
{ "path": "/api/cron/tts", "schedule": "30 2 * * *" }
```

Vercel แผน Hobby จำกัด cron ไว้วันละครั้ง แผน Pro ขึ้นไปเปลี่ยนเป็นถี่กว่าได้
เช่น `0 */6 * * *` (ทุก 6 ชั่วโมง) ซึ่งช่วยให้ quota pacing เกลี่ยงานได้ละเอียดขึ้น

---

## 7. ปุ่มปรับค่าใช้จ่าย

| ตัวแปร | ค่าเริ่มต้น | ผล |
|---|---|---|
| `TTS_MAX_CREDITS_PER_RUN` | 20000 | เพดานแข็งต่อรอบ |
| `TTS_RUN_SHARE` | 0.25 | ใช้ได้ไม่เกิน 25% ของโควตาคงเหลือในรอบเดียว |
| `TTS_RESERVE_CREDITS` | 2000 | กันสำรองไว้ ไม่แตะ |
| `TTS_ITEMS_PER_RUN` | 50 | จำนวนชิ้นที่พิจารณาต่อรอบ |
| `TTS_FORCE_MODEL` | — | ล็อกโมเดลเดียว (ปิด auto-tiering) |
| `TTS_PERIOD_DAYS` | 30 | ความยาวรอบบิล ใช้คำนวณ pace |
| `TTS_ALLOW_NO_STORAGE` | — | `1` = ยอมจ่ายเครดิตทั้งที่ไม่มีที่เก็บเสียง |

**อยากใช้โควตาให้หมดเร็วขึ้น:** เพิ่ม `TTS_RUN_SHARE` เป็น 0.5 และ `TTS_ITEMS_PER_RUN` เป็น 200
**อยากประหยัดสุด:** ลด `TTS_RUN_SHARE` — อย่าล็อกโมเดลเป็น flash/turbo ถ้ามีเนื้อหาไทย (ดูข้อถัดไป)

### โมเดลกับภาษา — ข้อจำกัดที่ต้องรู้

ยิง API จริงแล้วพบว่า **โมเดลตระกูล v2/v2.5 พูดไทยไม่ได้**:

| โมเดล | ไทย | อังกฤษ | เครดิต/อักขระ |
|---|:--:|:--:|---|
| `eleven_v4` | ✅ | ✅ | ~0.5 (วัดได้ 0.44) |
| `eleven_v3` | ✅ | ✅ | 1.0 |
| `eleven_multilingual_v2` | ❌ | ✅ | 1.0 |
| `eleven_turbo_v2_5` | ❌ | ✅ | 0.5 |
| `eleven_flash_v2_5` | ❌ | ✅ | 0.5 |

ส่ง `language_code: "th"` ไปที่สามตัวล่างได้ `HTTP 400 unsupported_language`
ถ้าไม่ส่ง `language_code` มันจะ**ตอบ 200 แล้วให้เสียงที่ฟังไม่ออกทั้งไทยทั้งอังกฤษ** —
อันตรายกว่า error เพราะระบบคิดว่าสำเร็จ

ผลต่อการคุมงบ: เนื้อหาไทยไม่มี tier "ประหยัด" ให้เลือก ทุก tier ชี้ `eleven_v4`
การคุมค่าใช้จ่ายของเนื้อหาไทยจึงทำผ่าน **ปริมาณงาน** (`runCap`) ไม่ใช่ผ่านโมเดล

---

## 8. ปรับกติกาการอ่าน

แก้ `lib/tts/profile.ts` แล้วเพิ่ม `PROFILE_VERSION` — หรือปรับผ่าน env โดยไม่ต้อง deploy:

```bash
# เพิ่มคำอ่านเฉพาะทาง
TTS_LEXICON_EXTRA=[{"pattern":"\\bSeedlings\\b","read":"ซีดลิงส์","lang":"th"}]

# ปรับความยาวท่อน
TTS_PROFILE_OVERRIDE={"chunk":{"targetChars":600}}
```

ทั้งสองตัวเข้าไปอยู่ใน `profileHash` → เปลี่ยนแล้วระบบเรนเดอร์ใหม่ให้เอง

### ประตูคุณภาพ (บล็อกก่อนจ่ายเงิน)

| เงื่อนไข | เหตุผล |
|---|---|
| สั้นกว่า 60 อักขระ | ไม่คุ้มค่า overhead |
| โค้ดเกิน 45% | อ่านโค้ดออกเสียงไม่มีประโยชน์ |
| ลิงก์เกิน 30% | น่าจะเป็นหน้ารวมลิงก์ |
| อักขระอ่านออก < 75% | น่าจะเป็นตาราง/ข้อมูลดิบ |

---

## 9. โครงสร้างไฟล์

| ไฟล์ | หน้าที่ |
|---|---|
| `lib/tts/pipeline.ts` | ลูปหลัก check → revise → plan → execute → record |
| `lib/tts/profile.ts` | **ชุดคำสั่งการอ่าน** (versioned + hashed) |
| `lib/tts/normalize.ts` | ทำความสะอาด + lexicon + ตัดท่อน + ประตูคุณภาพ |
| `lib/tts/budget.ts` | quota pacing + เลือกโมเดลตามงบ |
| `lib/tts/elevenlabs.ts` | client (TTS, subscription, voices) + retry |
| `lib/tts/revision.ts` | ตรวจ code/profile revision |
| `lib/tts/store.ts` | อัปโหลด + ต่อไฟล์ mp3 |
| `lib/tts/sources/seedlings.ts` | adapter Seedlings LMS (http/supabase/local) |
| `app/api/cron/tts/route.ts` | ลูปตั้งเวลา |
| `app/api/tts/{status,preview,run}` | ตรวจสภาพ · พรีวิว · สั่งรันมือ |
| `scripts/tts.mjs` | CLI |

---

## 10. ข้อจำกัดที่รู้อยู่

- **ต่อไฟล์เสียงแบบ mp3 concat** — ใช้ได้เพราะ mp3 เป็น frame ต่อกันตรง ๆ
  ถ้าเปลี่ยน `outputFormat` เป็น wav/pcm ต้องเปลี่ยนวิธีต่อไฟล์ด้วย
- **ตัดคำภาษาไทย** — ตัดท่อนที่ขอบประโยค/วรรค ไม่ใช่ตัดคำจริง (ไม่ได้ใช้ dictionary)
  จุดตัดถูกเลื่อนเพื่อไม่ให้ลงกลางสระ/วรรณยุกต์ แต่ประโยคไทยยาวไม่มีวรรคอาจถูกหั่นที่ `maxChars`
- **ตัวเลข** ค่าเริ่มต้นคงรูปเลขอารบิกไว้ (`clean.expandThaiNumbers: false`) เพราะ
  `eleven_v4` อ่าน `8,500` / `87%` / `16:30` ได้ถูกต้องและกินอักขระน้อยกว่าการสะกดเป็นคำ
  เปิดเป็น `true` ได้ถ้าต้องใช้โมเดลรุ่นเก่า — ตัวแปลงจะข้ามรูปแบบเวอร์ชัน/เวลา (`1.2.3`, `09:30`) อยู่แล้ว
- **เครดิตที่รายงานเป็นค่าประเมิน** จากจำนวนอักขระ × ตัวคูณของโมเดล
  ยอดจริงบนบิลอ้างอิงจาก ElevenLabs เสมอ
- **maxDuration 300 วินาที** — เนื้อหาชุดใหญ่มากอาจต้องลด `TTS_ITEMS_PER_RUN` หรือรันถี่ขึ้น
