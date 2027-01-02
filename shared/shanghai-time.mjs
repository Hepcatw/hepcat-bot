const two = "2-digit";
const formatter = options => new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", ...options });
const date = { year: "numeric", month: two, day: two };
const hour = { hour: two, hour12: false };
const clock = { ...hour, minute: two };
const full = formatter({ ...date, ...clock, second: two });
const brief = formatter({ month: two, day: two, ...clock });
const hours = formatter(hour);
const days = formatter(date);

export const shortTime = ms => brief.format(new Date(ms));
export function getShanghaiHour(ms = Date.now()) {
  const stamp = typeof ms === "number" ? ms : new Date(ms).getTime();
  // Shanghai has had a fixed offset since 1992. Keep historic DST for old logs.
  if (stamp >= Date.UTC(1992, 0, 1)) {
    return Math.floor(((stamp + 28_800_000) % 86_400_000) / 3_600_000);
  }
  return Number(shanghaiParts(new Date(stamp), hours).hour) % 24;
}

export function shanghaiParts(d, fmt = full) {
  const parts = {};
  for (const p of fmt.formatToParts(d)) parts[p.type] = p.value;
  return parts;
}

export function getShanghaiDayKey(ms = Date.now()) {
  const { year, month, day } = shanghaiParts(new Date(ms), days);
  return `${year}-${month}-${day}`;
}

export const SHANGHAI_OFFSET_MS = 8 * 3_600_000;
const DAY_MS = 86_400_000;
const WEEKDAY_CN = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const WEEKDAY_ISO = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

const DAY_PART_HOURS = Object.freeze({
  all: [0, 24],
  early_morning: [0, 6],
  morning: [5, 12],
  noon: [11, 14],
  afternoon: [12, 18],
  evening: [18, 24],
  night: [20, 24],
});

function pad2(n) {
  return String(Math.trunc(n)).padStart(2, "0");
}

function isValidYmd(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1970 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function shanghaiYmdFromMs(ms) {
  const d = new Date(ms + SHANGHAI_OFFSET_MS);
  const dow = d.getUTCDay(); // 0=Sun..6=Sat
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    isoWeekday: dow === 0 ? 7 : dow, // 1=Mon..7=Sun
    weekdayCn: WEEKDAY_CN[dow],
    weekdayIso: WEEKDAY_ISO[dow],
  };
}

function shanghaiMidnightMs(year, month, day) {
  return Date.UTC(year, month - 1, day, 0, 0, 0, 0) - SHANGHAI_OFFSET_MS;
}

function shanghaiFixedDayKey(ms) {
  const p = shanghaiYmdFromMs(ms);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}`;
}

export function formatShanghaiIso(ms) {
  const p = shanghaiYmdFromMs(ms);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}T${pad2(p.hour)}:${pad2(p.minute)}+08:00`;
}

