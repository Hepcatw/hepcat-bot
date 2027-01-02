/**
 * Shared read-only memory tool definitions and JSON schemas.
 * Consumed by BOTH:
 * - `mcp/memory-readonly-server.mjs` (ACP / hepcat-bot MCP transport)
 * - OpenAI Responses function-tool adapter (hepcat-gpt native function tools)
 */

export const DAY_PART_ENUM = Object.freeze([
  "all",
  "early_morning",
  "morning",
  "noon",
  "afternoon",
  "evening",
  "night",
]);

export const TIME_SPEC_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  description:
    "Structured Shanghai (UTC+8) time window. Provide EXACTLY ONE selector form: " +
    "(1) ISO calendar date { date: 'YYYY-MM-DD', dayPart?, startHour?, endHour?, durationDays? }, " +
    "(2) numeric calendar date { year?, month, day, dayPart?, startHour?, endHour?, durationDays? }, " +
    "(3) relative { unit: 'day'|'week'|'month', offset?: integer, reference?: 'now'|'anchor_date', anchorDate?, weekday?: 1..7 (only with unit='week'), dayOfMonth?: 1..31 (only with unit='month'), dayPart?, startHour?, endHour?, durationDays? }, or " +
    "(4) explicit epoch { startMs, endMs }. " +
    "Never pass an empty object, unknown fields, natural-language strings, or conflicting selector forms.",
  properties: {
    date: {
      type: "string",
      pattern: "^\\d{4}-\\d{2}-\\d{2}$",
      description: "Strict Shanghai ISO calendar date YYYY-MM-DD (e.g. '2027-01-01').",
    },
    startMs: { type: "integer" },
    endMs: { type: "integer" },
    year: { type: "integer" },
    month: { type: "integer", minimum: 1, maximum: 12 },
    day: { type: "integer", minimum: 1, maximum: 31 },
    reference: { type: "string", enum: ["now", "anchor_date"] },
    anchorDate: {
      anyOf: [
        { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
        {
          type: "object",
          additionalProperties: false,
          properties: {
            date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
            year: { type: "integer" },
            month: { type: "integer", minimum: 1, maximum: 12 },
            day: { type: "integer", minimum: 1, maximum: 31 },
          },
        },
      ],
    },
    unit: { type: "string", enum: ["day", "week", "month"] },
    offset: { type: "integer" },
    weekday: { type: "integer", minimum: 1, maximum: 7 },
    dayOfMonth: { type: "integer", minimum: 1, maximum: 31 },
    durationDays: { type: "integer", minimum: 1, maximum: 366 },
    dayPart: {
      type: "string",
      enum: [...DAY_PART_ENUM],
      description: "Optional Shanghai time-of-day window.",
    },
    partOfDay: {
      type: "string",
      enum: [...DAY_PART_ENUM],
      description: "Alias for dayPart.",
    },
    startHour: { type: "integer", minimum: 0, maximum: 23 },
    endHour: { type: "integer", minimum: 1, maximum: 24 },
  },
});

export const MEMORY_READONLY_TOOLS = Object.freeze([
  {
    name: "memory_query_person",
    description:
      "Read-only lookup of a member's profile, scoped Wiki card, memories, relations, and recent messages within the current authorized chat. " +
      "Use purpose='identity' for bare identity questions ('who is X'), purpose='intro' for summaries/introductions ('summarize X'), or purpose='topic' with facets.",
    inputSchema: {
      type: "object",
      properties: {
        personRef: {
          type: "string",
          description: "QQ number (e.g. '10000009') or visible nickname/alias in this chat.",
        },
        purpose: {
          type: "string",
          enum: ["identity", "intro", "topic"],
          description: "Use 'identity' for who-is questions, 'intro' for summarizing/introducing someone, 'topic' for specific facets.",
        },
        facets: {
          type: "array",
          items: { type: "string" },
          description: "Optional topic keywords when purpose='topic'.",
        },
        maxRecent: {
          type: "integer",
          minimum: 0,
          maximum: 25,
          description: "Max recent visible messages from this person to include (default 12).",
        },
      },
      required: ["personRef"],
      additionalProperties: false,
    },
  },
  {
    name: "memory_query_by_date",
    description:
      "Read-only timeline & memory lookup for a specific date or time window (Shanghai UTC+8). " +
      "Use when asked what happened this morning, yesterday, or on a specific date. " +
      "timeSpec MUST be a non-empty structured object (ISO date, year/month/day, relative unit/offset, or startMs/endMs; never a natural-language string).",
    inputSchema: {
      type: "object",
      properties: {
        timeSpec: TIME_SPEC_SCHEMA,
        personRef: {
          type: "string",
          description: "Optional QQ or nickname to filter messages/memories to one visible person.",
        },
        budget: {
          type: "integer",
          minimum: 10,
          maximum: 28,
          description: "Max sampled timeline lines (default 20).",
        },
        limit: {
          type: "integer",
          minimum: 10,
          maximum: 28,
          description: "Alias for budget.",
        },
        maxLogId: { type: "integer", minimum: 0 },
        snapshotMaxLogId: {
          type: "integer",
          minimum: 0,
          description: "Stable upper-bound log ID snapshot from previous page (alias for maxLogId).",
        },
        afterCreatedAt: {
          type: "integer",
          minimum: 0,
          description: "Composite pagination cursor timestamp (ms) from previous coverage.nextAfterCreatedAt.",
        },
        afterLogId: {
          type: "integer",
          minimum: 0,
          description: "Composite pagination cursor log ID paired with afterCreatedAt from previous coverage.nextAfterLogId.",
        },
      },
      required: ["timeSpec"],
      additionalProperties: false,
    },
  },
  {
    name: "memory_query_event",
    description:
      "Read-only full-text & structured event/date lookup across visible memories, episodes, and chat logs. " +
      "Use for questions like 'when is X's exam', 'was the meetup rescheduled', or topic/event searches.",
    inputSchema: {
      type: "object",
      properties: {
        topicTerms: {
          type: "array",
          items: { type: "string" },
          description: "Topic keywords/synonyms (e.g. ['考试', '考', '流体力学']).",
        },
        personRef: {
          type: "string",
          description: "Optional QQ or nickname of the person involved.",
        },
        timeSpec: TIME_SPEC_SCHEMA,
        includeHistory: {
          type: "boolean",
          description: "Include revision history on updated memories (default true).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 30,
          description: "Max results per section (default 15).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_query_evidence",
    description:
      "Read-only lookup of specific live authorized chat log IDs or memory IDs returned by prior memory queries.",
    inputSchema: {
      type: "object",
      properties: {
        logIds: {
          type: "array",
          items: { type: "integer" },
          description: "Up to 20 chat_log IDs to inspect.",
        },
        memoryIds: {
          type: "array",
          items: { type: "integer" },
          description: "Up to 20 memory IDs to inspect.",
        },
      },
      additionalProperties: false,
    },
  },
]);

export const MEMORY_READONLY_TOOL_NAMES = new Set(MEMORY_READONLY_TOOLS.map(t => t.name));

export function toOpenAiMemoryFunctionTools() {
  return MEMORY_READONLY_TOOLS.map(t => ({
    type: "function",
    name: t.name,
    description: t.description,
    parameters: t.inputSchema,
    strict: false,
  }));
}
