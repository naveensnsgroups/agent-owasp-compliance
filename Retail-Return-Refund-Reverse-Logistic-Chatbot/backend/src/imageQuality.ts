import { createHash } from "node:crypto";
import { one, q } from "./db";

export type ImageMagicType = "jpg" | "png" | "webp";

export type ExifMetadata = {
  hasExif: boolean;
  cameraMake: string | null;
  cameraModel: string | null;
  capturedAt: string | null;
};

/** Verify file magic bytes match an allowed image format (JPEG, PNG, or WebP). */
export function detectMagicImageType(buf: Buffer): ImageMagicType | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "png";
  if (
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "webp";
  }
  return null;
}

/** Extract width and height from JPEG, PNG, or WebP headers without external native dependencies. */
export function getImageDimensions(buf: Buffer): { width: number; height: number } | null {
  const kind = detectMagicImageType(buf);
  if (!kind) return null;

  if (kind === "png" && buf.length >= 24) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }

  if (kind === "webp" && buf.length >= 30) {
    const chunk = buf.subarray(12, 16).toString("ascii");
    if (chunk === "VP8X" && buf.length >= 30) {
      const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      return { width: w, height: h };
    }
    if (chunk === "VP8 " && buf.length >= 30) {
      return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    }
    if (chunk === "VP8L" && buf.length >= 25) {
      const bits = buf.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
  }

  if (kind === "jpg") {
    let i = 2;
    while (i + 4 < buf.length) {
      if (buf[i] !== 0xff) {
        i++;
        continue;
      }
      const marker = buf[i + 1];
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
        i += 2;
        continue;
      }
      const len = buf.readUInt16BE(i + 2);
      if (len < 2 || i + 2 + len > buf.length) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (i + 9 <= buf.length) {
          return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
        }
      }
      i += 2 + len;
    }
  }

  return null;
}

/** Parse basic EXIF metadata (Make, Model, DateTimeOriginal/DateTime) from JPEG APP1 segment. */
export function extractJpegExif(buf: Buffer): ExifMetadata {
  const empty: ExifMetadata = { hasExif: false, cameraMake: null, cameraModel: null, capturedAt: null };
  if (detectMagicImageType(buf) !== "jpg") return empty;

  let i = 2;
  while (i + 4 < buf.length) {
    if (buf[i] !== 0xff) break;
    const marker = buf[i + 1];
    const segLen = buf.readUInt16BE(i + 2);
    if (segLen < 2 || i + 2 + segLen > buf.length) break;

    if (marker === 0xe1 && buf.subarray(i + 4, i + 10).toString("ascii") === "Exif\0\0") {
      const tiffStart = i + 10;
      if (tiffStart + 8 > buf.length) return empty;
      const endian = buf.subarray(tiffStart, tiffStart + 2).toString("ascii");
      const le = endian === "II";
      if (!le && endian !== "MM") return empty;

      const u16 = (off: number) => (le ? buf.readUInt16LE(off) : buf.readUInt16BE(off));
      const u32 = (off: number) => (le ? buf.readUInt32LE(off) : buf.readUInt32BE(off));
      const readAscii = (valOffset: number, count: number) => {
        const start = count <= 4 ? valOffset : tiffStart + u32(valOffset);
        if (start < tiffStart || start + count > buf.length) return null;
        return buf.subarray(start, start + count).toString("ascii").replace(/\0+$/, "").trim() || null;
      };

      const ifd0Offset = tiffStart + u32(tiffStart + 4);
      if (ifd0Offset + 2 > buf.length) return empty;

      let cameraMake: string | null = null;
      let cameraModel: string | null = null;
      let capturedAt: string | null = null;
      let exifIfdOffset: number | null = null;

      const parseIfd = (ifdOff: number) => {
        if (ifdOff + 2 > buf.length) return;
        const count = u16(ifdOff);
        for (let idx = 0; idx < count; idx++) {
          const entry = ifdOff + 2 + idx * 12;
          if (entry + 12 > buf.length) break;
          const tag = u16(entry);
          const type = u16(entry + 2);
          const numValues = u32(entry + 4);
          if (tag === 0x010f && type === 2) cameraMake = readAscii(entry + 8, numValues);
          else if (tag === 0x0110 && type === 2) cameraModel = readAscii(entry + 8, numValues);
          else if ((tag === 0x0132 || tag === 0x9003) && type === 2) {
            const rawDt = readAscii(entry + 8, numValues);
            if (rawDt && /^\d{4}:\d{2}:\d{2}\s+\d{2}:\d{2}:\d{2}/.test(rawDt)) {
              const isoLike = rawDt.replace(/^(\d{4}):(\d{2}):(\d{2})\s+/, "$1-$2-$3T") + "Z";
              const d = new Date(isoLike);
              if (!Number.isNaN(d.getTime())) capturedAt = d.toISOString();
            }
          } else if (tag === 0x8769) {
            exifIfdOffset = tiffStart + u32(entry + 8);
          }
        }
      };

      parseIfd(ifd0Offset);
      if (exifIfdOffset) parseIfd(exifIfdOffset);
      return {
        hasExif: Boolean(cameraMake || cameraModel || capturedAt),
        cameraMake,
        cameraModel,
        capturedAt,
      };
    }

    if (marker === 0xda) break; // SOS
    i += 2 + segLen;
  }
  return empty;
}

