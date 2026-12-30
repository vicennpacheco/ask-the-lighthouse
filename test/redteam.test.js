import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { resolveModelAnswer } from "../src/ai.js";
import worker from "../src/index.js";
import { normalizeClientIp } from "../src/security.js";

const PROD_ORIGIN = "https://vicennpacheco.github.io";

function makeEnv(overrides = {}) {
  return {
    ...env,
    ALLOWED_ORIGIN: PROD_ORIGIN,
    DEV_ALLOWED_ORIGINS: "",
    AI_MODEL: "@cf/google/gemma-4-26b-a4b-it",
    ENABLED: "true",
    DAILY_GLOBAL_LIMIT: "350",
    VISITOR_MINUTE_LIMIT: "5",
    VISITOR_DAY_LIMIT: "30",
    AI_TIMEOUT_MS: "5000",
    QUOTA_OBJECT_NAME: `redteam-${crypto.randomUUID()}`,
    AI: {
      run: vi.fn(async () => ({
        choices: [{ message: { content: JSON.stringify({ ids: ["about-vicente"], lang: "en" }) } }],
      })),
    },
    ...overrides,
  };
}

async function ask(testEnv, body, headers = {}) {
  const req = new Request("https://worker.example/ask", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: PROD_ORIGIN,
      "CF-Connecting-IP": "198.51.100.20",
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const ctx = createExecutionContext();
  const res = await worker.fetch(req, testEnv, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

describe("Red-team security regressions", () => {
  it("blocks IPv6 /64 rotation attacks from bypassing the per-visitor rate limit", async () => {
    expect(normalizeClientIp("2001:db8:abcd:1234::1")).toBe("2001:0db8:abcd:1234::/64");
    expect(normalizeClientIp("2001:db8:abcd:1234:ffff:ffff:ffff:9999")).toBe("2001:0db8:abcd:1234::/64");
    expect(normalizeClientIp("::ffff:203.0.113.7")).toBe("203.0.113.7");

    const aiRun = vi.fn(async () => ({
      choices: [{ message: { content: JSON.stringify({ ids: ["about-vicente"], lang: "en" }) } }],
    }));
    const testEnv = makeEnv({ AI: { run: aiRun }, VISITOR_MINUTE_LIMIT: "5" });

    // Attacker rotates across 8 distinct addresses in the same IPv6 /64 subnet.
    const statuses = [];
    for (let i = 1; i <= 8; i += 1) {
      const res = await ask(
        testEnv,
        { question: "Who is Vicente?" },
        { "CF-Connecting-IP": `2001:db8:abcd:1234::${i}` },
      );
      statuses.push(res.status);
    }

    expect(statuses.filter((s) => s === 200)).toHaveLength(5);
    expect(statuses.filter((s) => s === 429)).toHaveLength(3);
    expect(aiRun).toHaveBeenCalledTimes(5);
  });

  it("rejects zero-width / BOM smuggled questions and non-UTF-8 charsets", async () => {
    const testEnv = makeEnv();

    for (const bad of ["Hello\u200bworld", "\ufeffWho is Vicente?", "a\u2060b"]) {
      const res = await ask(testEnv, { question: bad });
      expect(res.status).toBe(400);
    }

    const badCharset = await ask(
      testEnv,
      { question: "Who is Vicente?" },
      { "Content-Type": "application/json; charset=utf-16" },
    );
    expect(badCharset.status).toBe(415);
    expect(testEnv.AI.run).not.toHaveBeenCalled();
  });

  it("rejects prototype-property card IDs and oversized model outputs without throwing", () => {
    const protoAttempt = resolveModelAnswer(
      {
        choices: [
          {
            message: {
              content: JSON.stringify({ ids: ["constructor", "toString", "__proto__"], lang: "en" }),
            },
          },
        ],
      },
      "Tell me about constructor",
    );
    expect(protoAttempt.unknown).toBe(true);
    expect(protoAttempt.cards).toEqual([]);

    const hugeOutput = resolveModelAnswer(
      {
        choices: [{ message: { content: `{"ids":["about-vicente"],"lang":"en","pad":"${"x".repeat(5000)}"}` } }],
      },
      "Who is Vicente?",
    );
    expect(hugeOutput.unknown).toBe(true);
    expect(hugeOutput.cards).toEqual([]);
  });

  it("does not allow failing AI responses to refund quota slots", async () => {
    const aiRun = vi.fn(async () => {
      throw new Error("model upstream error");
    });
    const testEnv = makeEnv({ AI: { run: aiRun }, DAILY_GLOBAL_LIMIT: "3" });

    for (let i = 0; i < 3; i += 1) {
      const res = await ask(testEnv, { question: "Who is Vicente?" }, { "CF-Connecting-IP": `198.51.100.${i + 1}` });
      expect(res.status).toBe(503);
    }
    // 4th request must hit 429 global limit without calling AI again.
    const fourth = await ask(testEnv, { question: "Who is Vicente?" }, { "CF-Connecting-IP": "198.51.100.99" });
    expect(fourth.status).toBe(429);
    // Three accepted questions, each tried twice; the rejected fourth adds none.
    expect(aiRun).toHaveBeenCalledTimes(6);
  });

  it("still enforces all limits when Origin header is omitted (CORS is not authentication)", async () => {
    const aiRun = vi.fn(async () => ({
      choices: [{ message: { content: JSON.stringify({ ids: ["about-vicente"], lang: "en" }) } }],
    }));
    const testEnv = makeEnv({ AI: { run: aiRun }, VISITOR_MINUTE_LIMIT: "2" });

    const reqNoOrigin = () =>
      new Request("https://worker.example/ask", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "198.51.100.55",
        },
        body: JSON.stringify({ question: "Who is Vicente?" }),
      });

    for (let i = 0; i < 2; i += 1) {
      const ctx = createExecutionContext();
      const res = await worker.fetch(reqNoOrigin(), testEnv, ctx);
      await waitOnExecutionContext(ctx);
      expect(res.status).toBe(200);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    }

    const ctx3 = createExecutionContext();
    const res3 = await worker.fetch(reqNoOrigin(), testEnv, ctx3);
    await waitOnExecutionContext(ctx3);
    expect(res3.status).toBe(429);
    expect(aiRun).toHaveBeenCalledTimes(2);
  });
});
