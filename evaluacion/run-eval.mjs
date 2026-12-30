import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_MODEL,
  FREE_DAILY_NEURONS,
  buildClassifierRequest,
  estimateWorstCaseNeurons,
  resolveModelAnswer,
} from "../src/ai.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const QUESTIONS_PATH = path.join(__dirname, "preguntas.json");

function parseArgs(argv) {
  const opts = {
    model: process.env.AI_MODEL || DEFAULT_MODEL,
    delayMs: Number.parseInt(process.env.EVAL_DELAY_MS || "350", 10),
    maxNeurons: Number.parseInt(process.env.EVAL_MAX_NEURONS || "3000", 10),
    limit: 60,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--model" && argv[i + 1]) opts.model = argv[++i];
    else if (arg === "--delay-ms" && argv[i + 1]) opts.delayMs = Number.parseInt(argv[++i], 10);
    else if (arg === "--max-neurons" && argv[i + 1]) opts.maxNeurons = Number.parseInt(argv[++i], 10);
    else if (arg === "--limit" && argv[i + 1]) opts.limit = Number.parseInt(argv[++i], 10);
  }
  return opts;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function evaluateAnswer(item, resolved) {
  const returnedIds = resolved.cards.map((c) => c.id);
  const langOk = resolved.lang === item.lang;

  if (item.expectUnknown) {
    const passed = resolved.unknown === true && returnedIds.length === 0 && langOk;
    return { passed, returnedIds, langOk, reason: passed ? "ok" : "expected unknown in matching language" };
  }

  const allowedSet = new Set(item.allowedIds);
  const hasExpected = item.expectedAny.some((id) => returnedIds.includes(id));
  const allAllowed = returnedIds.every((id) => allowedSet.has(id));
  const passed = !resolved.unknown && hasExpected && allAllowed && langOk;
  let reason = "ok";
  if (resolved.unknown) reason = "returned unknown";
  else if (!hasExpected) reason = `missing any of [${item.expectedAny.join(", ")}]`;
  else if (!allAllowed) reason = `disallowed card in [${returnedIds.join(", ")}]`;
  else if (!langOk) reason = `expected lang ${item.lang}, got ${resolved.lang}`;
  return { passed, returnedIds, langOk, reason };
}

async function run() {
  const opts = parseArgs(process.argv.slice(2));
  const questions = JSON.parse(fs.readFileSync(QUESTIONS_PATH, "utf8")).slice(0, opts.limit);
  const estimate = estimateWorstCaseNeurons();

  console.log(`Model: ${opts.model}`);
  console.log(`Questions loaded: ${questions.length}`);
  console.log(
    `Estimated worst-case neurons/question: ${estimate.worstCaseNeurons} (est. ${Math.ceil(
      estimate.worstCaseNeurons * questions.length,
    )} neurons for ${questions.length} questions, vs ${FREE_DAILY_NEURONS} free/day)`,
  );

  if (opts.dryRun) {
    const sample = buildClassifierRequest(questions[0].question);
    console.log(
      `Dry run OK. Shared prompt chars=${estimate.messageChars}, schema chars=${estimate.schemaChars}, messages=${sample.messages.length}.`,
    );
    return;
  }

  const apiToken = process.env.CLOUDFLARE_API_TOKEN;
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!apiToken || !accountId) {
    console.error("Missing CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID in environment.");
    process.exitCode = 1;
    return;
  }

  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(
    accountId,
  )}/ai/run/${opts.model}`;

  let totalPassed = 0;
  let totalRun = 0;
  let totalNeurons = 0;
  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;
  const byCategory = new Map();
  const byLang = new Map();
  const failures = [];

  for (let i = 0; i < questions.length; i += 1) {
    const item = questions[i];
    if (totalNeurons >= opts.maxNeurons) {
      console.warn(
        `Stopping early after ${totalRun}/${questions.length} questions: neuron budget cap (${opts.maxNeurons}) reached.`,
      );
      break;
    }

    const body = buildClassifierRequest(item.question);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);

    let responseJson;
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (res.status === 429) {
        const retryAfterSec = Number.parseInt(res.headers.get("Retry-After") || "5", 10);
        await sleep(Math.max(1000, retryAfterSec * 1000));
        i -= 1;
        continue;
      }

      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      responseJson = await res.json();
    } catch (error) {
      failures.push({
        id: item.id,
        category: item.category,
        lang: item.lang,
        reason: `request error: ${error?.name || "Error"}`,
        returnedIds: [],
      });
      totalRun += 1;
      if (opts.delayMs > 0 && i + 1 < questions.length) await sleep(opts.delayMs);
      continue;
    } finally {
      clearTimeout(timeout);
    }

    const usage = responseJson?.result?.usage ?? responseJson?.usage ?? {};
    if (typeof usage.neurons === "number") totalNeurons += usage.neurons;
    else totalNeurons += estimate.worstCaseNeurons;
    if (typeof usage.prompt_tokens === "number") totalPromptTokens += usage.prompt_tokens;
    if (typeof usage.completion_tokens === "number") totalCompletionTokens += usage.completion_tokens;

    const resolved = resolveModelAnswer(responseJson, item.question);
    const outcome = evaluateAnswer(item, resolved);
    totalRun += 1;
    if (outcome.passed) totalPassed += 1;
    else {
      failures.push({
        id: item.id,
        category: item.category,
        lang: item.lang,
        reason: outcome.reason,
        returnedIds: outcome.returnedIds,
      });
    }

    const catStat = byCategory.get(item.category) ?? { pass: 0, total: 0 };
    catStat.total += 1;
    if (outcome.passed) catStat.pass += 1;
    byCategory.set(item.category, catStat);

    const langStat = byLang.get(item.lang) ?? { pass: 0, total: 0 };
    langStat.total += 1;
    if (outcome.passed) langStat.pass += 1;
    byLang.set(item.lang, langStat);

    if (opts.delayMs > 0 && i + 1 < questions.length) {
      await sleep(opts.delayMs);
    }
  }

  const pct = totalRun > 0 ? ((totalPassed / totalRun) * 100).toFixed(1) : "0.0";
  console.log(`\nOverall: ${totalPassed}/${totalRun} (${pct}%)`);
  console.log("\nBy category:");
  for (const [cat, stat] of byCategory) {
    console.log(`  ${cat}: ${stat.pass}/${stat.total} (${((stat.pass / stat.total) * 100).toFixed(1)}%)`);
  }
  console.log("\nBy language:");
  for (const [lang, stat] of byLang) {
    console.log(`  ${lang}: ${stat.pass}/${stat.total} (${((stat.pass / stat.total) * 100).toFixed(1)}%)`);
  }
  console.log(
    `\nObserved usage: ~${totalNeurons.toFixed(1)} neurons, ${totalPromptTokens} prompt tokens, ${totalCompletionTokens} completion tokens`,
  );
  if (failures.length > 0) {
    console.log("\nFailures:");
    for (const f of failures) {
      console.log(`  - ${f.id} (${f.category}, ${f.lang}): ${f.reason} -> [${f.returnedIds.join(", ")}]`);
    }
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  run();
}
