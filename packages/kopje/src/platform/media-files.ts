// R2 key mapping for local media served under /media/:token/:file.
// All media routes through the instance domain so future remote-media caching or async transcoding can plug in cleanly.

export type MediaVariant = "full" | "small";

export const FILE_TOKEN = /^[A-Za-z0-9_-]{20,64}$/;

export const SERVED_TYPES: ReadonlyMap<string, string> = new Map([
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
  ["image/gif", "gif"],
  ["image/webp", "webp"],
]);

export const SERVED_AV_TYPES: ReadonlyMap<string, string> = new Map([
  ["video/mp4", "mp4"],
  ["video/webm", "webm"],
  ["audio/mpeg", "mp3"],
  ["audio/mp4", "m4a"],
  ["audio/ogg", "ogg"],
]);

export const VARIANT_TYPES: Readonly<Record<MediaVariant, ReadonlyMap<string, string>>> = {
  full: new Map([...SERVED_TYPES, ...SERVED_AV_TYPES]),
  small: SERVED_TYPES,
};

const EXTENSIONS = new Set<string>(VARIANT_TYPES.full.values());

export function fileKey(token: string, variant: MediaVariant): string {
  if (!FILE_TOKEN.test(token)) {
    throw new Error("invalid media file token");
  }
  return `files/${token}/${variant}`;
}

export function keyOfPath(
  token: string,
  file: string,
): { key: string; variant: MediaVariant; extension: string } | null {
  if (!FILE_TOKEN.test(token)) {
    return null;
  }
  const match = /^(full|small)\.([a-z0-9]{2,4})$/.exec(file);
  if (match === null) {
    return null;
  }
  const variant = match[1] as MediaVariant;
  const extension = match[2]!;
  if (!EXTENSIONS.has(extension)) {
    return null;
  }
  return { key: fileKey(token, variant), variant, extension };
}

type StoredPath = NonNullable<ReturnType<typeof keyOfPath>>;

// A local upload is stored under the key /media/ serves it at: `<token>/<variant>.<ext>`. null for any other text.
export function pathOfStoredKey(storedKey: string): StoredPath | null {
  const [token = "", file = ""] = storedKey.split("/");
  return keyOfPath(token, file);
}

export function mediaUrl(domain: string, storedKey: string | null): string | null {
  return storedKey === null ? null : `https://${domain}/media/${storedKey}`;
}

// The type a stored key is served as.
export function typeOfStoredKey(storedKey: string): string | null {
  const path = pathOfStoredKey(storedKey);
  const served = path === null ? [] : [...VARIANT_TYPES[path.variant]];
  return served.find(([, extension]) => extension === path?.extension)?.[0] ?? null;
}
