export type StrippedImage = {
  bytes: Uint8Array<ArrayBuffer>;
  transposed: boolean;
};

const viewOf = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

const ascii = (bytes: Uint8Array, start: number, length: number) =>
  String.fromCodePoint(...bytes.subarray(start, start + length));

const hasPrefix = (bytes: Uint8Array, start: number, end: number, prefix: string) =>
  end - start >= prefix.length && ascii(bytes, start, prefix.length) === prefix;

function joined(pieces: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const whole = new Uint8Array(pieces.reduce((sum, piece) => sum + piece.length, 0));
  let offset = 0;
  for (const piece of pieces) {
    whole.set(piece, offset);
    offset += piece.length;
  }
  return whole;
}

const untransposed = (bytes: Uint8Array<ArrayBuffer> | null): StrippedImage | null =>
  bytes === null ? null : { bytes, transposed: false };

const JPEG_TEM = 0x01;
const JPEG_RST0 = 0xd0;
const JPEG_RST7 = 0xd7;
const JPEG_EOI = 0xd9;
const JPEG_SOS = 0xda;
const JPEG_APP1 = 0xe1;
const JPEG_APP2 = 0xe2;
const JPEG_APP14 = 0xee;
const JPEG_APP15 = 0xef;
const JPEG_COM = 0xfe;

const EXIF_HEADER = "Exif\0\0";
const ICC_HEADER = "ICC_PROFILE\0";
const ADOBE_HEADER = "Adobe";

const TIFF_LITTLE_ENDIAN = 0x4949;
const TIFF_BIG_ENDIAN = 0x4d4d;
const TIFF_MAGIC = 42;
const TIFF_SHORT = 3;
const TIFF_ENTRY_BYTES = 12;
const ORIENTATION_TAG = 0x0112;
const UPRIGHT = 1;

type JpegSegment = { marker: number; start: number; payload: number; end: number };

const isStandaloneMarker = (marker: number) => marker === JPEG_TEM || (marker >= JPEG_RST0 && marker <= JPEG_EOI);

function jpegSegment(bytes: Uint8Array, view: DataView, start: number): JpegSegment | null {
  let at = start;
  while (bytes[at] === 0xff && bytes[at + 1] === 0xff) {
    at++;
  }
  const marker = bytes[at + 1];
  if (bytes[at] !== 0xff || marker === undefined || marker === 0x00) {
    return null;
  }
  if (isStandaloneMarker(marker)) {
    return { marker, start, payload: at + 2, end: at + 2 };
  }
  if (at + 4 > bytes.length) {
    return null;
  }
  const length = view.getUint16(at + 2);
  const end = at + 2 + length;
  return length < 2 || end > bytes.length ? null : { marker, start, payload: at + 4, end };
}

function entropyEnd(bytes: Uint8Array, from: number): number {
  let at = bytes.indexOf(0xff, from);
  while (at !== -1 && at + 1 < bytes.length) {
    const next = bytes[at + 1] ?? 0;
    const continues = next === 0x00 || next === 0xff || (next >= JPEG_RST0 && next <= JPEG_RST7);
    if (!continues) {
      return at;
    }
    at = bytes.indexOf(0xff, next === 0xff ? at + 1 : at + 2);
  }
  return bytes.length;
}

function keepsJpegSegment({ marker, payload, end }: JpegSegment, bytes: Uint8Array): boolean {
  if (marker === JPEG_COM) {
    return false;
  }
  if (marker < JPEG_APP1 || marker > JPEG_APP15) {
    return true;
  }
  if (marker === JPEG_APP2) {
    return hasPrefix(bytes, payload, end, ICC_HEADER);
  }
  // An Adobe APP14 segment is a decoding parameter (its colour transform flag), not descriptive metadata.
  return marker === JPEG_APP14 && hasPrefix(bytes, payload, end, ADOBE_HEADER);
}

function exifOrientation(bytes: Uint8Array, start: number, end: number): number | null {
  const tiff = new DataView(bytes.buffer, bytes.byteOffset + start, end - start);
  if (tiff.byteLength < 8) {
    return null;
  }
  const order = tiff.getUint16(0);
  if (order !== TIFF_LITTLE_ENDIAN && order !== TIFF_BIG_ENDIAN) {
    return null;
  }
  const little = order === TIFF_LITTLE_ENDIAN;
  const directory = tiff.getUint32(4, little);
  if (tiff.getUint16(2, little) !== TIFF_MAGIC || directory + 2 > tiff.byteLength) {
    return null;
  }
  const entries = tiff.getUint16(directory, little);
  for (let index = 0; index < entries; index++) {
    const entry = directory + 2 + index * TIFF_ENTRY_BYTES;
    if (entry + TIFF_ENTRY_BYTES > tiff.byteLength) {
      return null;
    }
    if (tiff.getUint16(entry, little) === ORIENTATION_TAG) {
      const single = tiff.getUint16(entry + 2, little) === TIFF_SHORT && tiff.getUint32(entry + 4, little) === 1;
      return single ? tiff.getUint16(entry + 8, little) : null;
    }
  }
  return null;
}