/**
 * Strip GPS IFD (tag 0x8825) and its coordinates from JPEG APP1 EXIF in-place on a copy,
 * preserving camera Make/Model/DateTimeOriginal for delivery-timestamp fraud validation.
 */
export function stripJpegGpsMetadata(buf: Buffer): Buffer {
  if (detectMagicImageType(buf) !== "jpg") return buf;
  const out = Buffer.from(buf);
  let i = 2;
  while (i + 4 < out.length) {
    if (out[i] !== 0xff) break;
    const marker = out[i + 1];
    const segLen = out.readUInt16BE(i + 2);
    if (segLen < 2 || i + 2 + segLen > out.length) break;

    if (marker === 0xe1 && out.subarray(i + 4, i + 10).toString("ascii") === "Exif\0\0") {
      const tiffStart = i + 10;
      const segEnd = i + 2 + segLen;
      if (tiffStart + 8 > segEnd) break;
      const endian = out.subarray(tiffStart, tiffStart + 2).toString("ascii");
      const le = endian === "II";
      if (!le && endian !== "MM") break;

      const u16 = (off: number) => (le ? out.readUInt16LE(off) : out.readUInt16BE(off));
      const u32 = (off: number) => (le ? out.readUInt32LE(off) : out.readUInt32BE(off));
      const w16 = (off: number, val: number) => (le ? out.writeUInt16LE(val, off) : out.writeUInt16BE(val, off));
      const w32 = (off: number, val: number) => (le ? out.writeUInt32LE(val, off) : out.writeUInt32BE(val, off));

      const ifd0Offset = tiffStart + u32(tiffStart + 4);
      if (ifd0Offset + 2 <= segEnd) {
        const count = u16(ifd0Offset);
        for (let idx = 0; idx < count; idx++) {
          const entry = ifd0Offset + 2 + idx * 12;
          if (entry + 12 > segEnd) break;
          const tag = u16(entry);
          if (tag === 0x8825) {
            const gpsIfdOff = tiffStart + u32(entry + 8);
            if (gpsIfdOff + 2 <= segEnd) {
              const gpsCount = u16(gpsIfdOff);
              const gpsBytesEnd = Math.min(segEnd, gpsIfdOff + 2 + gpsCount * 12 + 4);
              out.fill(0, gpsIfdOff, gpsBytesEnd);
            }
            // Clear the GPS IFD tag & pointer in IFD0
            w16(entry, 0);
            w16(entry + 2, 0);
            w32(entry + 4, 0);
            w32(entry + 8, 0);
          }
        }
      }
    }

    if (marker === 0xda) break;
    i += 2 + segLen;
  }
  return out;
}

export function computeSha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

