import { DEFAULT_DAILY_GLOBAL_LIMIT, DEFAULT_MODEL, classifyQuestion } from "./ai.js";
import { QuotaGuard } from "./limiter.js";
import { errorResponse, isOriginAllowed, jsonResponse, securityHeaders } from "./security.js";
import { parseAskRequest } from "./validation.js";

export { QuotaGuard };

function readPositiveInt(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function isEnabled(env) {
  return String(env?.ENABLED ?? "false").trim().toLowerCase() === "true";
}

function getClientIp(request) {
  // CF-Connecting-IP is set by Cloudflare edge; fall back cleanly in local tests.
  const cfIp = request.headers.get("CF-Connecting-IP");
  if (cfIp && cfIp.trim()) return cfIp.trim();
  return "unknown";
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const originHeader = request.headers.get("Origin");
    const allowedOrigin = originHeader && isOriginAllowed(originHeader, env) ? originHeader : null;

    if (url.pathname !== "/ask" || url.search !== "") {
      return errorResponse(404, "NOT_FOUND", "Endpoint not found.", allowedOrigin);
    }

    if (request.method === "OPTIONS") {
      if (!allowedOrigin) {
        return errorResponse(403, "ORIGIN_FORBIDDEN", "Origin is not allowed.", null);
      }
      return new Response(null, {
        status: 204,
        headers: securityHeaders(allowedOrigin, {
          "Access-Control-Allow-Methods": "POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
          "Access-Control-Max-Age": "600",
        }),
      });
    }

    if (request.method !== "POST") {
      return errorResponse(405, "METHOD_NOT_ALLOWED", "Method not allowed.", allowedOrigin, {
        Allow: "POST, OPTIONS",
      });
    }

    // Reject requests explicitly sent from a disallowed browser origin.
    if (originHeader !== null && !allowedOrigin) {
      return errorResponse(403, "ORIGIN_FORBIDDEN", "Origin is not allowed.", null);
    }

    if (!isEnabled(env)) {
      return errorResponse(
        503,
        "SERVICE_DISABLED",
        "The assistant is temporarily unavailable.",
        allowedOrigin,
      );
    }

    const parsed = await parseAskRequest(request);
    if (!parsed.ok) {
      const messages = {
        UNSUPPORTED_MEDIA_TYPE: "Content-Type must be application/json.",
        PAYLOAD_TOO_LARGE: "Request body exceeds the 1 KB limit.",
      };
      return errorResponse(
        parsed.status,
        parsed.code,
        messages[parsed.code] ?? "Invalid request payload.",
        allowedOrigin,
      );
    }

    const globalLimit = readPositiveInt(env?.DAILY_GLOBAL_LIMIT, DEFAULT_DAILY_GLOBAL_LIMIT);
    const visitorMinuteLimit = readPositiveInt(env?.VISITOR_MINUTE_LIMIT, 5);
    const visitorDayLimit = readPositiveInt(env?.VISITOR_DAY_LIMIT, 30);
    const timeoutMs = readPositiveInt(env?.AI_TIMEOUT_MS, 10_000);
    const objectName =
      typeof env?.QUOTA_OBJECT_NAME === "string" && env.QUOTA_OBJECT_NAME.trim()
        ? env.QUOTA_OBJECT_NAME.trim()
        : "global-quota-v1";

    let reservation;
    try {
      if (!env?.QUOTA_GUARD || typeof env.QUOTA_GUARD.idFromName !== "function") {
        throw new Error("Missing Durable Object binding");
      }
      const stub = env.QUOTA_GUARD.get(env.QUOTA_GUARD.idFromName(objectName));
      reservation = await stub.reserve({
        ip: getClientIp(request),
        globalLimit,
        visitorMinuteLimit,
        visitorDayLimit,
      });
      if (!reservation || typeof reservation.allowed !== "boolean") {
        throw new Error("Invalid reservation response");
      }
    } catch {
      // Fail closed if the Durable Object counter is unavailable or throws.
      return errorResponse(
        503,
        "SERVICE_UNAVAILABLE",
        "The assistant is temporarily unavailable.",
        allowedOrigin,
      );
    }

    if (!reservation.allowed) {
      const retryAfter = String(Math.max(1, Number(reservation.retryAfter) || 60));
      const msg =
        reservation.scope === "global_day"
          ? "Daily assistant limit reached. Try again tomorrow."
          : "Too many questions in a short time. Please wait before trying again.";
      return errorResponse(429, "RATE_LIMITED", msg, allowedOrigin, {
        "Retry-After": retryAfter,
      });
    }

    const model =
      typeof env?.AI_MODEL === "string" && env.AI_MODEL.trim() ? env.AI_MODEL.trim() : DEFAULT_MODEL;
    const answer = await classifyQuestion(env?.AI, model, parsed.question, timeoutMs);

    if (!answer.ok) {
      return errorResponse(
        503,
        "SERVICE_UNAVAILABLE",
        "The assistant could not answer right now. Please try again later.",
        allowedOrigin,
      );
    }

    return jsonResponse(answer, 200, allowedOrigin);
  },
};
