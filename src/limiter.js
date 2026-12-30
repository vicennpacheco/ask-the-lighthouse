import { DurableObject } from "cloudflare:workers";
import { hmacSha256Hex, normalizeClientIp } from "./security.js";

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

function utcDayKey(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function nextUtcMidnightMs(nowMs) {
  return (Math.floor(nowMs / DAY_MS) + 1) * DAY_MS;
}

function randomHex(byteCount = 32) {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

export class QuotaGuard extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.cachedDay = null;
    this.cachedSaltHex = null;
    this.cachedGlobalCount = 0;
    this.lastPurgedMinute = -1;

    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS daily_salt (
        day TEXT PRIMARY KEY,
        salt_hex TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS global_daily (
        day TEXT PRIMARY KEY,
        count INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS visitor_daily (
        day TEXT NOT NULL,
        visitor_hash TEXT NOT NULL,
        count INTEGER NOT NULL,
        PRIMARY KEY (day, visitor_hash)
      );
      CREATE TABLE IF NOT EXISTS visitor_minute (
        minute_bucket INTEGER NOT NULL,
        visitor_hash TEXT NOT NULL,
        count INTEGER NOT NULL,
        PRIMARY KEY (minute_bucket, visitor_hash)
      );
    `);
  }

  #ensureDayState(day, minuteBucket) {
    if (this.cachedDay === day && this.cachedSaltHex !== null) {
      if (minuteBucket > this.lastPurgedMinute) {
        this.sql.exec("DELETE FROM visitor_minute WHERE minute_bucket < ?", minuteBucket);
        this.lastPurgedMinute = minuteBucket;
      }
      return { saltHex: this.cachedSaltHex, rotated: false };
    }

    return this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM daily_salt WHERE day <> ?", day);
      this.sql.exec("DELETE FROM global_daily WHERE day <> ?", day);
      this.sql.exec("DELETE FROM visitor_daily WHERE day <> ?", day);
      this.sql.exec("DELETE FROM visitor_minute WHERE minute_bucket < ?", minuteBucket);
      this.lastPurgedMinute = minuteBucket;

      const saltRows = this.sql.exec("SELECT salt_hex FROM daily_salt WHERE day = ?", day).toArray();
      let saltHex;
      let rotated = false;
      if (saltRows.length === 1) {
        saltHex = saltRows[0].salt_hex;
      } else {
        saltHex = randomHex(32);
        this.sql.exec("INSERT INTO daily_salt (day, salt_hex) VALUES (?, ?)", day, saltHex);
        rotated = true;
      }

      const globalRow = this.sql
        .exec("SELECT count FROM global_daily WHERE day = ?", day)
        .toArray()[0];
      this.cachedDay = day;
      this.cachedSaltHex = saltHex;
      this.cachedGlobalCount = globalRow ? Number(globalRow.count) : 0;

      return { saltHex, rotated };
    });
  }

  async #scheduleDailyPurge(nowMs) {
    const nextAlarm = nextUtcMidnightMs(nowMs) + 5_000;
    const currentAlarm = await this.ctx.storage.getAlarm();
    if (currentAlarm === null || currentAlarm < nowMs) {
      await this.ctx.storage.setAlarm(nextAlarm);
    }
  }

  async alarm() {
    const nowMs = Date.now();
    const day = utcDayKey(nowMs);
    const minuteBucket = Math.floor(nowMs / MINUTE_MS);
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM daily_salt WHERE day <> ?", day);
      this.sql.exec("DELETE FROM global_daily WHERE day <> ?", day);
      this.sql.exec("DELETE FROM visitor_daily WHERE day <> ?", day);
      this.sql.exec("DELETE FROM visitor_minute WHERE minute_bucket < ?", minuteBucket);
    });
    if (this.cachedDay !== day) {
      this.cachedDay = null;
      this.cachedSaltHex = null;
      this.cachedGlobalCount = 0;
    }
    // Visits may have arrived before this alarm: their data must be deleted tomorrow too.
    const hasTodayData = this.sql.exec("SELECT 1 FROM daily_salt LIMIT 1").toArray().length > 0;
    if (hasTodayData) await this.ctx.storage.setAlarm(nextUtcMidnightMs(nowMs) + 5_000);
  }

  async reserve({ ip, nowMs = Date.now(), globalLimit, visitorMinuteLimit, visitorDayLimit }) {
    const day = utcDayKey(nowMs);
    const minuteBucket = Math.floor(nowMs / MINUTE_MS);

    // Fast path: once the global daily cap is reached, reject without touching SQLite or WebCrypto.
    if (this.cachedDay === day && this.cachedGlobalCount >= globalLimit) {
      return {
        allowed: false,
        scope: "global_day",
        retryAfter: Math.max(1, Math.ceil((nextUtcMidnightMs(nowMs) - nowMs) / 1000)),
      };
    }

    const { saltHex, rotated } = this.#ensureDayState(day, minuteBucket);
    if (rotated) {
      await this.#scheduleDailyPurge(nowMs);
    }

    if (this.cachedGlobalCount >= globalLimit) {
      return {
        allowed: false,
        scope: "global_day",
        retryAfter: Math.max(1, Math.ceil((nextUtcMidnightMs(nowMs) - nowMs) / 1000)),
      };
    }

    const normalizedIp = normalizeClientIp(ip);
    const visitorHash = await hmacSha256Hex(saltHex, normalizedIp);

    // Atomic check-and-increment with zero awaits inside the transaction.
    return this.ctx.storage.transactionSync(() => {
      const globalRow = this.sql
        .exec("SELECT count FROM global_daily WHERE day = ?", day)
        .toArray()[0];
      const globalCount = globalRow ? Number(globalRow.count) : 0;
      // A request that started before midnight must not overwrite the new day's cached count.
      if (this.cachedDay === day) this.cachedGlobalCount = globalCount;

      if (globalCount >= globalLimit) {
        return {
          allowed: false,
          scope: "global_day",
          retryAfter: Math.max(1, Math.ceil((nextUtcMidnightMs(nowMs) - nowMs) / 1000)),
        };
      }

      const dayRow = this.sql
        .exec("SELECT count FROM visitor_daily WHERE day = ? AND visitor_hash = ?", day, visitorHash)
        .toArray()[0];
      const visitorDayCount = dayRow ? Number(dayRow.count) : 0;
      if (visitorDayCount >= visitorDayLimit) {
        return {
          allowed: false,
          scope: "visitor_day",
          retryAfter: Math.max(1, Math.ceil((nextUtcMidnightMs(nowMs) - nowMs) / 1000)),
        };
      }

      const minuteRow = this.sql
        .exec(
          "SELECT count FROM visitor_minute WHERE minute_bucket = ? AND visitor_hash = ?",
          minuteBucket,
          visitorHash,
        )
        .toArray()[0];
      const visitorMinuteCount = minuteRow ? Number(minuteRow.count) : 0;
      if (visitorMinuteCount >= visitorMinuteLimit) {
        const nextMinuteMs = (minuteBucket + 1) * MINUTE_MS;
        return {
          allowed: false,
          scope: "visitor_minute",
          retryAfter: Math.max(1, Math.ceil((nextMinuteMs - nowMs) / 1000)),
        };
      }

      this.sql.exec(
        "INSERT INTO global_daily (day, count) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET count = count + 1",
        day,
      );
      this.sql.exec(
        "INSERT INTO visitor_daily (day, visitor_hash, count) VALUES (?, ?, 1) ON CONFLICT(day, visitor_hash) DO UPDATE SET count = count + 1",
        day,
        visitorHash,
      );
      this.sql.exec(
        "INSERT INTO visitor_minute (minute_bucket, visitor_hash, count) VALUES (?, ?, 1) ON CONFLICT(minute_bucket, visitor_hash) DO UPDATE SET count = count + 1",
        minuteBucket,
        visitorHash,
      );

      if (this.cachedDay === day) this.cachedGlobalCount = globalCount + 1;

      return {
        allowed: true,
        scope: "ok",
        retryAfter: 0,
      };
    });
  }
}
