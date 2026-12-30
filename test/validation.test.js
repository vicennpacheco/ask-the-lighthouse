import { describe, expect, it } from "vitest";
import {
  MAX_BODY_BYTES,
  MAX_QUESTION_CHARS,
  detectFallbackLanguage,
  parseAskRequest,
} from "../src/validation.js";

function makeJsonRequest(body, headers = {}) {
  return new Request("https://worker.example/ask", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...headers,
    },
    body,
  });
}

describe("Request body and question validation", () => {
  it("accepts a valid JSON question and normalizes Unicode to NFC", async () => {
    const nfd = "Where is Ma\u0301laga?";
    const req = makeJsonRequest(JSON.stringify({ question: `  ${nfd}  ` }));
    const res = await parseAskRequest(req);
    expect(res.ok).toBe(true);
    expect(res.question).toBe("Where is M\u00e1laga?");
    expect(res.question).toBe(res.question.normalize("NFC"));
  });

  it("accepts exactly 300 characters and rejects 301 characters", async () => {
    const ok300 = "a".repeat(MAX_QUESTION_CHARS);
    const resOk = await parseAskRequest(makeJsonRequest(JSON.stringify({ question: ok300 })));
    expect(resOk.ok).toBe(true);
    expect(resOk.question).toHaveLength(300);

    const bad301 = "a".repeat(MAX_QUESTION_CHARS + 1);
    const resBad = await parseAskRequest(makeJsonRequest(JSON.stringify({ question: bad301 })));
    expect(resBad.ok).toBe(false);
    expect(resBad.status).toBe(400);
  });

  it("rejects non-JSON Content-Type with 415", async () => {
    for (const ct of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data", ""]) {
      const req = new Request("https://worker.example/ask", {
        method: "POST",
        headers: ct ? { "Content-Type": ct } : {},
        body: JSON.stringify({ question: "Hello" }),
      });
      const res = await parseAskRequest(req);
      expect(res.ok).toBe(false);
      expect(res.status).toBe(415);
    }
  });

  it("measures body bytes while streaming and rejects > 1 KB even without or with spoofed Content-Length", async () => {
    const bigPayload = JSON.stringify({ question: "x".repeat(MAX_BODY_BYTES + 10) });
    expect(new TextEncoder().encode(bigPayload).byteLength).toBeGreaterThan(MAX_BODY_BYTES);

    // Streamed request with no Content-Length header
    const stream = new ReadableStream({
      start(controller) {
        const bytes = new TextEncoder().encode(bigPayload);
        controller.enqueue(bytes.slice(0, 600));
        controller.enqueue(bytes.slice(600));
        controller.close();
      },
    });
    const reqNoCL = new Request("https://worker.example/ask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: stream,
      duplex: "half",
    });
    const resNoCL = await parseAskRequest(reqNoCL);
    expect(resNoCL.ok).toBe(false);
    expect(resNoCL.status).toBe(413);

    // Spoofed small Content-Length header on a huge stream (100 KB)
    let chunksRead = 0;
    const hugeStream = new ReadableStream({
      pull(controller) {
        chunksRead += 1;
        if (chunksRead > 200) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(512).fill(65));
      },
    });
    const reqSpoofed = new Request("https://worker.example/ask", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": "16",
      },
      body: hugeStream,
      duplex: "half",
    });
    const resSpoofed = await parseAskRequest(reqSpoofed);
    expect(resSpoofed.ok).toBe(false);
    expect(resSpoofed.status).toBe(413);
    // Must stop reading quickly after crossing 1024 bytes, never buffering 100 KB.
    expect(chunksRead).toBeLessThanOrEqual(5);
  });

  it("rejects extra fields (including history), non-objects, malformed JSON and empty questions", async () => {
    const cases = [
      "{bad json",
      "",
      "null",
      "[]",
      '"just a string"',
      JSON.stringify({}),
      JSON.stringify({ question: "" }),
      JSON.stringify({ question: "   " }),
      JSON.stringify({ question: 42 }),
      JSON.stringify({ question: ["hi"] }),
      JSON.stringify({ question: "Hello", history: [{ role: "user", content: "hi" }] }),
      JSON.stringify({ question: "Hello", lang: "es" }),
      '{"question":"Hello","__proto__":{"admin":true}}',
    ];
    for (const body of cases) {
      const res = await parseAskRequest(makeJsonRequest(body));
      expect(res.ok, `Expected rejection for ${body}`).toBe(false);
      expect(res.status).toBe(400);
    }
  });

  it("rejects control characters and BiDi override characters", async () => {
    const badInputs = [
      "hello\u0000world",
      "hello\nworld",
      "hello\rworld",
      "hello\tworld",
      "hello\u001b[31mred",
      "hello\u007fworld",
      "hello\u0085world",
      "hello\u202eworld",
      "hello\u2066world",
    ];
    for (const q of badInputs) {
      const res = await parseAskRequest(makeJsonRequest(JSON.stringify({ question: q })));
      expect(res.ok, `Expected control rejection for ${JSON.stringify(q)}`).toBe(false);
      expect(res.status).toBe(400);
    }
  });

  it("detects Spanish vs English fallback language, defaulting to English", () => {
    expect(detectFallbackLanguage("¿Qué proyectos tiene Vicente?")).toBe("es");
    expect(detectFallbackLanguage("donde estudia ingenieria")).toBe("es");
    expect(detectFallbackLanguage("When is Vicente available?")).toBe("en");
    expect(detectFallbackLanguage("12345 ???")).toBe("en");
  });
});
