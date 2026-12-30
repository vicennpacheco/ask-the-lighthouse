export const MAX_BODY_BYTES = 1024;
export const MIN_QUESTION_CHARS = 1;
export const MAX_QUESTION_CHARS = 300;

// Reject C0/C1 control chars, BiDi overrides/isolates, and invisible zero-width/BOM chars.
const DISALLOWED_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/;

const SPANISH_HINT_RE =
  /[¿¡áéíóúüñ]|\b(qu[eé]|cu[aá]ndo|cu[aá]l|cu[aá]ntos|d[oó]nde|qui[eé]n|c[oó]mo|por qu[eé]|proyectos?|estudia|idiomas?|sueldo|correo|contacto|disponible|pr[aá]cticas|aver[ií]a|hola|gracias|tiene|hizo|usa|sobre)\b/i;

function isJsonContentType(headerValue) {
  if (!headerValue) return false;
  const parts = headerValue.split(";");
  const mediaType = parts[0].trim().toLowerCase();
  if (mediaType !== "application/json") return false;
  for (let i = 1; i < parts.length; i += 1) {
    const param = parts[i].trim().toLowerCase();
    if (param.startsWith("charset=")) {
      const value = param.slice("charset=".length).replace(/^"|"$/g, "");
      if (value !== "utf-8" && value !== "utf8") return false;
    }
  }
  return true;
}

async function readBodyWithLimit(request, maxBytes) {
  if (!request.body) {
    return { ok: true, bytes: new Uint8Array(0) };
  }

  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array)) {
        return { ok: false, status: 400, code: "INVALID_BODY" };
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, status: 413, code: "PAYLOAD_TOO_LARGE" };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: combined };
}

export async function parseAskRequest(request) {
  if (!isJsonContentType(request.headers.get("Content-Type"))) {
    return { ok: false, status: 415, code: "UNSUPPORTED_MEDIA_TYPE" };
  }

  const raw = await readBodyWithLimit(request, MAX_BODY_BYTES);
  if (!raw.ok) return raw;

  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(raw.bytes);
  } catch {
    return { ok: false, status: 400, code: "INVALID_UTF8" };
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, status: 400, code: "INVALID_JSON" };
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, status: 400, code: "INVALID_SCHEMA" };
  }

  const keys = Object.keys(parsed);
  if (keys.length !== 1 || keys[0] !== "question") {
    return { ok: false, status: 400, code: "INVALID_SCHEMA" };
  }

  if (typeof parsed.question !== "string") {
    return { ok: false, status: 400, code: "INVALID_QUESTION" };
  }

  const normalized = parsed.question.normalize("NFC");
  if (DISALLOWED_CHARS_RE.test(normalized)) {
    return { ok: false, status: 400, code: "INVALID_CHARACTERS" };
  }

  const question = normalized.trim();
  const charLength = Array.from(question).length;
  if (charLength < MIN_QUESTION_CHARS || charLength > MAX_QUESTION_CHARS) {
    return { ok: false, status: 400, code: "INVALID_LENGTH" };
  }

  return { ok: true, question };
}

export function detectFallbackLanguage(question) {
  if (typeof question !== "string") return "en";
  return SPANISH_HINT_RE.test(question) ? "es" : "en";
}