const ORIENTATION_SEGMENT_BYTES = 36;
const TIFF_FIRST_DIRECTORY = 8;

function orientationSegment(orientation: number): Uint8Array {
  const segment = new Uint8Array(ORIENTATION_SEGMENT_BYTES);
  const view = viewOf(segment);
  view.setUint16(0, 0xff00 | JPEG_APP1);
  view.setUint16(2, ORIENTATION_SEGMENT_BYTES - 2);
  segment.set(new TextEncoder().encode(EXIF_HEADER), 4);
  const tiff = 4 + EXIF_HEADER.length;
  view.setUint16(tiff, TIFF_BIG_ENDIAN);
  view.setUint16(tiff + 2, TIFF_MAGIC);
  view.setUint32(tiff + 4, TIFF_FIRST_DIRECTORY);
  const directory = tiff + TIFF_FIRST_DIRECTORY;
  view.setUint16(directory, 1);
  const entry = directory + 2;
  view.setUint16(entry, ORIENTATION_TAG);
  view.setUint16(entry + 2, TIFF_SHORT);
  view.setUint32(entry + 4, 1);
  view.setUint16(entry + 8, orientation);
  return segment;
}

function stripJpeg(bytes: Uint8Array): StrippedImage | null {
  const view = viewOf(bytes);
  const kept = [bytes.subarray(0, 2)];
  let orientation = UPRIGHT;
  let exifSeen = false;
  let offset = 2;
  while (offset < bytes.length) {
    const segment = jpegSegment(bytes, view, offset);
    if (segment === null) {
      return null;
    }
    const isExif = segment.marker === JPEG_APP1 && hasPrefix(bytes, segment.payload, segment.end, EXIF_HEADER);
    if (isExif && !exifSeen) {
      exifSeen = true;
      orientation = exifOrientation(bytes, segment.payload + EXIF_HEADER.length, segment.end) ?? UPRIGHT;
      if (orientation > UPRIGHT && orientation <= 8) {
        kept.push(orientationSegment(orientation));
      }
    } else if (keepsJpegSegment(segment, bytes)) {
      kept.push(bytes.subarray(segment.start, segment.end));
    }
    if (segment.marker === JPEG_EOI) {
      break;
    }
    offset = segment.end;
    if (segment.marker === JPEG_SOS) {
      const end = entropyEnd(bytes, offset);
      kept.push(bytes.subarray(offset, end));
      offset = end;
    }
  }
  return { bytes: joined(kept), transposed: orientation >= 5 && orientation <= 8 };
}

const PNG_SIGNATURE_BYTES = 8;
const PNG_CHUNK_OVERHEAD = 12;
const PNG_KEPT_ANCILLARY = new Set([
  "tRNS",
  "gAMA",
  "cHRM",
  "sRGB",
  "iCCP",
  "cICP",
  "mDCv",
  "cLLi",
  "sBIT",
  "bKGD",
  "pHYs",
  "acTL",
  "fcTL",
  "fdAT",
]);

const isCriticalPngChunk = (type: string) => ((type.codePointAt(0) ?? 0) & 0x20) === 0;

function stripPng(bytes: Uint8Array): Uint8Array<ArrayBuffer> | null {
  const view = viewOf(bytes);
  const kept = [bytes.subarray(0, PNG_SIGNATURE_BYTES)];
  let offset = PNG_SIGNATURE_BYTES;
  while (offset < bytes.length) {
    if (offset + PNG_CHUNK_OVERHEAD > bytes.length) {
      return null;
    }
    const end = offset + PNG_CHUNK_OVERHEAD + view.getUint32(offset);
    if (end > bytes.length) {
      return null;
    }
    const type = ascii(bytes, offset + 4, 4);
    if (isCriticalPngChunk(type) || PNG_KEPT_ANCILLARY.has(type)) {
      kept.push(bytes.subarray(offset, end));
    }
    offset = end;
    if (type === "IEND") {
      break;
    }
  }
  return joined(kept);
}

const RIFF_HEADER_BYTES = 12;
const RIFF_CHUNK_HEADER_BYTES = 8;
const WEBP_KEPT_CHUNKS = new Set(["VP8X", "VP8 ", "VP8L", "ALPH", "ANIM", "ANMF", "ICCP"]);
const VP8X_PAYLOAD_BYTES = 10;
const VP8X_EXIF_FLAG = 0x08;
const VP8X_XMP_FLAG = 0x04;

