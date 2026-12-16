// What an uploaded file is, read from its first bytes: the type a client names is never trusted, so a file that is
// none of the served types (media-files.ts) is refused whatever it claims to be. An image's dimensions are read from
// its own header, in plain JavaScript.

export type SniffedMedia = {
  mime: string;
  kind: "image" | "video" | "audio";
  width?: number;
  height?: number;
  // An image that moves is stored as it is, never re-encoded.
  animated?: boolean;
};

type Size = { width: number; height: number };

const ascii = (bytes: Uint8Array, start: number, length: number) =>
  String.fromCodePoint(...bytes.subarray(start, start + length));

const startsWith = (bytes: Uint8Array, signature: readonly number[]) =>
  signature.every((byte, index) => bytes[index] === byte);

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

const sized = (size: Size | null) => (size !== null && size.width > 0 && size.height > 0 ? size : {});

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function pngSize(bytes: Uint8Array): Size | null {
  if (bytes.length < 24 || ascii(bytes, 12, 4) !== "IHDR") {
    return null;
  }
  const view = viewOf(bytes);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

// The frame header (SOF0-SOF15, but for the three markers that are tables) holds the size; segments before it are
// skipped by their lengths, and optional 0xFF fill bytes before a marker (ISO/IEC 10918-1 §B.1.1.2) are stepped past.
function jpegSize(bytes: Uint8Array): Size | null {
  const view = viewOf(bytes);
  let offset = 2;
  while (offset + 9 <= bytes.length && bytes[offset] === 0xff) {
    while (offset + 9 <= bytes.length && bytes[offset + 1] === 0xff) {
      offset++;
    }
    if (offset + 9 > bytes.length) {
      break;
    }
    const marker = bytes[offset + 1] ?? 0;
    const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrame) {
      return { width: view.getUint16(offset + 7), height: view.getUint16(offset + 5) };
    }
    const length = view.getUint16(offset + 2);
    if (length < 2) {
      break;
    }
    offset += 2 + length;
  }
  return null;
}

function gifSize(bytes: Uint8Array): Size | null {
  if (bytes.length < 10) {
    return null;
  }
  const view = viewOf(bytes);
  return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
}

// The three WebP encodings write the canvas size differently: VP8 (lossy), VP8L (lossless) and VP8X (extended).
function webpFacts(bytes: Uint8Array): { size: Size | null; animated: boolean } {
  if (bytes.length < 30) {
    return { size: null, animated: false };
  }
  const view = viewOf(bytes);
  switch (ascii(bytes, 12, 4)) {
    case "VP8 ":
      return {
        size: { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff },
        animated: false,
      };
    case "VP8L": {
      const bits = view.getUint32(21, true);
      return { size: { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }, animated: false };
    }
    case "VP8X": {
      const uint24 = (offset: number) => view.getUint16(offset, true) | (view.getUint8(offset + 2) << 16);
      return {
        size: { width: uint24(24) + 1, height: uint24(27) + 1 },
        animated: (view.getUint8(20) & 0x02) !== 0,
      };
    }
    default:
      return { size: null, animated: false };
  }
}

// ISO base media brands of MP4 video and of MPEG-4 audio. Other `ftyp` files (HEIC, AVIF, QuickTime) are not served.
const MP4_VIDEO_BRAND = /^(?:isom|iso[2-9]|mp4[12]|avc1|M4V |dash|mmp4)$/;
const MP4_AUDIO_BRAND = /^M4[AB] $/;

function mp4Type(bytes: Uint8Array): SniffedMedia | null {
  const brand = ascii(bytes, 8, 4);
  if (MP4_AUDIO_BRAND.test(brand)) {
    return { mime: "audio/mp4", kind: "audio" };
  }
  return MP4_VIDEO_BRAND.test(brand) ? { mime: "video/mp4", kind: "video" } : null;
}

// An MPEG audio frame's sync word, with a version and a layer that exist.
function isMpegAudioFrame(bytes: Uint8Array): boolean {
  const second = bytes[1] ?? 0;
  return bytes[0] === 0xff && (second & 0xe0) === 0xe0 && (second & 0x18) !== 0x08 && (second & 0x06) !== 0;
}

function imageOf(bytes: Uint8Array): SniffedMedia | null {
  if (startsWith(bytes, PNG_SIGNATURE)) {
    return { mime: "image/png", kind: "image", ...sized(pngSize(bytes)) };
  }
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) {
    return { mime: "image/jpeg", kind: "image", ...sized(jpegSize(bytes)) };
  }
  const head = ascii(bytes, 0, 6);
  if (head === "GIF87a" || head === "GIF89a") {
    return { mime: "image/gif", kind: "image", animated: true, ...sized(gifSize(bytes)) };
  }
  if (head.startsWith("RIFF") && ascii(bytes, 8, 4) === "WEBP") {
    const { size, animated } = webpFacts(bytes);
    return { mime: "image/webp", kind: "image", animated, ...sized(size) };
  }
  return null;
}

function playableOf(bytes: Uint8Array): SniffedMedia | null {
  if (ascii(bytes, 4, 4) === "ftyp") {
    return mp4Type(bytes);
  }
  // Matroska shares WebM's EBML header; only the `webm` document type is served.
  if (startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) {
    return ascii(bytes, 0, 64).includes("webm") ? { mime: "video/webm", kind: "video" } : null;
  }
  if (ascii(bytes, 0, 4) === "OggS") {
    return { mime: "audio/ogg", kind: "audio" };
  }
  return ascii(bytes, 0, 3) === "ID3" || isMpegAudioFrame(bytes) ? { mime: "audio/mpeg", kind: "audio" } : null;
}

// null for anything but the served image, video and audio types: HTML, SVG, and files named as one of them.
export function sniffMedia(bytes: Uint8Array): SniffedMedia | null {
  return bytes.length < 12 ? null : (imageOf(bytes) ?? playableOf(bytes));
}
