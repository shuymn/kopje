import { webUrl, type WebUrlRefusal } from "./http-url";

// The single outbound network choke-point. All outbound HTTP requests in Kopje go through safeFetch so SSRF checks,
// redirect hop verification, timeouts, and response body byte caps are enforced in one place.

export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_REDIRECTS = 3;
export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

export class SafeFetchError extends Error {
  readonly code: WebUrlRefusal | "too-many-redirects" | "body-too-large" | "missing-location";

  constructor(code: SafeFetchError["code"], message?: string) {
    super(message ?? `safeFetch refused: ${code}`);
    this.name = "SafeFetchError";
    this.code = code;
  }
}

export type SafeFetchOptions = {
  method?: string | undefined;
  headers?: HeadersInit | undefined;
  body?: BodyInit | null | undefined;
  timeoutMs?: number | undefined;
  maxRedirects?: number | undefined;
  signal?: AbortSignal | null | undefined;
  // Given each hop's request and answers what is sent in its place: an HTTP signature covers one hop's target.
  prepare?: ((request: Request) => Promise<Request>) | undefined;
};

function isRedirect(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function shouldDowngradeToGet(status: number, method: string): boolean {
  return status === 303 || ((status === 301 || status === 302) && method === "POST");
}

function resolveInitialRequest(input: string | URL | Request, options: SafeFetchOptions) {
  const current: string | URL = input instanceof Request ? input.url : input;
  const rawMethod = options.method ?? (input instanceof Request ? input.method : "GET");
  return {
    current,
    method: rawMethod.toUpperCase(),
    body: options.body ?? null,
  };
}

export async function safeFetch(input: string | URL | Request, options: SafeFetchOptions = {}): Promise<Response> {
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  let { current, method, body } = resolveInitialRequest(input, options);

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const validated = webUrl(current);
    if (!(validated instanceof URL)) {
      throw new SafeFetchError(validated);
    }
    const init = {
      method,
      ...(options.headers === undefined ? {} : { headers: options.headers }),
      body,
      redirect: "manual" as const,
    };
    const response =
      options.prepare === undefined
        ? await fetch(validated.href, { ...init, signal })
        : await fetch(await options.prepare(new Request(validated.href, init)), { signal });
    if (!isRedirect(response.status)) {
      return response;
    }
    await response.body?.cancel();
    if (hop === maxRedirects) {
      throw new SafeFetchError("too-many-redirects");
    }
    const location = response.headers.get("location") ?? "";
    if (location === "") {
      throw new SafeFetchError("missing-location");
    }
    current = new URL(location, validated);
    if (shouldDowngradeToGet(response.status, method)) {
      method = "GET";
      body = null;
    }
  }
  throw new SafeFetchError("too-many-redirects");
}

export async function readBoundedBytes(
  response: Pick<Response, "headers" | "body">,
  maxBytes = DEFAULT_MAX_BODY_BYTES,
): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel();
    throw new SafeFetchError("body-too-large");
  }
  if (response.body === null) {
    return new Uint8Array(0);
  }
  const stream = response.body as ReadableStream<Uint8Array>;
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new SafeFetchError("body-too-large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
