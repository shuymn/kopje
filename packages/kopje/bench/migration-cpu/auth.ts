// The bench's token check, shared by the harness Worker (`worker.ts`) and the Tail collector (`tail.ts`).

// Whether the request carries the token: a constant-time comparison of the SHA-256 digests.
export async function authorized(request: Request, token: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(request.headers.get("authorization") ?? "")),
    crypto.subtle.digest("SHA-256", encoder.encode(`Bearer ${token}`)),
  ]);
  return token.length >= 32 && crypto.subtle.timingSafeEqual(a, b);
}