export function formatShanghaiNowLine(ms = Date.now()) {
  const p = shanghaiYmdFromMs(ms);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)} ${pad2(p.hour)}:${pad2(p.minute)} ${p.weekdayIso} (UTC+8)`;
}

function clampMonthDay(year, monthIndex, day) {
  const d = new Date(Date.UTC(year, monthIndex + 1, 0));
  const maxDay = d.getUTCDate();
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: Math.min(Math.max(1, day), maxDay),
  };
}

const ALLOWED_TIME_SPEC_KEYS = new Set([
  "date", "startMs", "endMs", "year", "month", "day",
  "reference", "anchorDate", "unit", "offset", "weekday", "dayOfMonth",
  "durationDays", "dayPart", "partOfDay", "startHour", "endHour",
]);
const ALLOWED_ANCHOR_KEYS = new Set(["date", "year", "month", "day"]);
const MIN_EPOCH_MS = Date.UTC(1970, 0, 1, 0, 0, 0, 0) - SHANGHAI_OFFSET_MS;
const MAX_EPOCH_MS = Date.UTC(2101, 0, 1, 0, 0, 0, 0) - SHANGHAI_OFFSET_MS;

function strictSafeInt(val) {
  return typeof val === "number" && Number.isSafeInteger(val) ? val : null;
}

function parseStrictIsoYmd(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!m) return null;
  const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
  if (!isValidYmd(year, month, day)) return null;
  return { year, month, day };
}

/**
 * Pure deterministic Shanghai (UTC+8) calendar arithmetic on structured numeric/enum specs.
 * Never parses free-form natural language strings or regexes.
 *
 * Accepted mutually exclusive structured forms:
 * 1) Explicit epoch range: { startMs: integer, endMs: integer }
 * 2a) Strict ISO calendar date: { date: "YYYY-MM-DD", durationDays?, dayPart?/partOfDay?, startHour?, endHour? }
 * 2b) Explicit numeric calendar date: { year?, month, day, durationDays?, dayPart?/partOfDay?, startHour?, endHour? }
 * 3) Relative calendar spec: { reference?: "now"|"anchor_date", anchorDate?: { year, month, day } | { date } | "YYYY-MM-DD",
 *      unit: "day"|"week"|"month", offset?: integer, weekday?: 1..7 (unit='week' only), dayOfMonth?: 1..31 (unit='month' only),
 *      durationDays?, dayPart?/partOfDay?, startHour?, endHour? }
 */
export function resolveStructuredTimeSpec(spec, nowMs = Date.now()) {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
    return { ok: false, reason: "time_spec_must_be_object" };
  }
  for (const k of Object.keys(spec)) {
    if (!ALLOWED_TIME_SPEC_KEYS.has(k)) {
      return { ok: false, reason: "unknown_time_spec_field" };
    }
  }
  const safeNow = typeof nowMs === "number" && Number.isFinite(nowMs) && nowMs >= MIN_EPOCH_MS && nowMs <= MAX_EPOCH_MS
    ? nowMs
    : Date.now();

  const hasEpoch = spec.startMs != null || spec.endMs != null;
  const hasIsoDate = spec.date != null;
  const hasYmd = spec.year != null || spec.month != null || spec.day != null;
  const hasRelative =
    spec.unit != null ||
    spec.offset != null ||
    spec.reference != null ||
    spec.anchorDate != null ||
    spec.weekday != null ||
    spec.dayOfMonth != null;

  const formCount = Number(hasEpoch) + Number(hasIsoDate) + Number(hasYmd) + Number(hasRelative);
  if (formCount === 0) {
    return { ok: false, reason: "empty_time_spec" };
  }
  if (formCount > 1) {
    return { ok: false, reason: "conflicting_time_spec" };
  }

  // Form 1: explicit epoch range [startMs, endMs)
  if (hasEpoch) {
    if (
      spec.dayPart != null ||
      spec.partOfDay != null ||
      spec.startHour != null ||
      spec.endHour != null ||
      spec.durationDays != null
    ) {
      return { ok: false, reason: "conflicting_time_spec" };
    }
    const startMs = strictSafeInt(spec.startMs);
    const endMs = strictSafeInt(spec.endMs);
    if (startMs === null || endMs === null || endMs <= startMs) {
      return { ok: false, reason: "invalid_epoch_range" };
    }
    if (startMs < MIN_EPOCH_MS || endMs > MAX_EPOCH_MS) {
      return { ok: false, reason: "epoch_out_of_range" };
    }
    if (endMs - startMs > 3660 * DAY_MS) {
      return { ok: false, reason: "range_too_large" };
    }
    return {
      ok: true,
      startMs,
      endMs,
      startIso: formatShanghaiIso(startMs),
      endIso: formatShanghaiIso(endMs),
      dayKey: shanghaiFixedDayKey(startMs),
      endDayKey: shanghaiFixedDayKey(Math.max(startMs, endMs - 1)),
      precision: "range",
    };
  }

  // Resolve hour window inside target day(s)
  let startHour = 0;
  let endHour = 24;
  let precision = "day";
  let dayPartKey = "";
  const hasDayPartField = spec.dayPart != null || spec.partOfDay != null;
  const hasHourField = spec.startHour != null || spec.endHour != null;
  const hasDurationField = spec.durationDays != null;

  if (spec.dayPart != null) {
    if (typeof spec.dayPart !== "string") return { ok: false, reason: "invalid_day_part" };
    const key = spec.dayPart.trim().toLowerCase();
    if (!key || !Object.hasOwn(DAY_PART_HOURS, key)) {
      return { ok: false, reason: "invalid_day_part" };
    }
    dayPartKey = key;
  }
  if (spec.partOfDay != null) {
    if (typeof spec.partOfDay !== "string") return { ok: false, reason: "invalid_day_part" };
    const key = spec.partOfDay.trim().toLowerCase();
    if (!key || !Object.hasOwn(DAY_PART_HOURS, key)) {
      return { ok: false, reason: "invalid_day_part" };
    }
    if (dayPartKey && dayPartKey !== key) {
      return { ok: false, reason: "conflicting_day_part" };
    }
    dayPartKey = key;
  }
  if (dayPartKey) {
    [startHour, endHour] = DAY_PART_HOURS[dayPartKey];
    if (dayPartKey !== "all") precision = "day_part";
  }
  if (hasHourField) {
    if (dayPartKey && dayPartKey !== "all") {
      return { ok: false, reason: "conflicting_hour_window" };
    }
    const sh = spec.startHour != null ? strictSafeInt(spec.startHour) : 0;
    const eh = spec.endHour != null ? strictSafeInt(spec.endHour) : 24;
    if (sh === null || eh === null || sh < 0 || sh > 23 || eh < 1 || eh > 24 || eh <= sh) {
      return { ok: false, reason: "invalid_hour_window" };
    }
    startHour = sh;
    endHour = eh;
    precision = "hour";
  }
  const durationDays = hasDurationField ? strictSafeInt(spec.durationDays) : 1;
  if (durationDays === null || durationDays < 1 || durationDays > 366) {
    return { ok: false, reason: "invalid_duration_days" };
  }

  // Form 2a: strict ISO YYYY-MM-DD calendar date { date: "2027-01-01" }
  if (hasIsoDate) {
    const parsed = parseStrictIsoYmd(spec.date);
    if (!parsed) return { ok: false, reason: "invalid_calendar_date" };
    const { year, month, day } = parsed;
    const baseMidnight = shanghaiMidnightMs(year, month, day);
    const startMs = baseMidnight + startHour * 3_600_000;
    const endMs = baseMidnight + (durationDays - 1) * DAY_MS + endHour * 3_600_000;
    if (startMs < MIN_EPOCH_MS || endMs > MAX_EPOCH_MS) {
      return { ok: false, reason: "epoch_out_of_range" };
    }
    return {
      ok: true,
      startMs,
      endMs,
      startIso: formatShanghaiIso(startMs),
      endIso: formatShanghaiIso(endMs),
      dayKey: `${year}-${pad2(month)}-${pad2(day)}`,
      endDayKey: shanghaiFixedDayKey(Math.max(startMs, endMs - 1)),
      precision,
    };
  }

  // Form 2b: explicit calendar date { year?, month, day }
  if (hasYmd) {
    const nowYmd = shanghaiYmdFromMs(safeNow);
    const year = spec.year != null ? strictSafeInt(spec.year) : nowYmd.year;
    const month = strictSafeInt(spec.month);
    const day = strictSafeInt(spec.day);
    if (year === null || month === null || day === null || !isValidYmd(year, month, day)) {
      return { ok: false, reason: "invalid_calendar_date" };
    }
    const baseMidnight = shanghaiMidnightMs(year, month, day);
    const startMs = baseMidnight + startHour * 3_600_000;
    const endMs = baseMidnight + (durationDays - 1) * DAY_MS + endHour * 3_600_000;
    if (startMs < MIN_EPOCH_MS || endMs > MAX_EPOCH_MS) {
      return { ok: false, reason: "epoch_out_of_range" };
    }
    return {
      ok: true,
      startMs,
      endMs,
      startIso: formatShanghaiIso(startMs),
      endIso: formatShanghaiIso(endMs),
      dayKey: `${year}-${pad2(month)}-${pad2(day)}`,
      endDayKey: shanghaiFixedDayKey(Math.max(startMs, endMs - 1)),
      precision,
    };
  }

  // Form 3: relative calendar spec { reference?, anchorDate?, unit, offset?, weekday?, dayOfMonth? }
  if (spec.weekday != null && spec.dayOfMonth != null) {
    return { ok: false, reason: "conflicting_time_spec" };
  }
  // Reject bare { reference: "now" } without any unit/offset selector.
  if (
    spec.unit == null &&
    spec.offset == null &&
    spec.anchorDate == null &&
    spec.weekday == null &&
    spec.dayOfMonth == null
  ) {
    return { ok: false, reason: "empty_time_spec" };
  }
  // weekday requires explicit unit='week'; dayOfMonth requires explicit unit='month'.
  if (spec.weekday != null && spec.unit !== "week") {
    return { ok: false, reason: "invalid_unit_combination" };
  }
  if (spec.dayOfMonth != null && spec.unit !== "month") {
    return { ok: false, reason: "invalid_unit_combination" };
  }
  if (spec.unit != null && typeof spec.unit !== "string") {
    return { ok: false, reason: "invalid_unit" };
  }
  const unit = spec.unit != null ? spec.unit.trim() : "day";
  if (!["day", "week", "month"].includes(unit)) {
    return { ok: false, reason: "invalid_unit" };
  }
  const offset = spec.offset != null ? strictSafeInt(spec.offset) : 0;
  if (offset === null || offset < -3660 || offset > 3660) {
    return { ok: false, reason: "invalid_offset" };
  }
  if (spec.reference != null && typeof spec.reference !== "string") {
    return { ok: false, reason: "invalid_reference" };
  }
  let anchorYmd;
  const ref = spec.reference != null ? spec.reference.trim() : (spec.anchorDate != null ? "anchor_date" : "now");
  if (ref === "now") {
    if (spec.anchorDate != null) return { ok: false, reason: "conflicting_time_spec" };
    anchorYmd = shanghaiYmdFromMs(safeNow);
  } else if (ref === "anchor_date") {
    const ad = spec.anchorDate;
    let parsedAnchor = null;
    if (typeof ad === "string") {
      parsedAnchor = parseStrictIsoYmd(ad);
    } else if (ad && typeof ad === "object" && !Array.isArray(ad)) {
      const adKeys = Object.keys(ad);
      if (adKeys.length === 0 || adKeys.some(k => !ALLOWED_ANCHOR_KEYS.has(k))) {
        return { ok: false, reason: "invalid_anchor_date" };
      }
      if (ad.date != null && (ad.year != null || ad.month != null || ad.day != null)) {
        return { ok: false, reason: "invalid_anchor_date" };
      }
      if (ad.date != null) {
        parsedAnchor = parseStrictIsoYmd(ad.date);
      } else {
        const ay = strictSafeInt(ad.year), am = strictSafeInt(ad.month), adDay = strictSafeInt(ad.day);
        if (ay !== null && am !== null && adDay !== null && isValidYmd(ay, am, adDay)) {
          parsedAnchor = { year: ay, month: am, day: adDay };
        }
      }
    }
    if (!parsedAnchor) {
      return { ok: false, reason: "invalid_anchor_date" };
    }
    anchorYmd = shanghaiYmdFromMs(shanghaiMidnightMs(parsedAnchor.year, parsedAnchor.month, parsedAnchor.day));
  } else {
    return { ok: false, reason: "invalid_reference" };
  }

  let startMidnight;
  let endMidnightExclusive;
  if (unit === "day") {
    const anchorMidnight = shanghaiMidnightMs(anchorYmd.year, anchorYmd.month, anchorYmd.day);
    startMidnight = anchorMidnight + offset * DAY_MS;
    endMidnightExclusive = startMidnight + durationDays * DAY_MS;
  } else if (unit === "week") {
    const anchorMidnight = shanghaiMidnightMs(anchorYmd.year, anchorYmd.month, anchorYmd.day);
    const mondayOfAnchorWeek = anchorMidnight - (anchorYmd.isoWeekday - 1) * DAY_MS;
    const targetMonday = mondayOfAnchorWeek + offset * 7 * DAY_MS;
    if (spec.weekday != null) {
      const wd = strictSafeInt(spec.weekday);
      if (wd === null || wd < 1 || wd > 7) {
        return { ok: false, reason: "invalid_weekday" };
      }
      startMidnight = targetMonday + (wd - 1) * DAY_MS;
      endMidnightExclusive = startMidnight + durationDays * DAY_MS;
    } else {
      if (hasDayPartField || hasHourField || hasDurationField) {
        return { ok: false, reason: "conflicting_time_spec" };
      }
      startMidnight = targetMonday;
      endMidnightExclusive = targetMonday + 7 * DAY_MS;
      precision = "week";
    }
  } else {
    // unit === "month"
    const totalMonths = anchorYmd.year * 12 + (anchorYmd.month - 1) + offset;
    const targetYear = Math.floor(totalMonths / 12);
    const targetMonth = (totalMonths % 12) + 1;
    if (spec.dayOfMonth != null) {
      const dom = strictSafeInt(spec.dayOfMonth);
      if (dom === null || dom < 1 || dom > 31) {
        return { ok: false, reason: "invalid_day_of_month" };
      }
      const clamped = clampMonthDay(targetYear, targetMonth - 1, dom);
      startMidnight = shanghaiMidnightMs(clamped.year, clamped.month, clamped.day);
      endMidnightExclusive = startMidnight + durationDays * DAY_MS;
    } else {
      if (hasDayPartField || hasHourField || hasDurationField) {
        return { ok: false, reason: "conflicting_time_spec" };
      }
      startMidnight = shanghaiMidnightMs(targetYear, targetMonth, 1);
      const nextMonthYear = targetMonth === 12 ? targetYear + 1 : targetYear;
      const nextMonth = targetMonth === 12 ? 1 : targetMonth + 1;
      endMidnightExclusive = shanghaiMidnightMs(nextMonthYear, nextMonth, 1);
      precision = "month";
    }
  }

  const startMs = precision === "week" || precision === "month"
    ? startMidnight
    : startMidnight + startHour * 3_600_000;
  const endMs = precision === "week" || precision === "month"
    ? endMidnightExclusive
    : (endMidnightExclusive - DAY_MS) + endHour * 3_600_000;

  if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || startMs < MIN_EPOCH_MS || endMs > MAX_EPOCH_MS || endMs <= startMs) {
    return { ok: false, reason: "epoch_out_of_range" };
  }

  return {
    ok: true,
    startMs,
    endMs,
    startIso: formatShanghaiIso(startMs),
    endIso: formatShanghaiIso(endMs),
    dayKey: shanghaiFixedDayKey(startMs),
    endDayKey: shanghaiFixedDayKey(Math.max(startMs, endMs - 1)),
    precision,
  };
}
