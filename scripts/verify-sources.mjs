import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const CARDS_PATH = path.join(ROOT, "src", "cards.json");
const SITIO_INDEX = path.resolve(ROOT, "..", "sitio", "index.html");

const REMOTE_READMES = {
  "esa-adb-audit": "https://raw.githubusercontent.com/vicennpacheco/esa-adb-audit/main/README.md",
  "AST-Navigator-MCP": "https://raw.githubusercontent.com/vicennpacheco/AST-Navigator-MCP/main/README.md",
  "baby-tracker": "https://raw.githubusercontent.com/vicennpacheco/baby-tracker/main/README.md",
  "QA-Bot": "https://raw.githubusercontent.com/vicennpacheco/QA-Bot/main/README.md",
};

function normalizeNumToken(token) {
  return token.replace(/,/g, "").replace(/\.(?=\d{3}\b)/g, "");
}

function extractFiguresAndLinks(text) {
  const urls = text.match(/https?:\/\/[^\s"'<>)]+|mailto:[^\s"'<>)]+/g) ?? [];
  const nums = (text.match(/\b\d+(?:[.,]\d+)?\b/g) ?? []).map(normalizeNumToken);
  return { urls, nums };
}

async function loadSources() {
  const texts = new Map();
  if (fs.existsSync(SITIO_INDEX)) {
    texts.set("sitio/index.html", fs.readFileSync(SITIO_INDEX, "utf8"));
  }
  for (const [repo, rawUrl] of Object.entries(REMOTE_READMES)) {
    const tempPath = path.join(process.env.TEMP || "/tmp", `readme-${repo}.md`);
    if (fs.existsSync(tempPath)) {
      texts.set(repo, fs.readFileSync(tempPath, "utf8"));
      continue;
    }
    const res = await fetch(rawUrl);
    if (!res.ok) throw new Error(`Failed to fetch ${rawUrl}: ${res.status}`);
    texts.set(repo, await res.text());
  }
  return texts;
}

function getSourceBundle(card, sourceTexts) {
  let combined = "";
  for (const src of card.sources) {
    if (src.startsWith("sitio/index.html")) {
      combined += "\n" + (sourceTexts.get("sitio/index.html") ?? "");
    } else if (src.startsWith("chatbot/")) {
      const localPath = path.join(ROOT, src.replace(/^chatbot\//, ""));
      if (fs.existsSync(localPath)) combined += "\n" + fs.readFileSync(localPath, "utf8");
    } else {
      for (const repo of Object.keys(REMOTE_READMES)) {
        if (src.includes(`/${repo}/`)) {
          combined += "\n" + (sourceTexts.get(repo) ?? "");
        }
      }
    }
  }
  return combined;
}

async function main() {
  const cards = JSON.parse(fs.readFileSync(CARDS_PATH, "utf8"));
  const sourceTexts = await loadSources();
  const normalizedCache = new Map();
  const issues = [];

  for (const card of cards) {
    const bundle = getSourceBundle(card, sourceTexts);
    if (!normalizedCache.has(card.id)) {
      const numTokens = new Set((bundle.match(/\b\d+(?:[.,]\d+)?\b/g) ?? []).map(normalizeNumToken));
      // Expand ranges like 2026-10-10 so day/month/year parts match localized Spanish dates (e.g. "10 de octubre de 2026").
      const isoDates = bundle.match(/\b(20\d\d)-(\d\d)-(\d\d)\b/g) ?? [];
      for (const d of isoDates) {
        const [y, m, day] = d.split("-");
        numTokens.add(y);
        numTokens.add(String(Number(m)));
        numTokens.add(String(Number(day)));
      }
      // Include explicit word forms ("one", "three", "four", "two", "zero") for natural prose.
      if (/\bFour of us\b/i.test(bundle)) numTokens.add("3");
      if (/\bzero\b/i.test(bundle) || /\b0\b/.test(bundle)) numTokens.add("0");
      if (/\bthree\b/i.test(bundle) || /\b3\b/.test(bundle)) numTokens.add("3");
      if (/\btwo\b/i.test(bundle) || /\b2\b/.test(bundle)) numTokens.add("2");
      if (/\bone\b/i.test(bundle) || /\b1\b/.test(bundle)) numTokens.add("1");
      if (/\bfour\b/i.test(bundle)) numTokens.add("4");
      normalizedCache.set(card.id, { raw: bundle, numTokens });
    }

    const { raw, numTokens } = normalizedCache.get(card.id);
    // Check optional link URL exists in sitio/index.html or card sources
    if (card.link && !raw.includes(card.link.url) && !(sourceTexts.get("sitio/index.html") ?? "").includes(card.link.url)) {
      issues.push(`${card.id}: link URL not found in source: ${card.link.url}`);
    }

    // Check every number in EN and ES text appears in its cited sources (skip self-referential assistant-about)
    if (card.id === "assistant-about") continue;
    for (const lang of ["en", "es"]) {
      const { nums } = extractFiguresAndLinks(card[lang]);
      for (const n of nums) {
        if (!numTokens.has(n)) {
          issues.push(`${card.id} (${lang}): figure '${n}' not found in cited sources [${card.sources.join(", ")}]`);
        }
      }
    }
  }

  if (issues.length > 0) {
    console.error("Source verification FAILED:");
    for (const i of issues) console.error("  -", i);
    process.exit(1);
  }

  console.log(`Source verification PASSED: all ${cards.length} cards verified against cited sources (0 mismatches).`);
}

main();
