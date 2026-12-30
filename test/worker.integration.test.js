import { env } from "cloudflare:workers";
import { createExecutionContext, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import worker from "../src/index.js";

const PROD_ORIGIN = "https://vicennpacheco.github.io";

function buildEnv(overrides = {}) {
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
    QUOTA_OBJECT_NAME: `test-${crypto.randomUUID()}`,
    AI: {
      run: vi.fn(async () => ({
        choices: [{ message: { content: JSON.stringify({ ids: ["about-vicente"], lang: "en" }) } }],
      })),
    },
    ...overrides,
  };
}

async function sendAsk(testEnv, body, { origin = PROD_ORIGIN, ip = "198.51.100.10", method = "POST", path = "/ask", contentType = "application/json" } = {}) {
  const headers = {};
  if (origin !== null) headers["Origin"] = origin;
  if (ip !== null) headers["CF-Connecting-IP"] = ip;
  if (contentType !== null && method === "POST") headers["Content-Type"] = contentType;
  const req = new Request(`https://worker.example${path}`, {
    method,
    headers,
    body: method === "POST" ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
  });
  const ctx = createExecutionContext();
  const res = await worker.fetch(req, testEnv, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

function assertSecurityHeaders(res) {
  expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(res.headers.get("Content-Security-Policy")).toBe("default-src 'none'; frame-ancestors 'none'");
  expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect(res.headers.get("Vary")).toBe("Origin");
}

describe("Worker + SQLite Durable Object integration", () => {
  it("handles OPTIONS preflight for allowed origin and rejects spoofed origins", async () => {
    const testEnv = buildEnv();

    const ok = await sendAsk(testEnv, null, { method: "OPTIONS", origin: PROD_ORIGIN });
    expect(ok.status).toBe(204);
    assertSecurityHeaders(ok);
    expect(ok.headers.get("Access-Control-Allow-Origin")).toBe(PROD_ORIGIN);
    expect(ok.headers.get("Access-Control-Allow-Methods")).toBe("POST, OPTIONS");

    const bad = await sendAsk(testEnv, null, { method: "OPTIONS", origin: "https://vicennpacheco.github.io.evil.com" });
    expect(bad.status).toBe(403);
    assertSecurityHeaders(bad);
    expect(bad.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("returns 404 for unknown routes and 405 for disallowed methods", async () => {
    const testEnv = buildEnv();

    for (const path of ["/", "/health", "/ask/other", "/ask?foo=bar"]) {
      const res = await sendAsk(testEnv, { question: "Hi" }, { path });
      expect(res.status).toBe(404);
      assertSecurityHeaders(res);
    }

    for (const method of ["GET", "PUT", "DELETE", "PATCH"]) {
      const res = await sendAsk(testEnv, null, { method });
      expect(res.status).toBe(405);
      expect(res.headers.get("Allow")).toBe("POST, OPTIONS");
      assertSecurityHeaders(res);
    }
  });

  it("enforces kill switch without touching Durable Object or AI", async () => {
    const aiRun = vi.fn();
    const failingDo = {
      idFromName: vi.fn(() => {
        throw new Error("DO must not be called when disabled");
      }),
    };
    const testEnv = buildEnv({ ENABLED: "false", AI: { run: aiRun }, QUOTA_GUARD: failingDo });
    const res = await sendAsk(testEnv, { question: "Who is Vicente?" });
    expect(res.status).toBe(503);
    assertSecurityHeaders(res);
    expect(aiRun).not.toHaveBeenCalled();
  });

  it("fails closed when the Durable Object throws and never calls AI", async () => {
    const aiRun = vi.fn();
    const brokenDo = {
      idFromName: () => "broken",
      get: () => ({
        reserve: async () => {
          throw new Error("SQLITE_FULL: database or disk is full");
        },
      }),
    };
    const testEnv = buildEnv({ AI: { run: aiRun }, QUOTA_GUARD: brokenDo });
    const res = await sendAsk(testEnv, { question: "Who is Vicente?" });
    expect(res.status).toBe(503);
    assertSecurityHeaders(res);
    const body = await res.json();
    expect(JSON.stringify(body)).not.toContain("SQLITE_FULL");
    expect(aiRun).not.toHaveBeenCalled();
  });

  it("enforces per-visitor per-minute (5) and per-day (30) limits before calling AI", async () => {
    const aiRun = vi.fn(async () => ({ response: { ids: ["about-vicente"], lang: "en" } }));
    const testEnv = buildEnv({
      AI: { run: aiRun },
      VISITOR_MINUTE_LIMIT: "5",
      VISITOR_DAY_LIMIT: "30",
      DAILY_GLOBAL_LIMIT: "160",
    });

    for (let i = 0; i < 5; i++) {
      const res = await sendAsk(testEnv, { question: "Who is Vicente?" }, { ip: "203.0.113.5" });
      expect(res.status).toBe(200);
    }
    const sixth = await sendAsk(testEnv, { question: "Who is Vicente?" }, { ip: "203.0.113.5" });
    expect(sixth.status).toBe(429);
    expect(Number(sixth.headers.get("Retry-After"))).toBeGreaterThan(0);
    assertSecurityHeaders(sixth);
    expect(aiRun).toHaveBeenCalledTimes(5);

    // Per-day limit across distinct minute buckets (simulated via DO direct test clock)
    const dayEnv = buildEnv({
      AI: { run: vi.fn(async () => ({ response: { ids: ["about-vicente"], lang: "en" } })) },
      VISITOR_MINUTE_LIMIT: "100",
      VISITOR_DAY_LIMIT: "30",
      DAILY_GLOBAL_LIMIT: "160",
    });
    for (let i = 0; i < 30; i++) {
      const res = await sendAsk(dayEnv, { question: "Who is Vicente?" }, { ip: "203.0.113.9" });
      expect(res.status).toBe(200);
    }
    const thirtyFirst = await sendAsk(dayEnv, { question: "Who is Vicente?" }, { ip: "203.0.113.9" });
    expect(thirtyFirst.status).toBe(429);
    expect(dayEnv.AI.run).toHaveBeenCalledTimes(30);
  });

  it("enforces exact global daily cap under 200 simultaneous requests against real SQLite Durable Object", async () => {
    const GLOBAL_CAP = 25;
    const aiRun = vi.fn(async () => ({ response: { ids: ["esa-result"], lang: "en" } }));
    const testEnv = buildEnv({
      AI: { run: aiRun },
      DAILY_GLOBAL_LIMIT: String(GLOBAL_CAP),
      VISITOR_MINUTE_LIMIT: "5",
      VISITOR_DAY_LIMIT: "30",
    });

    const requests = Array.from({ length: 200 }, (_, i) =>
      sendAsk(
        testEnv,
        { question: "Did ESA-ADB Audit pass?" },
        { ip: `198.51.100.${(i % 200) + 1}` },
      ),
    );
    const responses = await Promise.all(requests);
    const status200 = responses.filter((r) => r.status === 200).length;
    const status429 = responses.filter((r) => r.status === 429).length;

    expect(status200).toBe(GLOBAL_CAP);
    expect(status429).toBe(200 - GLOBAL_CAP);
    expect(aiRun).toHaveBeenCalledTimes(GLOBAL_CAP);
  });

  it("schedules the next purge when the alarm fires on a day that already has data", async () => {
    const stub = env.QUOTA_GUARD.get(env.QUOTA_GUARD.idFromName(`alarm-${crypto.randomUUID()}`));
    await stub.reserve({ ip: "203.0.113.5", globalLimit: 9, visitorMinuteLimit: 5, visitorDayLimit: 9 });
    const next = await runInDurableObject(stub, async (instance, state) => {
      await state.storage.deleteAlarm();
      await instance.alarm();
      return state.storage.getAlarm();
    });
    expect(next).toBeGreaterThan(Date.now());
  });

  it("never stores raw IPs in SQLite, rotates daily salt, and purges old days", async () => {
    const objectName = `privacy-${crypto.randomUUID()}`;
    const testEnv = buildEnv({ QUOTA_OBJECT_NAME: objectName });
    const rawIp = "203.0.113.77";

    const res = await sendAsk(testEnv, { question: "Who is Vicente?" }, { ip: rawIp });
    expect(res.status).toBe(200);

    const stub = env.QUOTA_GUARD.get(env.QUOTA_GUARD.idFromName(objectName));
    const inspectSql = () =>
      runInDurableObject(stub, (_instance, state) => {
        const salts = state.storage.sql.exec("SELECT day, salt_hex FROM daily_salt").toArray();
        const globals = state.storage.sql.exec("SELECT day, count FROM global_daily").toArray();
        const visitors = state.storage.sql
          .exec("SELECT day, visitor_hash, count FROM visitor_daily")
          .toArray();
        const minutes = state.storage.sql
          .exec("SELECT minute_bucket, visitor_hash, count FROM visitor_minute")
          .toArray();
        return {
          saltDay: salts[0]?.day,
          saltHex: salts[0]?.salt_hex,
          globalDays: globals.map((r) => r.day),
          globalCount: globals[0]?.count ?? 0,
          visitorHashes: visitors.map((r) => r.visitor_hash),
          minutes,
        };
      });

    const day1 = await inspectSql();
    expect(JSON.stringify(day1)).not.toContain(rawIp);
    expect(day1.visitorHashes).toHaveLength(1);
    expect(day1.visitorHashes[0]).toMatch(/^[a-f0-9]{64}$/);
    expect(day1.globalCount).toBe(1);

    // Simulate next UTC day: salt rotates, same IP hashes differently, previous day's rows purged.
    const nextDayMs = Date.now() + 2 * 86_400_000;
    const reserveNext = await stub.reserve({
      ip: rawIp,
      nowMs: nextDayMs,
      globalLimit: 350,
      visitorMinuteLimit: 5,
      visitorDayLimit: 30,
    });
    expect(reserveNext.allowed).toBe(true);
    const day2 = await inspectSql();
    expect(day2.saltDay).not.toBe(day1.saltDay);
    expect(day2.saltHex).not.toBe(day1.saltHex);
    expect(day2.visitorHashes).toHaveLength(1);
    expect(day2.visitorHashes[0]).not.toBe(day1.visitorHashes[0]);
    expect(day2.globalDays).toHaveLength(1);
    expect(day2.globalCount).toBe(1);
  });

  it("never logs user questions or IP addresses even on errors", async () => {
    const logs = [];
    const spies = ["log", "info", "warn", "error"].map((fn) =>
      vi.spyOn(console, fn).mockImplementation((...args) => logs.push(args.join(" "))),
    );
    try {
      const secretQuestion = "TOPSECRET_QUESTION_99182";
      const secretIp = "203.0.113.244";
      const testEnv = buildEnv({
        AI: {
          run: vi.fn(async () => {
            throw new Error(`internal crash with ${secretQuestion}`);
          }),
        },
      });
      await sendAsk(testEnv, { question: secretQuestion }, { ip: secretIp });
      await sendAsk(testEnv, "{malformed", { ip: secretIp });

      const joined = logs.join("\n");
      expect(joined).not.toContain(secretQuestion);
      expect(joined).not.toContain(secretIp);
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
  });
});
