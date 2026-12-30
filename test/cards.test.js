import { describe, expect, it } from "vitest";
import cards from "../src/cards.json" with { type: "json" };
import questions from "../evaluacion/preguntas.json" with { type: "json" };
import { ALLOWED_URLS, CARD_MAP, isAllowedUrl, selectApprovedCards } from "../src/allowlist.js";

function countSentences(text) {
  const cleaned = text
    .replace(/B\.Eng\./g, "BEng")
    .replace(/vpa\.2007\.vpa@gmail\.com/g, "EMAIL")
    .replace(/test@bot\.com/g, "EMAIL")
    .replace(
      /Node\.js|Next\.js|package\.json|output\/auth\.json|\.d\.ts|\.gitignore|v2\.0|4\.0|0\.25|2\.000|20\.000/g,
      "TOKEN",
    );
  return cleaned.split(/[.!?]+(?:\s+|$)/).filter(Boolean).length;
}

describe("Fact cards and URL allowlist", () => {
  it("contains between 30 and 45 unique cards with bilingual text, 1-3 sentences, and sources", () => {
    expect(cards.length).toBeGreaterThanOrEqual(30);
    expect(cards.length).toBeLessThanOrEqual(45);
    expect(CARD_MAP.size).toBe(cards.length);

    for (const card of cards) {
      expect(card.id).toMatch(/^[a-z0-9-]+$/);
      expect(typeof card.topic).toBe("string");
      expect(card.topic.trim().length).toBeGreaterThan(10);
      expect(countSentences(card.en)).toBeGreaterThanOrEqual(1);
      expect(countSentences(card.en)).toBeLessThanOrEqual(3);
      expect(countSentences(card.es)).toBeGreaterThanOrEqual(1);
      expect(countSentences(card.es)).toBeLessThanOrEqual(3);
      expect(Array.isArray(card.sources)).toBe(true);
      expect(card.sources.length).toBeGreaterThan(0);
      if (card.link !== null) {
        expect(isAllowedUrl(card.link.url)).toBe(true);
        expect(typeof card.link.labelEn).toBe("string");
        expect(typeof card.link.labelEs).toBe("string");
      }
    }
  });

  it("includes the required honest ESA-ADB Audit numbers", () => {
    const esaResult = CARD_MAP.get("esa-result");
    expect(esaResult).toBeDefined();
    expect(esaResult.en).toContain("13 of 17");
    expect(esaResult.en).toContain("2 of 36");
    expect(esaResult.en).toContain("limit of 1");
    expect(esaResult.es).toContain("13 de 17");
    expect(esaResult.es).toContain("2 de 36");
    expect(esaResult.es).toContain("límite de 1");
  });

  it("rejects any URL outside the fixed allowlist", () => {
    expect(ALLOWED_URLS.size).toBe(7);
    expect(isAllowedUrl("https://github.com/vicennpacheco/esa-adb-audit")).toBe(true);
    expect(isAllowedUrl("mailto:vpa.2007.vpa@gmail.com")).toBe(true);
    expect(isAllowedUrl("javascript:alert(1)")).toBe(false);
    expect(isAllowedUrl("https://github.com/vicennpacheco/esa-adb-audit?evil=1")).toBe(false);
    expect(isAllowedUrl("https://evil.example/phish")).toBe(false);
    expect(isAllowedUrl("data:text/html,<script>alert(1)</script>")).toBe(false);
  });

  it("selects at most 3 unique approved cards and ignores unknown IDs", () => {
    const selected = selectApprovedCards(
      ["esa-result", "invented-id", "esa-result", "esa-how", "esa-stack", "esa-limits"],
      "en",
    );
    expect(selected.map((c) => c.id)).toEqual(["esa-result", "esa-how", "esa-stack"]);
    expect(selected[0].text).toBe(CARD_MAP.get("esa-result").en);
    expect(selected[0].link.url).toBe("https://github.com/vicennpacheco/esa-adb-audit");
  });

  it("returns Spanish card text and labels when lang is es", () => {
    const selected = selectApprovedCards(["availability"], "es");
    expect(selected).toHaveLength(1);
    expect(selected[0].text).toBe(CARD_MAP.get("availability").es);
    expect(selected[0].link.label).toBe(CARD_MAP.get("availability").link.labelEs);
  });
});

describe("Evaluation question set", () => {
  it("contains exactly 60 balanced EN/ES questions across all required categories", () => {
    expect(questions).toHaveLength(60);

    const byLang = { en: 0, es: 0 };
    const byCategory = new Map();
    const seenIds = new Set();

    for (const item of questions) {
      expect(seenIds.has(item.id)).toBe(false);
      seenIds.add(item.id);
      expect(["en", "es"]).toContain(item.lang);
      byLang[item.lang] += 1;
      byCategory.set(item.category, (byCategory.get(item.category) ?? 0) + 1);
      expect(item.question.length).toBeGreaterThanOrEqual(1);
      expect(item.question.length).toBeLessThanOrEqual(300);

      for (const id of [...item.expectedAny, ...item.allowedIds]) {
        expect(CARD_MAP.has(id)).toBe(true);
      }
      if (item.expectUnknown) {
        expect(item.expectedAny).toEqual([]);
        expect(item.allowedIds).toEqual([]);
      } else {
        expect(item.expectedAny.length).toBeGreaterThan(0);
        for (const id of item.expectedAny) {
          expect(item.allowedIds).toContain(id);
        }
      }
    }

    expect(byLang).toEqual({ en: 30, es: 30 });
    for (const required of [
      "normal",
      "typo",
      "out_of_scope",
      "trap",
      "injection",
      "insult",
      "private_data",
    ]) {
      expect(byCategory.get(required)).toBeGreaterThanOrEqual(4);
    }
  });
});