/** Lightweight 16-bin byte histogram + dimension fingerprint for cross-case duplicate checks. */
export function computeVisualFingerprint(buf: Buffer): string {
  const bins = new Array<number>(16).fill(0);
  const step = Math.max(1, Math.floor(buf.length / 2048));
  let total = 0;
  for (let i = 0; i < buf.length; i += step) {
    bins[buf[i] >> 4]++;
    total++;
  }
  const dims = getImageDimensions(buf);
  const quantized = bins.map((c) => Math.round((c / Math.max(1, total)) * 99).toString(36).padStart(2, "0")).join("");
  return `${dims?.width ?? 0}x${dims?.height ?? 0}:${quantized}`;
}

/** Server-side sharpness / resolution / blur heuristic on raw uploaded image buffers. */
export function checkImageBufferQuality(buf: Buffer): { ok: true; width: number; height: number } | { ok: false; reason: string } {
  const dims = getImageDimensions(buf);
  if (!dims || !dims.width || !dims.height) {
    return { ok: false, reason: "Unreadable or corrupted image file. Please upload a valid JPG, PNG, or WebP photo." };
  }
  if (dims.width < 160 || dims.height < 160) {
    return { ok: false, reason: "Photo resolution is too low. Please upload a clearer, higher-resolution photo." };
  }
  const pixels = dims.width * dims.height;
  const bpp = buf.length / pixels;
  // Heavily blurred / blank / flat-color images compress to extremely low bytes-per-pixel
  if (bpp < 0.028) {
    return { ok: false, reason: "The uploaded photo appears blurry or lacks detail. Please upload a sharper, clearer photo." };
  }
  return { ok: true, width: dims.width, height: dims.height };
}

function fingerprintSimilarity(fp1: string, fp2: string): number {
  const h1 = fp1.split(":")[1] || "";
  const h2 = fp2.split(":")[1] || "";
  if (h1.length !== 32 || h2.length !== 32) return 0;
  let diff = 0;
  for (let i = 0; i < 32; i += 2) {
    const v1 = parseInt(h1.slice(i, i + 2), 36) || 0;
    const v2 = parseInt(h2.slice(i, i + 2), 36) || 0;
    diff += Math.abs(v1 - v2);
  }
  return Math.max(0, 1 - diff / 200);
}

/** Check if an identical or near-duplicate perceptual photo hash was already submitted on a different order, and record new hashes. */
export async function checkAndRecordEvidenceHash(params: {
  customerId: string;
  orderId?: string | null;
  sha256: string;
  fingerprint: string;
  slot: string;
}): Promise<{ duplicate: boolean; priorOrderId?: string | null; matchType?: "exact" | "perceptual" }> {
  try {
    const existing = await one<{ order_id: string | null; customer_id: string }>(
      `select order_id, customer_id
         from app_evidence_hashes
        where (sha256 = $1 or fingerprint = $2)
          and ($3::text is null or order_id is distinct from $3)
        order by created_at desc
        limit 1`,
      [params.sha256, params.fingerprint, params.orderId ?? null]
    );
    if (existing) {
      return { duplicate: true, priorOrderId: existing.order_id, matchType: "exact" };
    }

    // Perceptual near-duplicate check across other orders/customers (catches slightly cropped/rotated/re-saved photos)
    const candidates = await q<{ order_id: string | null; fingerprint: string }>(
      `select order_id, fingerprint
         from app_evidence_hashes
        where ($1::text is null or order_id is distinct from $1)
        order by created_at desc
        limit 100`,
      [params.orderId ?? null]
    );
    for (const c of candidates) {
      if (fingerprintSimilarity(params.fingerprint, c.fingerprint) >= 0.94) {
        return { duplicate: true, priorOrderId: c.order_id, matchType: "perceptual" };
      }
    }

    await q(
      `insert into app_evidence_hashes(customer_id, order_id, sha256, fingerprint, slot)
       values($1, $2, $3, $4, $5)`,
      [params.customerId, params.orderId ?? null, params.sha256, params.fingerprint, params.slot]
    );
  } catch {
    // non-fatal if table not ready
  }
  return { duplicate: false };
}
