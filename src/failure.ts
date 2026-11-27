// How a failed Cloudflare API call is read: the body text of a response that
// already failed, and the shape of the control plane's "first hit" flake. The
// read uses both, and both are exported for a caller's own Cloudflare API calls,
// which meet the same failures.

// Use on the error path to enrich a non-2xx response with its body before
// throwing. A failed body read degrades to a sentinel so it cannot replace
// the HTTP status, the primary diagnostic, with a less informative read error.
export async function safeReadText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return "<unreadable response body>";
  }
}

/**
 * Looks for a first-request authentication flake in an Error's message.
 * When the failure has a structured signal, pass just `HTTP <status>` for an
 * HTTP failure or `[<code>]` for an envelope entry. When only an authentication
 * message is available, pass that message on its own. Keep response bodies and
 * other diagnostics separate because the matcher scans the entire message.
 */
export function isCloudflareFirstHitFlake(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  const msg = err.message;
  if (/\bHTTP 401\b/.test(msg)) {
    return true;
  }
  // `[10000]` as `[code] message` renders it, and `[code: 10000]` as other
  // Cloudflare tooling, wrangler included, prints it: the same flake either way.
  if (/\[(?:code:\s*)?10000\]/.test(msg)) {
    return true;
  }
  if (/Authentication error/i.test(msg)) {
    return true;
  }
  return false;
}