function stripWebp(bytes: Uint8Array): Uint8Array<ArrayBuffer> | null {
  if (bytes.length < RIFF_HEADER_BYTES) {
    return null;
  }
  const view = viewOf(bytes);
  const end = 8 + view.getUint32(4, true);
  if (end < RIFF_HEADER_BYTES || end > bytes.length) {
    return null;
  }
  const kept = [bytes.subarray(0, RIFF_HEADER_BYTES)];
  let offset = RIFF_HEADER_BYTES;
  while (offset < end) {
    if (offset + RIFF_CHUNK_HEADER_BYTES > end) {
      return null;
    }
    const size = view.getUint32(offset + 4, true);
    const dataEnd = offset + RIFF_CHUNK_HEADER_BYTES + size;
    if (dataEnd > end) {
      return null;
    }
    const next = Math.min(dataEnd + (size & 1), end);
    const fourcc = ascii(bytes, offset, 4);
    if (fourcc === "VP8X" && size === VP8X_PAYLOAD_BYTES) {
      const extended = bytes.slice(offset, next);
      extended[RIFF_CHUNK_HEADER_BYTES] = (extended[RIFF_CHUNK_HEADER_BYTES] ?? 0) & ~(VP8X_EXIF_FLAG | VP8X_XMP_FLAG);
      kept.push(extended);
    } else if (WEBP_KEPT_CHUNKS.has(fourcc)) {
      kept.push(bytes.subarray(offset, next));
    }
    offset = next;
  }
  const whole = joined(kept);
  viewOf(whole).setUint32(4, whole.length - 8, true);
  return whole;
}

const GIF_SCREEN_BYTES = 13;
const GIF_IMAGE_DESCRIPTOR_BYTES = 10;
const GIF_EXTENSION = 0x21;
const GIF_IMAGE = 0x2c;
const GIF_TRAILER = 0x3b;
const GIF_PLAIN_TEXT = 0x01;
const GIF_GRAPHIC_CONTROL = 0xf9;
const GIF_APPLICATION = 0xff;
const GIF_APPLICATION_ID_BYTES = 11;
const GIF_KEPT_APPLICATIONS = new Set(["NETSCAPE2.0", "ANIMEXTS1.0", "ICCRGBG1012"]);

const colorTableBytes = (packed: number) => ((packed & 0x80) === 0 ? 0 : 3 << ((packed & 0x07) + 1));

function subBlocksEnd(bytes: Uint8Array, from: number): number | null {
  let offset = from;
  while (offset < bytes.length) {
    const size = bytes[offset] ?? 0;
    offset += 1 + size;
    if (size === 0) {
      return offset;
    }
  }
  return null;
}

function gifBlockEnd(bytes: Uint8Array, offset: number): number | null {
  if (bytes[offset] === GIF_EXTENSION) {
    return subBlocksEnd(bytes, offset + 2);
  }
  if (bytes[offset] !== GIF_IMAGE || offset + GIF_IMAGE_DESCRIPTOR_BYTES > bytes.length) {
    return null;
  }
  const localColorTable = colorTableBytes(bytes[offset + GIF_IMAGE_DESCRIPTOR_BYTES - 1] ?? 0);
  return subBlocksEnd(bytes, offset + GIF_IMAGE_DESCRIPTOR_BYTES + localColorTable + 1);
}

function keepsGifBlock(bytes: Uint8Array, offset: number): boolean {
  if (bytes[offset] === GIF_IMAGE) {
    return true;
  }
  const label = bytes[offset + 1];
  if (label === GIF_GRAPHIC_CONTROL || label === GIF_PLAIN_TEXT) {
    return true;
  }
  return (
    label === GIF_APPLICATION &&
    bytes[offset + 2] === GIF_APPLICATION_ID_BYTES &&
    GIF_KEPT_APPLICATIONS.has(ascii(bytes, offset + 3, GIF_APPLICATION_ID_BYTES))
  );
}

function stripGif(bytes: Uint8Array): Uint8Array<ArrayBuffer> | null {
  let offset = GIF_SCREEN_BYTES + colorTableBytes(bytes[10] ?? 0);
  if (offset > bytes.length) {
    return null;
  }
  const kept = [bytes.subarray(0, offset)];
  while (offset < bytes.length) {
    if (bytes[offset] === GIF_TRAILER) {
      kept.push(bytes.subarray(offset, offset + 1));
      break;
    }
    const end = gifBlockEnd(bytes, offset);
    if (end === null) {
      return null;
    }
    if (keepsGifBlock(bytes, offset)) {
      kept.push(bytes.subarray(offset, end));
    }
    offset = end;
  }
  return joined(kept);
}

export function stripImageMetadata(bytes: Uint8Array, mime: string): StrippedImage | null {
  switch (mime) {
    case "image/jpeg":
      return stripJpeg(bytes);
    case "image/png":
      return untransposed(stripPng(bytes));
    case "image/webp":
      return untransposed(stripWebp(bytes));
    case "image/gif":
      return untransposed(stripGif(bytes));
    default:
      return null;
  }
}
