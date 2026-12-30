const LOCALHOST_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/;

export function getAllowedOrigins(env) {
  const allowed = new Set();
  const primary = typeof env?.ALLOWED_ORIGIN === "string" ? env.ALLOWED_ORIGIN.trim() : "";
  if (primary) {
    allowed.add(primary);
  }

  // Dev origins are explicitly restricted to localhost / 127.0.0.1 over HTTP.
  const devList = typeof env?.DEV_ALLOWED_ORIGINS === "string" ? env.DEV_ALLOWED_ORIGINS : "";
  if (devList) {
    for (const entry of devList.split(",")) {
      const origin = entry.trim();
      if (LOCALHOST_ORIGIN_RE.test(origin)) {
        allowed.add(origin);
      }
    }
  }

  return allowed;
}

export function isOriginAllowed(origin, env) {
  if (typeof origin !== "string" || origin.length === 0) return false;
  return getAllowedOrigins(env).has(origin);
}

export function securityHeaders(allowedOrigin = null, extra = {}) {
  const headers = {
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    "Referrer-Policy": "no-referrer",
    Vary: "Origin",
    ...extra,
  };

  if (allowedOrigin) {
    headers["Access-Control-Allow-Origin"] = allowedOrigin;
  }

  return headers;
}

export function jsonResponse(payload, status, allowedOrigin = null, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: securityHeaders(allowedOrigin, {
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    }),
  });
}

export function errorResponse(status, code, message, allowedOrigin = null, extraHeaders = {}) {
  return jsonResponse({ ok: false, error: code, message }, status, allowedOrigin, extraHeaders);
}

export async function hmacSha256Hex(keyHex, message) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(keyHex),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  const bytes = new Uint8Array(signature);
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}
