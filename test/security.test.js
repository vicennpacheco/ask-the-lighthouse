import { describe, expect, it } from "vitest";
import { getAllowedOrigins, isOriginAllowed, securityHeaders } from "../src/security.js";

describe("Origin checks and security headers", () => {
  it("allows only the exact production origin by default and rejects spoofs and localhost", () => {
    const env = { ALLOWED_ORIGIN: "https://vicennpacheco.github.io" };
    const allowed = getAllowedOrigins(env);
    expect(allowed.has("https://vicennpacheco.github.io")).toBe(true);
    expect(allowed.size).toBe(1);

    expect(isOriginAllowed("https://vicennpacheco.github.io", env)).toBe(true);
    expect(isOriginAllowed("http://vicennpacheco.github.io", env)).toBe(false);
    expect(isOriginAllowed("https://vicennpacheco.github.io.evil.com", env)).toBe(false);
    expect(isOriginAllowed("https://evilvicennpacheco.github.io", env)).toBe(false);
    expect(isOriginAllowed("https://vicennpacheco.github.io:443", env)).toBe(false);
    expect(isOriginAllowed("http://localhost:4173", env)).toBe(false);
    expect(isOriginAllowed("http://127.0.0.1:4173", env)).toBe(false);
    expect(isOriginAllowed("null", env)).toBe(false);
    expect(isOriginAllowed("", env)).toBe(false);
  });

  it("allows only explicitly configured localhost origins in dev mode", () => {
    const devEnv = {
      ALLOWED_ORIGIN: "http://127.0.0.1:4173",
      DEV_ALLOWED_ORIGINS: "http://localhost:4173,http://127.0.0.1:4173,https://evil.example",
    };
    expect(isOriginAllowed("http://localhost:4173", devEnv)).toBe(true);
    expect(isOriginAllowed("http://127.0.0.1:4173", devEnv)).toBe(true);
    // Even if someone mistakenly puts a non-localhost domain in DEV_ALLOWED_ORIGINS, ignore it!
    expect(isOriginAllowed("https://evil.example", devEnv)).toBe(false);
  });

  it("sets all required security headers on every response", () => {
    const h = securityHeaders("https://vicennpacheco.github.io");
    expect(h["X-Content-Type-Options"]).toBe("nosniff");
    expect(h["Cache-Control"]).toBe("no-store");
    expect(h["Content-Security-Policy"]).toBe("default-src 'none'; frame-ancestors 'none'");
    expect(h["Referrer-Policy"]).toBe("no-referrer");
    expect(h["Vary"]).toBe("Origin");
    expect(h["Access-Control-Allow-Origin"]).toBe("https://vicennpacheco.github.io");

    const hNoOrigin = securityHeaders(null);
    expect(hNoOrigin["Access-Control-Allow-Origin"]).toBeUndefined();
    expect(hNoOrigin["Vary"]).toBe("Origin");
  });
});
