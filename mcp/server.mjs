#!/usr/bin/env node
import { getMimicStatus, reviewMimicCandidate, rollbackMimicStyle, rollbackPersonaFile, writeMimicStyleDelta } from "../shared/mimic.mjs";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { DEFAULT_CHIME_KEYWORDS, getDataDir, loadConfig, normalizeGroupChimeOverrides, resolveModelId, saveConfig, resolveOneBotConnection } from "../shared/config.mjs";
import { syncCatWorkspace, getCatWorkspaceMountStatus } from "../shared/workspace.mjs";
import {
  FACT_TIERS,
  buildMemoryAssoc,
  clearChatLogs,
  editWikiSource,
  clearRecallLogs,
  clearTokenUsage,
  deleteChatImpression,
  deleteRelation,
  deleteUserProfile,
  forgetPerson,
  getDailyDistillBatches,
  getMemoryEngineStats,
  getMemoryRelated,
  getPersonaNotes,
  getPersonaOverview,
  getPersonaPerson,
  getRecentChatLog,
  getTokenUsageStats,
  getUserChatMembershipMap,
  getUserProfile,
  listAllMemories,
  listChatImpressions,
  listChatSessions,
  listNoMemoryUsers,
  listRecallLogs,
  listRelations,
  listUserProfiles,
  nudgeAffinity,
  previewMemoryAssoc,
  promoteMemoryTier,
  resetPersonPrivateMemory,
  restoreMemory,
  saveChatImpression,
  saveMemory,
  savePersonaPerson,
  saveRelation,
  saveUserProfile,
  searchMemories,
  searchMemoriesHybrid,
  listMemories,
  setAffinity,
  setNoMemoryUser,
  supersedeMemory,
  updateMemoryContent,
  updateRelation,
  discardPendingAffinity,
} from "../shared/memory.mjs";
import { runMemoryMaintenanceCycle } from "../shared/memory-distiller.mjs";
import {
  buildImageSegment,
  buildMessageSegments,
  callOneBotApi,
  getLoginInfo,
  sendGroupMsg,
  sendPoke,
  sendPrivateMsg,
  setGroupBan,
  setGroupCard,
  setGroupKick,
  setGroupSpecialTitle,
} from "../shared/onebot.mjs";
import { sendFormattedQQMessage } from "../shared/outbound.mjs";
import { deleteUserPersona, getPersona, listPersonas, saveUserPersona, sanitizePersonaId } from "../shared/personas.mjs";
import { autoConfigureSnowLuma, inspectSnowLuma, startSnowLuma, stopSnowLuma } from "../shared/snowluma.mjs";
import { hasExactStickerCodeword, listStickers, pickStickerByTag, summarizeCustomStickerTags } from "../shared/stickers.mjs";
import { blockUser, listBlockedUsers, unblockUser } from "../shared/safety-guard.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(__dirname, "..", "app");
const APP_URI = "ui://hepcat-bot/panel.html";
const APP_MIME = "text/html;profile=mcp-app";
const IS_CHAT_READONLY_MODE = process.argv.includes("--mode=chat") || process.env.HEPCAT_MCP_MODE === "chat";
// This mode is set by the panel bridge only when its existing authentication
// is enabled. Tool arguments do not confer management privileges.
const CAN_ADMIN_GROUPS = !IS_CHAT_READONLY_MODE && process.env.HEPCAT_MCP_MODE === "authenticated-panel"
  && Boolean(process.env.HEPCAT_WEB_TOKEN?.trim());
// An ACP tool invocation has no authenticated human or room binding. The
// gateway supplies verified social context. A caller-provided QQ, chat key
// or requested scope cannot make it safe to read someone's archive here.
const CHAT_READONLY_TOOLS = new Set(["qq_sticker_list"]);

const SERVER_INFO = {
  name: IS_CHAT_READONLY_MODE ? "hepcat-bot_chat" : "hepcat-bot_hepcat",
  version: "1.0.0",
};

const APP_PANE_META = {
  ui: { resourceUri: APP_URI },
  "com.google.antigravity/ui": {
    entrypoints: [
      { type: "global", title: "Hepcat Bot" },
      { type: "aux_pane", title: "Hepcat Bot" },
    ],
  },
};

const APP_CALLABLE_META = {
  ui: { visibility: ["model", "app"] },
};

const TOOLS = [
  {
    name: "qq_open_panel",
    title: "Hepcat Bot",
    description: "Open the interactive Hepcat Bot control panel (status, personas, memory, stickers, SnowLuma auto-config).",
    inputSchema: { type: "object", properties: {} },
    _meta: APP_PANE_META,
  },
  {
    name: "qq_get_status",
    description: "Check Hepcat Bot configuration, active persona, SnowLuma status, and active chat sessions.",
    inputSchema: { type: "object", properties: {
      summaryOnly: { type: "boolean", description: "Omit detailed memory and profile lists. Default false." },
      includeAvatars: { type: "boolean" },
      includeObsoleteMemories: { type: "boolean" },
    } },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_token_usage",
    description: "Query or clear per-group/per-chat LLM token usage analytics (24h trend, silent ratio, cache hit rate, per-chat breakdown).",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["stats", "clear"], description: "stats (default) or clear." },
        rangeHours: { type: "number", description: "Time window in hours (24, 168, 720, or 0 for all time)." },
        chatKey: { type: "string", description: "Optional chat key filter (e.g. group:123456 or private:123456)." },
      },
    },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_send_message",
    description: "Send a QQ message (private or group) through SnowLuma OneBot v11. Supports '|||' splitting and :表情名: / <sticker:tag>.",
    inputSchema: {
      type: "object",
      properties: {
        targetType: { type: "string", enum: ["private", "group"] },
        targetId: { type: "string" },
        text: { type: "string" },
        replyToMessageId: { type: "string" },
        atUserId: { type: "string" },
      },
      required: ["targetType", "targetId", "text"],
    },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_persona_list",
    description: "List all available QQ Bot persona cards (built-in and user custom) and show the active persona.",
    inputSchema: { type: "object", properties: {} },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_persona_save",
    description: "Create or update a user persona card (.md) and optionally set it as the active persona.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        name: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        body: { type: "string" },
        activate: { type: "boolean" },
      },
      required: ["id", "body"],
    },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_persona_delete",
    description: "Delete a user persona card. If it was the active persona, another card (or an empty persona) becomes active.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
      },
      required: ["id"],
    },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_memory_update",
    description: "Edit the text of an existing memory by ID and re-embed it for semantic search.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "integer" },
        content: { type: "string" },
        qq: { type: "string", description: "Person whose Wiki source is being corrected." },
        expectedRevision: { type: "string", description: "Current Wiki source revision, required with qq." },
      },
      required: ["id", "content"],
    },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_snowluma_status",
    description: "Inspect SnowLuma installation, WebUI status, onebot*.json configs, and OneBot login info.",
    inputSchema: { type: "object", properties: {} },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_snowluma_autoconfig",
    description: "Safely auto-configure SnowLuma onebot.json (or onebot_<qq>.json) with backup.",
    inputSchema: {
      type: "object",
      properties: {
        botQQ: { type: "string" },
        httpPort: { type: "integer" },
        wsPort: { type: "integer" },
      },
    },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_snowluma_start",
    description: "Start SnowLuma detached in background (requires existing consent.json).",
    inputSchema: { type: "object", properties: {} },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_snowluma_stop",
    description: "Stop the running SnowLuma process.",
    inputSchema: { type: "object", properties: {} },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_group_list",
    description: "List joined QQ groups from OneBot (get_group_list) along with current groupWhitelist.",
    inputSchema: { type: "object", properties: {} },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_memory_save",
    description: "Save a durable fact or preference to the QQ Bot SQLite FTS5 memory store.",
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string" },
        subject: { type: "string" },
        content: { type: "string" },
        source: { type: "string", description: "Optional source. The management panel uses panel." },
        importance: { type: "integer", description: "1 (trivial) to 5 (critical), default 3." },
      },
      required: ["scope", "content"],
    },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_memory_search",
    description: "Search QQ Bot SQLite FTS5 memories within allowed scopes (forgetting-curve & importance weighted).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        allowedScopes: { type: "array", items: { type: "string" } },
        limit: { type: "integer" },
      },
    },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_memory_list",
    description: "List QQ Bot memories directly (newest first) with optional scope filter and pagination.",
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string", description: "Optional scope filter, e.g. global, group:123, private:456" },
        limit: { type: "integer", description: "Max items to return (default 30, max 100)" },
        offset: { type: "integer", description: "Pagination offset (default 0)" },
        includeObsolete: { type: "boolean" },
        excludeDiary: { type: "boolean" },
      },
    },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_memory_supersede",
    description: "Mark an outdated memory ID as obsolete (soft-delete, preserves history).",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "integer" },
        qq: { type: "string", description: "Person whose Wiki source is being corrected." },
        expectedRevision: { type: "string", description: "Current Wiki source revision, required with qq." },
      },
      required: ["id"],
    },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_memory_promote",
    description: "Change a memory's retention tier (0=永久, 3=重要180天, 2=一般90天, 5=小事30天, 1=琐碎14天, 4=短暂3天).",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "integer" },
        tier: { type: "integer" },
      },
      required: ["id"],
    },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_memory_no_memory",
    description: "Toggle 'do not remember' privacy flag for a QQ user.",
    inputSchema: {
      type: "object",
      properties: {
        userId: { type: "string" },
        enabled: { type: "boolean" },
      },
      required: ["userId", "enabled"],
    },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_profile_get",
    description: "Get a user's mini-dossier profile (nickname, impression, relationship).",
    inputSchema: {
      type: "object",
      properties: { userId: { type: "string" } },
      required: ["userId"],
    },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_profile_save",
    description: "Create or update a user's mini-dossier profile (impression, relationship). Set overwrite=true to also clear fields with empty strings.",
    inputSchema: {
      type: "object",
      properties: {
        userId: { type: "string" },
        nickname: { type: "string" },
        impression: { type: "string" },
        relationship: { type: "string" },
        overwrite: { type: "boolean" },
        delete: { type: "boolean" },
      },
      required: ["userId"],
    },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_sticker_list",
    description: "List collected stickers, optionally filtered by tag or note.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "integer" },
        offset: { type: "integer" },
        includePreview: { type: "boolean" },
      },
    },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_sticker_send",
    description: "Send a sticker by tag or explicit URL to a QQ private/group chat.",
    inputSchema: {
      type: "object",
      properties: {
        targetType: { type: "string", enum: ["private", "group"] },
        targetId: { type: "string" },
        tag: { type: "string" },
        url: { type: "string" },
      },
      required: ["targetType", "targetId"],
    },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_poke",
    description: "Send a QQ poke (戳一戳) to a user in private or group chat.",
    inputSchema: {
      type: "object",
      properties: {
        userId: { type: "string" },
        groupId: { type: "string" },
      },
      required: ["userId"],
    },
  },
  {
    name: "qq_group_admin",
    description: "Execute a group admin action (ban, card, title, kick). Requires an authenticated management channel and groupAdminEnabled.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["ban", "card", "title", "kick"] },
        groupId: { type: "string" },
        userId: { type: "string" },
        durationSec: { type: "integer" },
        value: { type: "string" },
      },
      required: ["action", "groupId", "userId"],
    },
  },
  {
    name: "qq_chat_history",
    description: "Read or clear local QQ chat log messages for a chatKey ('group:<id>' or 'private:<id>'). Set action='clear' (with optional chatKey; omit chatKey to clear all).",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "clear"] },
        chatKey: { type: "string" },
        limit: { type: "integer" },
      },
    },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_config_update",
    description: "Update QQ Bot runtime settings (paused, dryRun, ownerQQ, botName, activePersona, splitReplies, allowedGroups, stickers, proactive, groupAdminEnabled, etc.).",
    inputSchema: {
      type: "object",
      properties: {
        paused: { type: "boolean" },
        dryRun: { type: "boolean" },
        ownerQQ: { type: "string" },
        botName: { type: "string" },
        mimicUserQQ: {type:"string",description:"Optional target for reviewed style proposals."},
        mimicStyleEnabled: {type:"boolean"},
        mimicYieldSeconds: {type:"integer",minimum:0,maximum:600},
        modelFamily: { type: "string" },
        thinkingLevel: { type: "string", enum: ["low", "medium", "high", "xhigh"] },
        activePersona: { type: "string" },
        splitReplies: { type: "boolean" },
        allowedGroups: { type: "array", items: { type: "string" } },
        allowAllGroups: { type: "boolean" },
        allowPrivateNonOwner: { type: "boolean" },
        requireMentionInGroup: { type: "boolean" },
        groupDebounceMs: { type: "integer" },
        privateDebounceMs: { type: "integer" },
        smartDebounceEnabled: { type: "boolean" },
        smartDebounceIncompleteMs: { type: "integer" },
        smartDebounceMaxWaitMs: { type: "integer" },
        groupChimeInProbability: { type: "integer" },
        groupChimeCooldownMin: { type: "integer", description: "Default per-group chime-in cooldown in minutes (0-120, 0=no cooldown)." },
        groupChimeMaxPerHour: { type: "integer", description: "Default per-group max chime-ins per hour (0-60, 0=unlimited)." },
        groupChimeOverrides: { type: "object", description: "Per-group chime-in overrides keyed by groupId: { [groupId]: { maxPerHour?, cooldownMin?, probability? } }." },
        groupFollowUpReplies: { type: "integer", description: "0-10 follow-up replies after wake-up in a group without requiring another @mention." },
        ignoredBotIds: { type: "array", items: { type: "string" }, description: "QQ IDs of other bots to ignore at 0-token in group chats." },
        chimeKeywords: { type: "string", description: "Comma-separated interest keywords that boost group chime-in probability (empty string disables keyword boost)." },
        workingMemoryTurns: { type: "integer", minimum:0, maximum:256, description:"ACP compact replay window on session creation, in dialogue turns." },
        episodicMemoryEnabled: { type: "boolean", description:"Keep incremental local episode summaries across turns." },
        firstTurnRecentContextLines: { type: "integer", description: "0-40 preceding chat lines injected as [RECENT] on the first turn of a new session." },
        maxRecentContextLines: { type: "integer", description: "0-20 preceding chat lines injected as [RECENT]." },
        maxGroupBatchItems: { type: "integer", description: "1-20 max group messages merged per batch." },
        maxMsgChars: { type: "integer", description: "40-1000 max chars for casual group messages." },
        maxDirectMsgChars: { type: "integer", description: "80-2000 max chars for private or directly addressed messages." },
        maxMemoriesPerTurn: { type: "integer", description: "0-10 max pre-fetched memories injected per turn." },
        groupAdminEnabled: { type: "boolean" },
        stickerSendProbability: { type: "integer", description: "0-100 probability percentage for sending stickers." },
        customStickerPriority: { type: "integer", description: "0-100 probability percentage to prefer custom/stolen stickers over built-in stickers when both match." },
        proactiveEnabled: { type: "boolean" },
        proactiveIntervalMin: { type: "integer" },
        proactiveQuietStart: { type: "integer" },
        proactiveQuietEnd: { type: "integer" },
        memoryDistillEnabled: { type: "boolean" },
        memoryDistillMinMessages: { type: "integer" },
        memoryDistillIntervalMin: { type: "integer" },
        memoryDistillPresentOnly: { type: "boolean" },
        memoryDistillDailyBatches: { type: "integer" },
        memoryGroupImpressionEnabled: { type: "boolean" },
        memoryShortTermEnabled: { type: "boolean" },
        memoryShortTermHours: { type: "number" },
        memoryShortTermChars: { type: "integer" },
        memoryGroupPublicEnabled: { type: "boolean" },
        memoryTierGrowEnabled: { type: "boolean" },
        assocEnabled: { type: "boolean" },
        assocExtraSlots: { type: "integer" },
        assocHops: { type: "integer" },
        assocMinSim: { type: "number" },
        assocPerNode: { type: "integer" },
        assocHopDecay: { type: "number" },
        crossSessionEnabled: { type: "boolean" },
        crossSessionMaxChars: { type: "integer" },
        crossSessionMaxHours: { type: "integer" },
        memoryCompressEnabled: { type: "boolean" },
        memoryCompressAfterDays: { type: "integer" },
        affinityEnabled: { type: "boolean" },
        pokeCooldownSec: { type: "integer" },
        groupWelcomeEnabled: { type: "boolean" },
        welcomeCooldownSec: { type: "integer" },
        morningWeatherCity: { type: "string" },
        autoThinkingRouter: { type: "boolean" },
        catWorkspaceMountDismissed: { type: "boolean" },
        snowlumaConfigDir: { type: "string", description: "Custom SnowLuma root or config directory path (e.g. E:\\SnowLuma or E:\\SnowLuma\\config)." },
        onebotHttpUrl: { type: "string", description: "Manual OneBot v11 HTTP API URL (e.g. http://127.0.0.1:3000) for NapCat/LLOneBot/Lagrange/remote SnowLuma." },
        onebotHttpToken: { type: "string", description: "Manual OneBot v11 HTTP access token (pass '__CLEAR__' to clear)." },
        onebotWsUrl: { type: "string", description: "Manual OneBot v11 WebSocket URL (e.g. ws://127.0.0.1:3001)." },
        onebotWsToken: { type: "string", description: "Manual OneBot v11 WebSocket access token (pass '__CLEAR__' to clear)." },
        blockUserId: { type: "string" },
        blockReason: { type: "string" },
        unblockUserId: { type: "string" },
      },
    },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_memory_distill_now",
    description: "Run an immediate Aurabot-style background memory distillation pass.",
    inputSchema: { type: "object", properties: { force: { type: "boolean" } } },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_memory_relation_save",
    description: "Add or update a person-to-person relation tuple.",
    inputSchema: {
      type: "object",
      properties: {
        chatKey: { type: "string" },
        subjName: { type: "string" },
        subjQQ: { type: "string" },
        pred: { type: "string" },
        objName: { type: "string" },
        objQQ: { type: "string" },
        speakerQQ: { type: "string" },
        quote: { type: "string" },
      },
      required: ["subjName", "pred", "objName"],
    },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_memory_relation_delete",
    description: "Delete a relation tuple by id.",
    inputSchema: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_memory_impression_save",
    description: "Save or update a group/private chat impression.",
    inputSchema: {
      type: "object",
      properties: {
        chatKey: { type: "string" },
        vibe: { type: "string" },
        topics: { type: "string" },
        impression: { type: "string" },
        shortTerm: { type: "string" },
        overwrite: { type: "boolean" },
      },
      required: ["chatKey"],
    },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_memory_impression_delete",
    description: "Delete a group/private chat impression.",
    inputSchema: { type: "object", properties: { chatKey: { type: "string" } }, required: ["chatKey"] },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_memory_restore",
    description: "Restore an obsolete memory back to active state.",
    inputSchema: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_memory_recalls",
    description: "List or clear memory recall debug logs.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "clear"] },
        limit: { type: "integer" },
      },
    },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_memory_assoc_preview",
    description: "Preview 1-2 hop vector association recall, or rebuild the memory_assoc graph.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["preview", "rebuild"] },
        query: { type: "string" },
        allowedScopes: { type: "array", items: { type: "string" } },
        limit: { type: "integer" },
        hops: { type: "integer" },
      },
    },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_memory_affinity",
    description: "Nudge or set a user's affinity score (-100..+100).",
    inputSchema: {
      type: "object",
      properties: {
        userId: { type: "string" },
        delta: { type: "number" },
        score: { type: "number" },
        reason: { type: "string" },
      },
      required: ["userId"],
    },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_memory_maintain",
    description: "Archive expired memories locally and optionally compress or merge older memories.",
    inputSchema: { type: "object", properties: { force: { type: "boolean" } } },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_memory_compile_wiki",
    description: "Synthesize objective fact Wiki cards for active people (or a specific userId) from their fragmented memories.",
    inputSchema: {
      type: "object",
      properties: {
        userId: { type: "string" },
        force: { type: "boolean" },
        maxPeople: { type: "integer" },
      },
    },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_mimic_evolve",
    description: "Generate a review-only style or card draft, review a specific draft, or manage approved revisions.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["evolve","save","clear","card_evolve","card_rollback","delta_rollback","approve","reject"] },
        kind: { type:"string",enum:["delta","card"] },
        candidateId: { type:"string" },
        force: { type: "boolean" },
        text: { type: "string" },
      },
    },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_persona_wall_overview",
    description: "List all known people for the Aurabot-style Persona Wall with affinity, tags, groups, activity, and counts.",
    inputSchema: {
      type: "object",
      properties: {
        includeAvatars: { type: "boolean" },
        groupNames: { type: "object" },
      },
    },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_persona_wall_person",
    description: "Get full Persona Wall detail for a specific user QQ.",
    inputSchema: {
      type: "object",
      properties: {
        qq: { type: "string" },
        notesLimit: { type: "integer" },
        groupNames: { type: "object" },
      },
      required: ["qq"],
    },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_persona_wall_notes",
    description: "Load more paginated memories about a person in the Persona Wall.",
    inputSchema: {
      type: "object",
      properties: {
        qq: { type: "string" },
        limit: { type: "integer" },
        offset: { type: "integer" },
      },
      required: ["qq"],
    },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_persona_wall_save",
    description: "Save impression fields and tags for a person in the Persona Wall.",
    inputSchema: {
      type: "object",
      properties: {
        qq: { type: "string" },
        nickname: { type: "string" },
        alias: { type: "string" },
        relationship: { type: "string" },
        style: { type: "string" },
        persona: { type: "string" },
        handle: { type: "string" },
        birthday: { type: "string" },
        impression: { type: "string" },
        text: { type: "string" },
        isAutomated: { type: "boolean" },
        tags: { type: "array", items: { type: "string" } },
      },
      required: ["qq"],
    },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_persona_wall_delete",
    description: "Delete a person profile and archive all memories/relations about them.",
    inputSchema: { type: "object", properties: { qq: { type: "string" } }, required: ["qq"] },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_persona_wall_reset",
    description: "Clear a person's memories and reset their private chat session.",
    inputSchema: { type: "object", properties: { qq: { type: "string" } }, required: ["qq"] },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_memory_relation_update",
    description: "Update an existing person-to-person relation tuple.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "integer" },
        subjName: { type: "string" },
        pred: { type: "string" },
        objName: { type: "string" },
        subjQQ: { type: "string" },
        objQQ: { type: "string" },
        quote: { type: "string" },
      },
      required: ["id", "subjName", "pred", "objName"],
    },
    _meta: APP_CALLABLE_META,
  },
  {
    name: "qq_memory_related",
    description: "List memories related to a specific memory id.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "integer" },
        limit: { type: "integer" },
      },
      required: ["id"],
    },
    _meta: APP_CALLABLE_META,
  },
];

function buildSelfContainedPanelHtml() {
  const htmlPath = path.join(APP_DIR, "panel.html");
  const sdkPath = path.join(APP_DIR, "ext-apps.mjs");
  let html = fs.readFileSync(htmlPath, "utf8");
  let sdk = fs.readFileSync(sdkPath, "utf8");

  sdk = sdk.replace(/\/\/# sourceMappingURL=.*$/m, "").trim();
  const exportMatch = sdk.match(/export\s*\{([\s\S]*?)\};?\s*$/);
  if (!exportMatch) {
    throw new Error("Could not locate export block in ext-apps.mjs");
  }
  const mappings = exportMatch[1]
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const m = part.match(/^(\S+)\s+as\s+(\S+)$/);
      return m ? `${m[2]}: ${m[1]}` : `${part}: ${part}`;
    });
  const body = sdk.slice(0, exportMatch.index);
  const inlineSdk = `const __extApps = (() => {\n${body}\nreturn { ${mappings.join(", ")} };\n})();\nconst { App, applyDocumentTheme, applyHostStyleVariables } = __extApps;`;
  const safeInlineSdk = inlineSdk.replace(/<\/script/gi, "<\\/script");

  const importPattern = /import\s*\{[\s\S]*?\}\s*from\s*['"]ext-apps-inline['"];?/;
  if (!importPattern.test(html)) {
    throw new Error("Could not locate ext-apps-inline import in panel.html");
  }
  html = html.replace(importPattern, () => safeInlineSdk);
  return html;
}

function checkTargetAllowed(cfg, targetType, targetId) {
  if (cfg.paused) return { ok: false, reason: "Bot is paused." };
  if (!/^\d{5,15}$/.test(targetId)) return { ok: false, reason: "Invalid target." };
  if (targetType === "group") {
    if (!cfg.allowAllGroups && !cfg.allowedGroups.includes(targetId)) {
      return { ok: false, reason: `Group ${targetId} is not in allowedGroups.` };
    }
    return { ok: true };
  }
  if (targetType === "private") {
    const isOwner = Boolean(cfg.ownerQQ && targetId === cfg.ownerQQ);
    if (!isOwner && !cfg.allowPrivateNonOwner) {
      return { ok: false, reason: `Private target ${targetId} is blocked (not ownerQQ and allowPrivateNonOwner=false).` };
    }
    return { ok: true };
  }
  throw new Error(`Invalid targetType: ${targetType}`);
}

async function sendSegmentsToTarget(conn, targetType, targetId, segments) {
  return targetType === "group"
    ? sendGroupMsg(conn, targetId, segments)
    : sendPrivateMsg(conn, targetId, segments);
}

const AVATAR_CACHE_TTL_MS = 7 * 24 * 3600 * 1000;
const avatarMemCache = new Map(); // qq -> { dataUri, at }

async function fetchAvatarDataUri(qq) {
  const cleanQQ = String(qq || "").trim();
  if (!/^\d{5,15}$/.test(cleanQQ)) return "";
  const now = Date.now();
  const mem = avatarMemCache.get(cleanQQ);
  if (mem && now - mem.at < AVATAR_CACHE_TTL_MS) return mem.dataUri;

  const dir = path.join(getDataDir(), "avatars");
  const filePath = path.join(dir, `${cleanQQ}.jpg`);
  try {
    if (fs.existsSync(filePath)) {
      const stat = fs.statSync(filePath);
      if (stat.size > 100 && now - stat.mtimeMs < AVATAR_CACHE_TTL_MS) {
        const b64 = fs.readFileSync(filePath).toString("base64");
        const dataUri = `data:image/jpeg;base64,${b64}`;
        avatarMemCache.set(cleanQQ, { dataUri, at: now });
        return dataUri;
      }
    }
  } catch {}

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3000);
  try {
    const res = await fetch(`https://q1.qlogo.cn/g?b=qq&nk=${cleanQQ}&s=100`, { signal: ctrl.signal });
    if (!res.ok) return "";
    const arrBuf = await res.arrayBuffer();
    if (arrBuf.byteLength < 100 || arrBuf.byteLength > 200 * 1024) return "";
    const buf = Buffer.from(arrBuf);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, buf);
    const ct = (res.headers.get("content-type") || "image/jpeg").split(";")[0].trim();
    const dataUri = `data:${ct};base64,${buf.toString("base64")}`;
    avatarMemCache.set(cleanQQ, { dataUri, at: now });
    return dataUri;
  } catch {
    return "";
  } finally {
    clearTimeout(timer);
  }
}

async function buildAvatarMap(qqList = []) {
  const unique = [...new Set(qqList.map((q) => String(q || "").trim()).filter((q) => /^\d{5,15}$/.test(q)))].slice(0, 60);
  const out = {};
  const batchSize = 6;
  for (let i = 0; i < unique.length; i += batchSize) {
    const slice = unique.slice(i, i + batchSize);
    const results = await Promise.all(slice.map(async (qq) => [qq, await fetchAvatarDataUri(qq)]));
    for (const [qq, uri] of results) {
      if (uri) out[qq] = uri;
    }
  }
  return out;
}

async function fetchGroupAvatarDataUri(gid) {
  const cleanGid = String(gid || "").trim();
  if (!/^\d{5,15}$/.test(cleanGid)) return "";
  const cacheKey = `group:${cleanGid}`;
  const now = Date.now();
  const mem = avatarMemCache.get(cacheKey);
  if (mem && now - mem.at < AVATAR_CACHE_TTL_MS) return mem.dataUri;

  const dir = path.join(getDataDir(), "avatars");
  const filePath = path.join(dir, `group_${cleanGid}.jpg`);
  try {
    if (fs.existsSync(filePath)) {
      const stat = fs.statSync(filePath);
      if (stat.size > 100 && now - stat.mtimeMs < AVATAR_CACHE_TTL_MS) {
        const b64 = fs.readFileSync(filePath).toString("base64");
        const dataUri = `data:image/jpeg;base64,${b64}`;
        avatarMemCache.set(cacheKey, { dataUri, at: now });
        return dataUri;
      }
    }
  } catch {}

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3000);
  try {
    const res = await fetch(`https://p.qlogo.cn/gh/${cleanGid}/${cleanGid}/100/`, { signal: ctrl.signal });
    if (!res.ok) return "";
    const arrBuf = await res.arrayBuffer();
    if (arrBuf.byteLength < 100 || arrBuf.byteLength > 200 * 1024) return "";
    const buf = Buffer.from(arrBuf);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, buf);
    const ct = (res.headers.get("content-type") || "image/jpeg").split(";")[0].trim();
    const dataUri = `data:${ct};base64,${buf.toString("base64")}`;
    avatarMemCache.set(cacheKey, { dataUri, at: now });
    return dataUri;
  } catch {
    return "";
  } finally {
    clearTimeout(timer);
  }
}

async function buildGroupMetaMap(conn, groupIds = [], { includeAvatars = true } = {}) {
  const nameMap = new Map();
  try {
    const list = await callOneBotApi(conn, "get_group_list", {}, 4000);
    if (Array.isArray(list)) {
      for (const g of list) {
        const id = String(g?.group_id || "").trim();
        const name = String(g?.group_name || "").trim();
        if (id && name) nameMap.set(id, name);
      }
    }
  } catch {}

  const unique = [...new Set(groupIds.map((g) => String(g || "").trim()).filter((g) => /^\d{5,15}$/.test(g)))].slice(0, 40);
  const out = {};
  if (!includeAvatars) {
    for (const gid of unique) {
      out[gid] = { name: nameMap.get(gid) || "", avatar: "" };
    }
    return out;
  }
  const batchSize = 6;
  for (let i = 0; i < unique.length; i += batchSize) {
    const slice = unique.slice(i, i + batchSize);
    const results = await Promise.all(slice.map(async (gid) => [gid, await fetchGroupAvatarDataUri(gid)]));
    for (const [gid, avatar] of results) {
      out[gid] = { name: nameMap.get(gid) || "", avatar: avatar || "" };
    }
  }
  return out;
}

async function collectStatusSnapshot({ includeAvatars = true, includeObsoleteMemories = false, summaryOnly = false } = {}) {
  const cfg = loadConfig();
  const conn = resolveOneBotConnection(cfg);
  let login = null;
  let onebotError = null;
  try {
    login = await getLoginInfo(conn);
  } catch (err) {
    onebotError = err?.message || String(err);
  }
  const snowluma = await inspectSnowLuma(cfg);
  if (!login && snowluma?.login) {
    login = snowluma.login;
  }
  const personas = listPersonas();
  const active = getPersona(cfg.activePersona || "default");

  const profiles = summaryOnly ? [] : listUserProfiles(0);
  const memories = summaryOnly ? [] : listAllMemories(0, Boolean(includeObsoleteMemories));
  const memoryStats = getMemoryEngineStats();
  const memoryCount = Number(memoryStats?.active ?? memories.filter((m) => Number(m.obsolete || 0) === 0).length);
  const recallLogs = summaryOnly ? [] : listRecallLogs(30);
  const noMemoryUsers = listNoMemoryUsers();
  const allSessions = listChatSessions();
  const activeSessionCount = allSessions.filter(s => String(s.conversation_id || "").trim()).length;
  const sessions = allSessions.slice(0, 50);
  const rawBlocked = listBlockedUsers();
  const blockedMemberships = getUserChatMembershipMap(rawBlocked.map((u) => u.userId));
  const blockedUsers = rawBlocked.map((u) => {
    const m = blockedMemberships.get(String(u.userId)) || { chatKeys: [], nickname: "" };
    return { ...u, nickname: m.nickname || "", chatKeys: m.chatKeys };
  });
  const qqSet = [];
  const groupSet = [];
  if (cfg.ownerQQ) qqSet.push(cfg.ownerQQ);
  if (cfg.botQQ) qqSet.push(cfg.botQQ);
  if (login?.user_id) qqSet.push(login.user_id);
  for (const gid of (cfg.allowedGroups || [])) groupSet.push(gid);
  for (const s of sessions) {
    const ck = String(s?.chat_key || "");
    if (ck.startsWith("group:")) groupSet.push(ck.slice(6));
    else {
      const pm = ck.match(/^private:(\d{5,15})(?::|$)/);
      if (pm) qqSet.push(pm[1]);
    }
  }
  for (const b of blockedUsers) {
    if (b?.userId) qqSet.push(b.userId);
    for (const ck of (b?.chatKeys || [])) {
      if (String(ck).startsWith("group:")) groupSet.push(String(ck).slice(6));
    }
  }
  for (const p of profiles) {
    if (p?.user_id) qqSet.push(p.user_id);
    for (const ck of (p?.chatKeys || [])) {
      if (String(ck).startsWith("group:")) groupSet.push(String(ck).slice(6));
    }
  }
  for (const u of noMemoryUsers) {
    if (u?.user_id) qqSet.push(u.user_id);
    for (const ck of (u?.chatKeys || [])) {
      if (String(ck).startsWith("group:")) groupSet.push(String(ck).slice(6));
    }
  }
  for (const m of memories) {
    if (m?.about_qq) qqSet.push(m.about_qq);
    const ms = String(m?.scope || "").match(/^(?:private|user):(\d{5,15})$/);
    if (ms) qqSet.push(ms[1]);
    const mg = String(m?.scope || "").match(/^group:(\d{5,15})$/);
    if (mg) groupSet.push(mg[1]);
  }
  const [avatars, groupMeta] = await Promise.all([
    includeAvatars ? buildAvatarMap(qqSet) : Promise.resolve({}),
    buildGroupMetaMap(conn, groupSet, { includeAvatars }),
  ]);

  const accountMismatch = Boolean(
    cfg.botQQ && login?.user_id && String(login.user_id).trim() !== String(cfg.botQQ).trim(),
  );

  return {
    ok: true,
    onebotConnected: Boolean(login),
    accountMismatch,
    login,
    onebotError,
    httpUrl: conn.httpUrl,
    wsUrl: conn.wsUrl,
    snowluma,
    personas,
    activePersona: active?.id || "default",
    catWorkspace: getCatWorkspaceMountStatus(cfg),
    config: {
      paused: Boolean(cfg.paused),
      dryRun: Boolean(cfg.dryRun),
      botQQ: cfg.botQQ || "",
      ownerQQ: cfg.ownerQQ,
      botName: cfg.botName,
      mimicUserQQ: String(cfg.mimicUserQQ || ""),
      mimicStyleEnabled: cfg.mimicStyleEnabled !== false,
      mimicYieldSeconds: Number(cfg.mimicYieldSeconds ?? 60),
      mimicState: getMimicStatus(cfg),
      modelFamily: cfg.modelFamily || "gemini-helium",
      thinkingLevel: cfg.thinkingLevel || "low",
      resolvedModelId: resolveModelId(cfg),
      activePersona: active?.id || "default",
      splitReplies: cfg.splitReplies !== false,
      allowedGroups: cfg.allowedGroups,
      allowAllGroups: cfg.allowAllGroups,
      allowPrivateNonOwner: cfg.allowPrivateNonOwner,
      requireMentionInGroup: cfg.requireMentionInGroup,
      groupChimeInProbability: Number.isFinite(Number(cfg.groupChimeInProbability)) ? Math.max(0, Math.min(100, Number(cfg.groupChimeInProbability))) : 0,
      groupChimeCooldownMin: Number.isFinite(Number(cfg.groupChimeCooldownMin)) ? Math.max(0, Math.min(120, Math.round(Number(cfg.groupChimeCooldownMin)))) : 10,
      groupChimeMaxPerHour: Number.isFinite(Number(cfg.groupChimeMaxPerHour)) ? Math.max(0, Math.min(60, Math.round(Number(cfg.groupChimeMaxPerHour)))) : 4,
      groupChimeOverrides: normalizeGroupChimeOverrides(cfg.groupChimeOverrides),
      groupFollowUpReplies: Number.isFinite(Number(cfg.groupFollowUpReplies)) ? Math.max(0, Math.min(10, Math.round(Number(cfg.groupFollowUpReplies)))) : 0,
      ignoredBotIds: Array.isArray(cfg.ignoredBotIds) ? cfg.ignoredBotIds.map(String).filter(Boolean) : [],
      chimeKeywords: typeof cfg.chimeKeywords === "string" ? cfg.chimeKeywords : DEFAULT_CHIME_KEYWORDS,
      defaultChimeKeywords: DEFAULT_CHIME_KEYWORDS,
      workingMemoryTurns: Math.max(0,Math.min(256,Math.round(Number(cfg.workingMemoryTurns ?? 10) || 0))),
      episodicMemoryEnabled: cfg.episodicMemoryEnabled !== false,
      firstTurnRecentContextLines: Number.isFinite(Number(cfg.firstTurnRecentContextLines)) ? Math.max(0, Math.min(40, Math.round(Number(cfg.firstTurnRecentContextLines)))) : 20,
      maxRecentContextLines: Number.isFinite(Number(cfg.maxRecentContextLines)) ? Math.max(0, Math.min(20, Math.round(Number(cfg.maxRecentContextLines)))) : 5,
      maxGroupBatchItems: Number.isFinite(Number(cfg.maxGroupBatchItems)) ? Math.max(1, Math.min(20, Math.round(Number(cfg.maxGroupBatchItems)))) : 6,
      maxMsgChars: Number.isFinite(Number(cfg.maxMsgChars)) ? Math.max(40, Math.min(1000, Math.round(Number(cfg.maxMsgChars)))) : 120,
      maxDirectMsgChars: Number.isFinite(Number(cfg.maxDirectMsgChars)) ? Math.max(80, Math.min(2000, Math.round(Number(cfg.maxDirectMsgChars)))) : 400,
      maxMemoriesPerTurn: Number.isFinite(Number(cfg.maxMemoriesPerTurn)) ? Math.max(0, Math.min(10, Math.round(Number(cfg.maxMemoriesPerTurn)))) : 3,
      groupDebounceMs: cfg.groupDebounceMs,
      privateDebounceMs: Number.isFinite(Number(cfg.privateDebounceMs)) ? Math.max(0, Math.min(30000, Math.round(Number(cfg.privateDebounceMs)))) : 5000,
      smartDebounceEnabled: cfg.smartDebounceEnabled !== false,
      smartDebounceIncompleteMs: Number.isFinite(Number(cfg.smartDebounceIncompleteMs)) ? Math.max(3000, Math.min(45000, Math.round(Number(cfg.smartDebounceIncompleteMs)))) : 15000,
      smartDebounceMaxWaitMs: Number.isFinite(Number(cfg.smartDebounceMaxWaitMs)) ? Math.max(5000, Math.min(120000, Math.round(Number(cfg.smartDebounceMaxWaitMs)))) : 50000,
      groupAdminEnabled: Boolean(cfg.groupAdminEnabled),
      stickerSendProbability: Number.isFinite(Number(cfg.stickerSendProbability)) ? Math.max(0, Math.min(100, Number(cfg.stickerSendProbability))) : 25,
      customStickerPriority: Number.isFinite(Number(cfg.customStickerPriority)) ? Math.max(0, Math.min(100, Number(cfg.customStickerPriority))) : 65,
      proactiveEnabled: Boolean(cfg.proactiveEnabled),
      proactiveIntervalMin: Number(cfg.proactiveIntervalMin) || 60,
      proactiveQuietStart: Number(cfg.proactiveQuietStart ?? 23),
      proactiveQuietEnd: Number(cfg.proactiveQuietEnd ?? 8),
      memoryDistillEnabled: cfg.memoryDistillEnabled !== false,
      memoryDistillMinMessages: Math.max(10, Math.min(400, Number(cfg.memoryDistillMinMessages ?? 200))),
      memoryDistillIntervalMin: Number(cfg.memoryDistillIntervalMin ?? 120),
      memoryDistillPresentOnly: Boolean(cfg.memoryDistillPresentOnly),
      memoryDistillDailyBatches: Number(cfg.memoryDistillDailyBatches ?? 30),
      memoryGroupImpressionEnabled: cfg.memoryGroupImpressionEnabled !== false,
      memoryShortTermEnabled: cfg.memoryShortTermEnabled !== false,
      memoryShortTermHours: Number(cfg.memoryShortTermHours ?? 2),
      memoryShortTermChars: Number(cfg.memoryShortTermChars ?? 150),
      memoryGroupPublicEnabled: cfg.memoryGroupPublicEnabled !== false,
      memoryTierGrowEnabled: cfg.memoryTierGrowEnabled !== false,
      assocEnabled: cfg.assocEnabled !== false,
      assocExtraSlots: Number.isFinite(Number(cfg.assocExtraSlots)) ? Math.max(0, Math.min(4, Math.round(Number(cfg.assocExtraSlots)))) : 2,
      assocHops: Number.isFinite(Number(cfg.assocHops)) ? Math.max(1, Math.min(2, Math.round(Number(cfg.assocHops)))) : 2,
      assocMinSim: Number.isFinite(Number(cfg.assocMinSim)) ? Math.max(0.25, Math.min(0.95, Number(cfg.assocMinSim))) : 0.45,
      assocPerNode: Number.isFinite(Number(cfg.assocPerNode)) ? Math.max(1, Math.min(8, Math.round(Number(cfg.assocPerNode)))) : 4,
      assocHopDecay: Number.isFinite(Number(cfg.assocHopDecay)) ? Math.max(0.1, Math.min(1, Number(cfg.assocHopDecay))) : 0.65,
      crossSessionEnabled: cfg.crossSessionEnabled !== false,
      crossSessionMaxChars: Number.isFinite(Number(cfg.crossSessionMaxChars)) ? Math.max(120, Math.min(1200, Math.round(Number(cfg.crossSessionMaxChars)))) : 400,
      crossSessionMaxHours: Number.isFinite(Number(cfg.crossSessionMaxHours)) ? Math.max(1, Math.min(72, Math.round(Number(cfg.crossSessionMaxHours)))) : 24,
      memoryCompressEnabled: Boolean(cfg.memoryCompressEnabled),
      memoryCompressAfterDays: Number.isFinite(Number(cfg.memoryCompressAfterDays)) ? Math.max(3, Math.min(365, Math.round(Number(cfg.memoryCompressAfterDays)))) : 14,
      affinityEnabled: cfg.affinityEnabled !== false,
      pokeCooldownSec: Number(cfg.pokeCooldownSec ?? 10),
      groupWelcomeEnabled: cfg.groupWelcomeEnabled !== false,
      welcomeCooldownSec: Number(cfg.welcomeCooldownSec ?? 5),
      morningWeatherCity: cfg.morningWeatherCity || "北京",
      autoThinkingRouter: cfg.autoThinkingRouter !== false,
      snowlumaConfigDir: cfg.snowlumaConfigDir || "",
      onebotHttpUrl: cfg.onebotHttpUrl || "",
      onebotWsUrl: cfg.onebotWsUrl || "",
      onebotHasHttpToken: Boolean(String(cfg.onebotHttpToken || "").trim()),
      onebotHasWsToken: Boolean(String(cfg.onebotWsToken || "").trim()),
    },
    sessions,
    activeSessionCount,
    stickersCount: listStickers("", 500).length,
    profiles,
    memories,
    ...(summaryOnly ? { summaryOnly: true } : {}),
    obsoleteIncluded: !summaryOnly && Boolean(includeObsoleteMemories),
    memoryCount,
    memoryStats,
    recallLogs,
    relations: summaryOnly ? [] : listRelations({ limit: 200 }),
    impressions: summaryOnly ? [] : listChatImpressions(100),
    distillDaily: getDailyDistillBatches(),
    noMemoryUsers,
    blockedUsers,
    avatars,
    groupMeta,
    factTiers: FACT_TIERS,
  };
}

// The panel may inspect the original sticker library. A chat only needs
// public names/labels and selection IDs, never private notes, paths, source
// rooms, links or previews. Search only the projected fields as well.
const PUBLIC_EMOTIONS=new Set("开心 高兴 快乐 欢呼 庆祝 大笑 笑 哈哈 偷笑 得意 可爱 喜欢 害羞 激动 感动 惊喜 惊讶 震惊 疑惑 问号 困惑 无语 尴尬 无奈 哭 委屈 难过 伤心 心疼 生气 愤怒 发怒 嫌弃 害怕 紧张 困 疲惫 摸鱼 拥抱 抱抱 安慰 加油 感谢 谢谢 抱歉 道歉 点赞 赞 支持 赞同 拒绝 收到 好的 打招呼 早安 晚安 再见 卖萌 搞笑 调侃 吃瓜".split(" "));
function chatStickers(query) {
  const needle=query.toLowerCase();
  const catalog=[];
  for (const s of listStickers("",500)) {
    if (s.source==="builtin") {
      const {id,name,emoji,tags}=s;
      catalog.push({id,name,emoji,tags});
      continue;
    }
    if (!/^(?:custom:\d+|[0-9a-f]{8})$/i.test(String(s.id || ""))) continue;
    const labels=[...new Set([s.category,...String(s.tags||"").split(/[\s,，、]+/)].filter(t=>PUBLIC_EMOTIONS.has(t)))];
    if (labels.length) catalog.push({id:s.id,name:labels[0],tags:labels.join(" ")});
  }
  return catalog.filter(s=>!needle || [s.id,s.name,s.emoji,s.tags].some(t=>t && String(t).toLowerCase().includes(needle)));
}

async function handleToolCall(name, args = {}) {
  if (IS_CHAT_READONLY_MODE && !CHAT_READONLY_TOOLS.has(name)) {
    throw new Error("Tool not permitted in read-only chat mode.");
  }
  if (name === "qq_open_panel" || name === "qq_get_status") {
    return await collectStatusSnapshot({
      includeAvatars: args.includeAvatars !== false,
      includeObsoleteMemories: Boolean(args.includeObsoleteMemories),
      summaryOnly: name === "qq_get_status" && args.summaryOnly === true,
    });
  }

  if (name === "qq_persona_list") {
    const cfg = loadConfig();
    return { ok: true, activePersona: cfg.activePersona || "default", personas: listPersonas() };
  }

  if (name === "qq_persona_save") {
    const saved = saveUserPersona({ id: args.id, name: args.name, tags: args.tags, body: args.body });
    if (args.activate) {
      saveConfig({ ...loadConfig(), activePersona: saved.id });
    }
    try { syncCatWorkspace(); } catch {}
    return { ok: true, persona: saved, activated: Boolean(args.activate) };
  }

  if (name === "qq_persona_delete") {
    const removed = deleteUserPersona(args.id);
    if (!removed.ok) return removed;
    const cfg = loadConfig();
    let activePersona = cfg.activePersona || "";
    if (activePersona && sanitizePersonaId(activePersona) === removed.id) {
      const remaining = listPersonas();
      activePersona = remaining.find((p) => p.id === "default")?.id || remaining[0]?.id || "";
      saveConfig({ ...cfg, activePersona });
    }
    try { syncCatWorkspace(); } catch {}
    return { ok: true, deleted: removed.id, activePersona, personas: listPersonas() };
  }

  if (name === "qq_snowluma_status") {
    return await inspectSnowLuma(loadConfig());
  }

  if (name === "qq_snowluma_autoconfig") {
    const cfg = loadConfig();
    const res = autoConfigureSnowLuma(cfg, { botQQ: args.botQQ, httpPort: args.httpPort, wsPort: args.wsPort });
    return { ...res, snowluma: await inspectSnowLuma(cfg) };
  }

  if (name === "qq_snowluma_start") {
    return await startSnowLuma(loadConfig());
  }

  if (name === "qq_snowluma_stop") {
    return await stopSnowLuma(loadConfig());
  }

  if (name === "qq_group_list") {
    const cfg = loadConfig();
    const conn = resolveOneBotConnection(cfg);
    try {
      const res = await callOneBotApi(conn, "get_group_list", {}, 8000);
      const groups = Array.isArray(res?.data) ? res.data : (Array.isArray(res) ? res : []);
      return {
        ok: true,
        groups: groups.map((g) => ({
          group_id: String(g.group_id || ""),
          group_name: String(g.group_name || ""),
          member_count: Number(g.member_count || 0),
          max_member_count: Number(g.max_member_count || 0),
        })),
        groupWhitelist: Array.isArray(cfg.allowedGroups) ? cfg.allowedGroups.map(String) : [],
        allowedGroups: Array.isArray(cfg.allowedGroups) ? cfg.allowedGroups.map(String) : [],
      };
    } catch (err) {
      return {
        ok: false,
        error: String(err?.message || err),
        groups: [],
        groupWhitelist: Array.isArray(cfg.allowedGroups) ? cfg.allowedGroups.map(String) : [],
        allowedGroups: Array.isArray(cfg.allowedGroups) ? cfg.allowedGroups.map(String) : [],
      };
    }
  }

  if (name === "qq_profile_get") {
    return { ok: true, profile: getUserProfile(args.userId) };
  }

  if (name === "qq_profile_save") {
    if (args.delete) {
      return deleteUserProfile(args.userId);
    }
    return { ok: true, profile: saveUserProfile(args) };
  }

  if (name === "qq_memory_save") {
    return { ok: true, memory: saveMemory(args) };
  }

  if (name === "qq_memory_search") {
    const rows = await searchMemoriesHybrid({
      allowUnscoped: !IS_CHAT_READONLY_MODE,
      query: args.query || "",
      allowedScopes: args.allowedScopes || ["global"],
      limit: args.limit || 10,
      period: args.period || "",
      includeAssoc: args.includeAssoc !== false,
      assocLimit: args.includeAssoc === false ? 0 : 2,
      assocHops: 2,
      logRecall: false,
      touch: false,
    });
    return { ok: true, count: rows.length, memories: rows };
  }

  if (name === "qq_memory_list") {
    const { total, memories } = listMemories({
      scope: args.scope || "",
      limit: args.limit || 30,
      offset: args.offset || 0,
      includeObsolete: Boolean(args.includeObsolete),
      excludeDiary: Boolean(args.excludeDiary),
    });
    return { ok: true, total, count: memories.length, memories };
  }

  if (name === "qq_memory_supersede") {
    if ("qq" in args || "expectedRevision" in args) return editWikiSource(args, "supersede");
    return supersedeMemory(args.id);
  }

  if (name === "qq_memory_promote") {
    return { ok: true, memory: promoteMemoryTier(args.id, args.tier ?? 0) };
  }

  if (name === "qq_memory_update") {
    if ("qq" in args || "expectedRevision" in args) return editWikiSource(args, "update");
    return updateMemoryContent(args.id, args.content);
  }

  if (name === "qq_memory_no_memory") {
    return setNoMemoryUser(args.userId, Boolean(args.enabled));
  }

  if (name === "qq_sticker_list") {
    const query = String(args.query || "").trim();
    const limit = Math.max(1, Math.min(48, Number(args.limit) || 24));
    const offset = Math.max(0, Number(args.offset) || 0);
    const all = IS_CHAT_READONLY_MODE ? chatStickers(query) : listStickers(query, 500);
    const includePreview = !IS_CHAT_READONLY_MODE && args.includePreview !== false;
    const MAX_PREVIEW_CHARS_PER_PAGE = 1_200_000; // Keep JSON-RPC frame well under host line-length limit
    let previewCharsUsed = 0;
    const stickers = [];

    for (let i = offset; i < all.length && stickers.length < limit; i++) {
      const s = all[i];
      if (!includePreview) {
        stickers.push(s);
        continue;
      }
      let previewDataUri = "";
      try {
        let fp = s.filePath || "";
        if (!fp && typeof s.url === "string" && s.url.startsWith("file://")) {
          fp = fileURLToPath(s.url);
        }
        if (fp && fs.existsSync(fp)) {
          const st = fs.statSync(fp);
          if (st.size > 0 && st.size <= 1.2 * 1024 * 1024) {
            const estChars = Math.ceil(st.size * 1.37) + 40;
            if (stickers.length > 0 && previewCharsUsed + estChars > MAX_PREVIEW_CHARS_PER_PAGE) {
              break;
            }
            const ext = path.extname(fp).toLowerCase();
            const mime = ext === ".gif" ? "image/gif"
              : ext === ".webp" ? "image/webp"
              : (ext === ".jpg" || ext === ".jpeg") ? "image/jpeg"
              : "image/png";
            previewDataUri = `data:${mime};base64,${fs.readFileSync(fp).toString("base64")}`;
            previewCharsUsed += previewDataUri.length;
          }
        }
      } catch {}
      stickers.push({ ...s, previewDataUri });
    }

    const nextOffset = offset + stickers.length;
    return {
      ok: true,
      total: all.length,
      offset,
      nextOffset,
      count: stickers.length,
      hasMore: nextOffset < all.length,
      stickers,
      customTagSummary: summarizeCustomStickerTags(),
    };
  }

  if (name === "qq_sticker_send") {
    const cfg = loadConfig();
    const targetType = String(args.targetType || "").trim();
    const targetId = String(args.targetId || "").trim();
    const gate = checkTargetAllowed(cfg, targetType, targetId);
    if (!gate.ok) return { ok: false, blocked: true, reason: gate.reason };

    let url = String(args.url || "").trim();
    if (!url && args.tag) {
      const picked = pickStickerByTag(args.tag);
      if (picked) url = picked.url;
    }
    if (!url) return { ok: false, error: "No matching sticker found" };
    const segs = buildImageSegment(url);
    if (cfg.dryRun) return { ok: true, dryRun: true, wouldSend: { targetType, targetId, segments: segs } };
    const res = await sendSegmentsToTarget(resolveOneBotConnection(cfg), targetType, targetId, segs);
    return { ok: true, dryRun: false, result: res };
  }

  if (name === "qq_poke") {
    const cfg = loadConfig();
    const userId = String(args.userId ?? "").trim();
    const groupId = String(args.groupId ?? "").trim();
    if (!/^\d{5,15}$/.test(userId)) return { ok: false, blocked: true, reason: "Invalid user." };
    const gate = checkTargetAllowed(cfg, groupId ? "group" : "private", groupId || userId);
    if (!gate.ok) return { ...gate, blocked: true };
    if (cfg.dryRun) return { ok: true, dryRun: true, wouldPoke: { userId, groupId } };
    const res = await sendPoke(resolveOneBotConnection(cfg), { userId, groupId });
    return { ok: true, result: res };
  }

  if (name === "qq_group_admin") {
    const cfg = loadConfig();
    if (!CAN_ADMIN_GROUPS) return { ok: false, blocked: true, reason: "Authenticated administration required." };
    if (cfg.groupAdminEnabled !== true) {
      return { ok: false, blocked: true, reason: "groupAdminEnabled is false in bot config." };
    }
    const userId = String(args.userId ?? "").trim();
    const groupId = String(args.groupId ?? "").trim();
    if (!/^\d{5,15}$/.test(userId)) return { ok: false, blocked: true, reason: "Invalid user." };
    const gate = checkTargetAllowed(cfg, "group", groupId);
    if (!gate.ok) return { ...gate, blocked: true };
    if (cfg.dryRun) return { ok: true, dryRun: true, wouldExecute: args };
    const conn = resolveOneBotConnection(cfg);
    const { action, durationSec, value } = args;
    if (action === "ban") return { ok: true, result: await setGroupBan(conn, { groupId, userId, durationSec }) };
    if (action === "card") return { ok: true, result: await setGroupCard(conn, { groupId, userId, card: value }) };
    if (action === "title") return { ok: true, result: await setGroupSpecialTitle(conn, { groupId, userId, title: value }) };
    if (action === "kick") return { ok: true, result: await setGroupKick(conn, { groupId, userId }) };
    throw new Error(`Unknown group admin action: ${action}`);
  }

  if (name === "qq_chat_history") {
    const requested = args.action ?? "list";
    const action = typeof requested === "string" ? requested.trim().toLowerCase() : "";
    if (action !== "list" && (IS_CHAT_READONLY_MODE || action !== "clear")) {
      throw new Error("Unsupported history action for this mode.");
    }
    if (action === "clear") {
      const targetKey = String(args.chatKey || "").trim();
      const res = clearChatLogs({ chatKey: targetKey });
      return { ok: true, action: "clear", chatKey: targetKey, deleted: res.deleted };
    }
    const cfg = loadConfig();
    const rows = getRecentChatLog(args.chatKey, args.limit || 50);
    const botQQ = String(cfg.botQQ || "").trim();
    const qqSet = [];
    if (botQQ) qqSet.push(botQQ);
    for (const r of rows) {
      if (r?.sender_id && /^\d{5,15}$/.test(String(r.sender_id))) {
        qqSet.push(String(r.sender_id));
      }
    }
    const avatars = args.includeAvatars !== false ? await buildAvatarMap(qqSet) : {};
    const messages = rows.map((r) => {
      const sid = String(r.sender_id || "").trim();
      const isSelf = sid === "bot" || (Boolean(botQQ) && sid === botQQ);
      const effectiveId = isSelf && botQQ ? botQQ : sid;
      return {
        ...r,
        senderId: effectiveId,
        senderName: r.sender_name || effectiveId || "未知",
        createdAt: Number(r.created_at) || 0,
        isSelf,
      };
    });
    return { ok: true, chatKey: String(args.chatKey || ""), count: messages.length, botQQ, avatars, messages };
  }

  if (name === "qq_send_message") {
    const cfg = loadConfig();
    const targetType = String(args.targetType || "").trim();
    const targetId = String(args.targetId || "").trim();
    const isOwner = Boolean(targetType === "private" && cfg.ownerQQ && targetId === String(cfg.ownerQQ).trim());
    return await sendFormattedQQMessage({
      targetType,
      targetId,
      text: args.text,
      replyToMessageId: args.replyToMessageId,
      atUserId: args.atUserId,
      isOwner,
    });
  }

  if (name === "qq_config_update") {
    const current = loadConfig();
    if (typeof args.blockUserId === "string" && /^\d{5,15}$/.test(args.blockUserId.trim())) {
      const uid = args.blockUserId.trim();
      if (current.ownerQQ && uid === String(current.ownerQQ)) {
        return { ok: false, error: "不能拉黑主人自己" };
      }
      const rec = blockUser(uid, {
        category: "manual",
        reason: String(args.blockReason || "面板手动拉黑").trim(),
      });
      return { ok: true, blocked: rec };
    }
    if (typeof args.unblockUserId === "string" && args.unblockUserId.trim()) {
      const ok = unblockUser(args.unblockUserId.trim());
      return { ok: true, unblocked: ok, userId: args.unblockUserId.trim() };
    }
    const patch = {};
    for (const k of ["paused", "dryRun", "splitReplies", "allowAllGroups", "allowPrivateNonOwner", "requireMentionInGroup", "groupAdminEnabled", "proactiveEnabled", "mimicStyleEnabled", "episodicMemoryEnabled", "memoryDistillEnabled", "memoryDistillPresentOnly", "memoryGroupImpressionEnabled", "memoryShortTermEnabled", "memoryGroupPublicEnabled", "memoryTierGrowEnabled", "assocEnabled", "crossSessionEnabled", "memoryCompressEnabled", "affinityEnabled", "groupWelcomeEnabled", "autoThinkingRouter", "catWorkspaceMountDismissed"]) {
      if (typeof args[k] === "boolean") patch[k] = args[k];
    }
    for (const k of ["botQQ", "ownerQQ", "botName", "modelFamily", "thinkingLevel", "activePersona", "chimeKeywords", "morningWeatherCity", "snowlumaConfigDir", "onebotHttpUrl", "onebotWsUrl"]) {
      if (typeof args[k] === "string") patch[k] = args[k].trim();
    }
    for (const tk of ["onebotHttpToken", "onebotWsToken"]) {
      if (typeof args[tk] === "string") {
        const trimmedTok = args[tk].trim();
        if (trimmedTok === "__CLEAR__") patch[tk] = "";
        else if (trimmedTok) patch[tk] = trimmedTok;
      }
    }
    if (Array.isArray(args.allowedGroups)) {
      patch.allowedGroups = args.allowedGroups.map((g) => String(g).trim()).filter(Boolean);
    } else if (Array.isArray(args.groupWhitelist)) {
      patch.allowedGroups = args.groupWhitelist.map((g) => String(g).trim()).filter(Boolean);
    }
    if (Number.isInteger(args.groupDebounceMs) && args.groupDebounceMs >= 500 && args.groupDebounceMs <= 30000) {
      patch.groupDebounceMs = args.groupDebounceMs;
    }
    if (Number.isFinite(Number(args.privateDebounceMs))) {
      patch.privateDebounceMs = Math.max(0, Math.min(30000, Math.round(Number(args.privateDebounceMs))));
    }
    if (typeof args.smartDebounceEnabled === "boolean") {
      patch.smartDebounceEnabled = args.smartDebounceEnabled;
    }
    if (Number.isFinite(Number(args.smartDebounceIncompleteMs))) {
      patch.smartDebounceIncompleteMs = Math.max(3000, Math.min(45000, Math.round(Number(args.smartDebounceIncompleteMs))));
    }
    if (Number.isFinite(Number(args.smartDebounceMaxWaitMs))) {
      patch.smartDebounceMaxWaitMs = Math.max(5000, Math.min(120000, Math.round(Number(args.smartDebounceMaxWaitMs))));
    }
    if (Number.isFinite(Number(args.groupChimeInProbability))) {
      patch.groupChimeInProbability = Math.max(0, Math.min(100, Math.round(Number(args.groupChimeInProbability))));
    }
    if (Number.isFinite(Number(args.groupChimeCooldownMin))) {
      patch.groupChimeCooldownMin = Math.max(0, Math.min(120, Math.round(Number(args.groupChimeCooldownMin))));
    }
    if (Number.isFinite(Number(args.groupChimeMaxPerHour))) {
      patch.groupChimeMaxPerHour = Math.max(0, Math.min(60, Math.round(Number(args.groupChimeMaxPerHour))));
    }
    if (args.groupChimeOverrides && typeof args.groupChimeOverrides === "object" && !Array.isArray(args.groupChimeOverrides)) {
      patch.groupChimeOverrides = normalizeGroupChimeOverrides(args.groupChimeOverrides);
    }
    if (Number.isFinite(Number(args.groupFollowUpReplies))) {
      patch.groupFollowUpReplies = Math.max(0, Math.min(10, Math.round(Number(args.groupFollowUpReplies))));
    }
    if (Array.isArray(args.ignoredBotIds)) {
      patch.ignoredBotIds = Array.from(new Set(args.ignoredBotIds.map((x) => String(x).trim()).filter((x) => /^\d{5,15}$/.test(x))));
    }
    if (typeof args.mimicUserQQ === "string") {
      const uid = args.mimicUserQQ.trim();
      if (uid && !/^\d{5,15}$/.test(uid)) throw Error("模仿目标 QQ 号格式不正确");
      patch.mimicUserQQ = uid;
    }
    if (Number.isFinite(Number(args.mimicYieldSeconds))) {
      patch.mimicYieldSeconds = Math.max(0,Math.min(600,Math.round(Number(args.mimicYieldSeconds))));
    }
    if (Number.isFinite(Number(args.workingMemoryTurns))) {
      patch.workingMemoryTurns = Math.max(0, Math.min(256, Math.round(Number(args.workingMemoryTurns))));
    }
    if (Number.isFinite(Number(args.firstTurnRecentContextLines))) {
      patch.firstTurnRecentContextLines = Math.max(0, Math.min(40, Math.round(Number(args.firstTurnRecentContextLines))));
    }
    if (Number.isFinite(Number(args.maxRecentContextLines))) {
      patch.maxRecentContextLines = Math.max(0, Math.min(20, Math.round(Number(args.maxRecentContextLines))));
    }
    if (Number.isFinite(Number(args.maxGroupBatchItems))) {
      patch.maxGroupBatchItems = Math.max(1, Math.min(20, Math.round(Number(args.maxGroupBatchItems))));
    }
    if (Number.isFinite(Number(args.maxMsgChars))) {
      patch.maxMsgChars = Math.max(40, Math.min(1000, Math.round(Number(args.maxMsgChars))));
    }
    if (Number.isFinite(Number(args.maxDirectMsgChars))) {
      patch.maxDirectMsgChars = Math.max(80, Math.min(2000, Math.round(Number(args.maxDirectMsgChars))));
    }
    if (Number.isFinite(Number(args.maxMemoriesPerTurn))) {
      patch.maxMemoriesPerTurn = Math.max(0, Math.min(10, Math.round(Number(args.maxMemoriesPerTurn))));
    }
    if (Number.isFinite(Number(args.stickerSendProbability))) {
      patch.stickerSendProbability = Math.max(0, Math.min(100, Math.round(Number(args.stickerSendProbability))));
    }
    if (Number.isFinite(Number(args.customStickerPriority))) {
      patch.customStickerPriority = Math.max(0, Math.min(100, Math.round(Number(args.customStickerPriority))));
    }
    if (Number.isInteger(args.proactiveIntervalMin) && args.proactiveIntervalMin >= 10 && args.proactiveIntervalMin <= 1440) {
      patch.proactiveIntervalMin = args.proactiveIntervalMin;
    }
    if (Number.isInteger(args.proactiveQuietStart) && args.proactiveQuietStart >= 0 && args.proactiveQuietStart <= 23) {
      patch.proactiveQuietStart = args.proactiveQuietStart;
    }
    if (Number.isInteger(args.proactiveQuietEnd) && args.proactiveQuietEnd >= 0 && args.proactiveQuietEnd <= 23) {
      patch.proactiveQuietEnd = args.proactiveQuietEnd;
    }
    if (Number.isFinite(Number(args.memoryDistillMinMessages))) {
      patch.memoryDistillMinMessages = Math.max(10, Math.min(400, Math.round(Number(args.memoryDistillMinMessages))));
    }
    if (Number.isFinite(Number(args.memoryDistillIntervalMin))) {
      patch.memoryDistillIntervalMin = Math.max(5, Math.min(1440, Math.round(Number(args.memoryDistillIntervalMin))));
    }
    if (Number.isFinite(Number(args.memoryDistillDailyBatches))) {
      patch.memoryDistillDailyBatches = Math.max(1, Math.min(200, Math.round(Number(args.memoryDistillDailyBatches))));
    }
    if (Number.isFinite(Number(args.memoryShortTermHours))) {
      patch.memoryShortTermHours = Math.max(0.5, Math.min(24, Number(args.memoryShortTermHours)));
    }
    if (Number.isFinite(Number(args.memoryShortTermChars))) {
      patch.memoryShortTermChars = Math.max(60, Math.min(300, Math.round(Number(args.memoryShortTermChars))));
    }
    if (Number.isFinite(Number(args.assocExtraSlots))) {
      patch.assocExtraSlots = Math.max(0, Math.min(4, Math.round(Number(args.assocExtraSlots))));
    }
    if (Number.isFinite(Number(args.assocHops))) {
      patch.assocHops = Math.max(1, Math.min(2, Math.round(Number(args.assocHops))));
    }
    if (Number.isFinite(Number(args.assocMinSim))) {
      patch.assocMinSim = Math.max(0.25, Math.min(0.95, Number(args.assocMinSim)));
    }
    if (Number.isFinite(Number(args.assocPerNode))) {
      patch.assocPerNode = Math.max(1, Math.min(8, Math.round(Number(args.assocPerNode))));
    }
    if (Number.isFinite(Number(args.assocHopDecay))) {
      patch.assocHopDecay = Math.max(0.1, Math.min(1, Number(args.assocHopDecay)));
    }
    if (Number.isFinite(Number(args.crossSessionMaxChars))) {
      patch.crossSessionMaxChars = Math.max(120, Math.min(1200, Math.round(Number(args.crossSessionMaxChars))));
    }
    if (Number.isFinite(Number(args.crossSessionMaxHours))) {
      patch.crossSessionMaxHours = Math.max(1, Math.min(72, Math.round(Number(args.crossSessionMaxHours))));
    }
    if (Number.isFinite(Number(args.memoryCompressAfterDays))) {
      patch.memoryCompressAfterDays = Math.max(3, Math.min(365, Math.round(Number(args.memoryCompressAfterDays))));
    }
    if (Number.isFinite(Number(args.pokeCooldownSec))) {
      patch.pokeCooldownSec = Math.max(0, Math.min(600, Math.round(Number(args.pokeCooldownSec))));
    }
    if (Number.isFinite(Number(args.welcomeCooldownSec))) {
      patch.welcomeCooldownSec = Math.max(0, Math.min(600, Math.round(Number(args.welcomeCooldownSec))));
    }
    const updated = saveConfig({ ...current, ...patch });
    // Turning off background scoring also cancels feedback awaiting a later batch.
    if (patch.affinityEnabled === false || patch.memoryDistillEnabled === false) discardPendingAffinity();
    if (patch.activePersona) {
      try { syncCatWorkspace(); } catch {}
    }
    // Never serialize the saved configuration or its nested account profiles.
    return { ok: true, updated: {
      paused: Boolean(updated.paused), dryRun: Boolean(updated.dryRun),
      proactiveEnabled: Boolean(updated.proactiveEnabled),
    } };
  }

  if (name === "qq_token_usage") {
    const action = String(args.action || "stats").trim();
    const chatKey = String(args.chatKey || "").trim();
    if (action === "clear") {
      return { ok: true, ...clearTokenUsage({ chatKey }) };
    }
    const rangeHours = args.rangeHours !== undefined ? Number(args.rangeHours) : 24;
    return { ok: true, ...getTokenUsageStats({ rangeHours, chatKey }) };
  }

  if (name === "qq_memory_distill_now") {
    try {
      return await callGatewayIpc("/distill", { force: args.force !== false }, 150000);
    } catch (err) {
      return {
        ok: false,
        reason: "gateway_ipc_unavailable",
        message: `无法连接网关触发主模型记忆整理（${err?.message || err}），请确认 Hepcat 网关正在运行。`,
      };
    }
  }

  if (name === "qq_memory_relation_save") {
    return saveRelation(args);
  }

  if (name === "qq_memory_relation_delete") {
    return deleteRelation(args.id);
  }

  if (name === "qq_memory_impression_save") {
    const panel = !IS_CHAT_READONLY_MODE && ["authenticated-panel","panel"].includes(process.env.HEPCAT_MCP_MODE);
    const {chatKey,vibe,topics,impression,shortTerm,shortTermThrough,overwrite}=args;
    const saved=saveChatImpression({chatKey,vibe,topics,impression,shortTerm,shortTermThrough,overwrite},{panel});
    if (!saved) throw Error("当前会话已停用，不能保存印象。");
    return {ok:true,impression:saved};
  }

  if (name === "qq_memory_impression_delete") {
    return deleteChatImpression(args.chatKey);
  }

  if (name === "qq_memory_restore") {
    return restoreMemory(args.id);
  }

  if (name === "qq_memory_recalls") {
    if (String(args.action || "list") === "clear") {
      return clearRecallLogs();
    }
    return { ok: true, logs: listRecallLogs(args.limit || 30), stats: getMemoryEngineStats() };
  }

  if (name === "qq_memory_assoc_preview") {
    if (String(args.action || "preview") === "rebuild") {
      const rebuilt = await buildMemoryAssoc();
      return { ...rebuilt, stats: getMemoryEngineStats() };
    }
    return await previewMemoryAssoc({
      query: args.query || "",
      allowedScopes: args.allowedScopes || ["*"],
      limit: args.limit || 6,
      hops: args.hops || 2,
    });
  }

  if (name === "qq_memory_affinity") {
    const uid = String(args.userId || "").trim();
    const cfg = loadConfig();
    if (args.score !== undefined && args.score !== null && args.score !== "") {
      return setAffinity(uid, Number(args.score), args.reason || "面板调整", { ownerQQ: cfg?.ownerQQ || "", chatKey: "panel" });
    }
    if (args.delta !== undefined && Number(args.delta) !== 0) {
      return nudgeAffinity(uid, Number(args.delta), args.reason || "面板调整", "panel", { ownerQQ: cfg?.ownerQQ || "" });
    }
    return { ok: true, profile: getUserProfile(uid) };
  }

  if (name === "qq_mimic_evolve") {
    const action = String(args.action || "evolve").trim().toLowerCase();
    const cfg = loadConfig();
    if (action === "approve" || action === "reject") {
      const result = reviewMimicCandidate(cfg, { kind:args.kind, id:args.candidateId, approve:action==="approve" });
      return { ...result, mimicState:getMimicStatus(cfg) };
    }
    if (action === "delta_rollback") return {...rollbackMimicStyle(cfg),mimicState:getMimicStatus(cfg)};
    if (action === "clear") {
      writeMimicStyleDelta("",cfg);
      return { ok: true, cleared: true, mimicState: getMimicStatus(cfg) };
    }
    if (action === "save") {
      const saved = writeMimicStyleDelta(String(args.text || ""),cfg);
      return { ok: true, deltaText: saved, mimicState: getMimicStatus(cfg) };
    }
    if (action === "card_rollback") {
      const rb = rollbackPersonaFile(cfg.activePersona || "default", String(args.text || ""));
      return { ...rb, mimicState: getMimicStatus(loadConfig()) };
    }
    if (action === "card_evolve") {
      try {
        const out = await callGatewayIpc("/mimic-card-evolve", { force: args.force !== false }, 150000);
        return { ...out, mimicState: getMimicStatus(loadConfig()) };
      } catch (err) {
        return { ok: false, reason: err?.message || "网关未连接，无法执行固定人设活区进化", mimicState: getMimicStatus(cfg) };
      }
    }
    try {
      const out = await callGatewayIpc("/mimic-evolve", { force: args.force !== false }, 120000);
      return { ...out, mimicState: getMimicStatus(loadConfig()) };
    } catch (err) {
      return { ok: false, reason: err?.message || "网关未连接，无法执行动态提炼", mimicState: getMimicStatus(cfg) };
    }
  }

  if (name === "qq_memory_maintain") {
    try {
      return await callGatewayIpc("/maintain", { force: Boolean(args.force) }, 150000);
    } catch {
      const cfg = loadConfig();
      return await runMemoryMaintenanceCycle(cfg, { force: Boolean(args.force) });
    }
  }

  if (name === "qq_memory_compile_wiki") {
    try {
      return await callGatewayIpc(
        "/compile-wiki",
        {
          userId: String(args.userId || "").trim(),
          force: Boolean(args.force),
          maxPeople: Number(args.maxPeople) || 12,
        },
        175000,
      );
    } catch (err) {
      return { ok: false, reason: err?.message || "gateway_ipc_unavailable", compiled: 0, results: [] };
    }
  }

  if (name === "qq_persona_wall_overview") {
    const cfg = loadConfig();
    const list = getPersonaOverview({ ownerQQ: cfg?.ownerQQ || "", groupNames: args.groupNames || {} });
    const avatars = args.includeAvatars !== false ? await buildAvatarMap(list.map((p) => p.qq)) : {};
    return { ok: true, list, total: list.length, avatars };
  }

  if (name === "qq_persona_wall_person") {
    const cfg = loadConfig();
    const detail = getPersonaPerson(args.qq, {
      notesLimit: args.notesLimit || 20,
      ownerQQ: cfg?.ownerQQ || "",
      groupNames: args.groupNames || {},
    });
    if (!detail) return { ok: false, message: "没有找到这个人" };
    const avatars = args.includeAvatars !== false ? await buildAvatarMap([String(args.qq || "")]) : {};
    return { ok: true, ...detail, avatars };
  }

  if (name === "qq_persona_wall_notes") {
    return { ok: true, ...getPersonaNotes(args.qq, { limit: args.limit || 20, offset: args.offset || 0 }) };
  }

  if (name === "qq_persona_wall_save") {
    const cfg = loadConfig();
    const { qq, ...patch } = args || {};
    return savePersonaPerson(qq, patch, { ownerQQ: cfg?.ownerQQ || "" });
  }

  if (name === "qq_persona_wall_delete") {
    const cfg = loadConfig();
    return forgetPerson(args.qq, { ownerQQ: cfg?.ownerQQ || "" });
  }

  if (name === "qq_persona_wall_reset") {
    const cfg = loadConfig();
    return resetPersonPrivateMemory(args.qq, { ownerQQ: cfg?.ownerQQ || "" });
  }

  if (name === "qq_memory_relation_update") {
    return updateRelation(args.id, args);
  }

  if (name === "qq_memory_related") {
    return { ok: true, list: getMemoryRelated(args.id, { limit: args.limit || 6 }) };
  }

  throw new Error(`Unknown tool: ${name}`);
}

// The Linux panel and gateway may inherit different TMPDIR values. Both
// use the same installation socket unless explicitly overridden.
function callGatewayIpc(endpointPath, body = {}, timeoutMs = 150000) {
  return new Promise((resolve, reject) => {
    const sockPath = process.env.HEPCAT_IPC_SOCK || path.join(process.platform === "linux" ? "/tmp" : os.tmpdir(), "hepcat-gateway-ipc.sock");
    const payload = JSON.stringify(body || {});
    const req = http.request(
      {
        socketPath: sockPath,
        path: endpointPath,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8").trim();
          try {
            resolve(text ? JSON.parse(text) : { ok: false, reason: "empty_response" });
          } catch (err) {
            reject(new Error(`Invalid IPC JSON (${res.statusCode}): ${text.slice(0, 120)}`));
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("主模型整理超时，请稍后再试"));
    });
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

function stripHeavyFieldsForText(value) {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(stripHeavyFieldsForText);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === "previewDataUri" || k === "avatars") continue;
    if (k === "avatar" && typeof v === "string" && v.startsWith("data:")) continue;
    out[k] = stripHeavyFieldsForText(v);
  }
  return out;
}

function sendResponse(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

function sendError(id, code, message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })}\n`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function finishMcp() {
  rl.close();
  process.stdin.pause();
  // Normal loop exit runs the shared DB close handler. Bound outstanding work
  // if the parent is stopping while a tool is waiting on an external service.
  setTimeout(() => process.exit(0), 1200).unref();
}
process.once("SIGTERM", finishMcp);
process.once("SIGINT", finishMcp);
rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }

  const { id, method, params } = req;
  if (method === "notifications/initialized" || id === undefined) {
    return;
  }

  try {
    if (method === "initialize") {
      sendResponse(id, {
        protocolVersion: params?.protocolVersion || "2024-11-05",
        capabilities: { tools: {}, resources: {} },
        serverInfo: SERVER_INFO,
      });
    } else if (method === "ping") {
      sendResponse(id, {});
    } else if (method === "tools/list") {
      const visibleTools = IS_CHAT_READONLY_MODE
        ? TOOLS.filter((t) => CHAT_READONLY_TOOLS.has(t.name))
        : TOOLS.filter((t) => t.name !== "qq_group_admin" || CAN_ADMIN_GROUPS);
      sendResponse(id, { tools: visibleTools });
    } else if (method === "resources/list") {
      if (IS_CHAT_READONLY_MODE) {
        sendResponse(id, { resources: [] });
        return;
      }
      sendResponse(id, {
        resources: [
          {
            uri: APP_URI,
            name: "Hepcat Bot Control Panel",
            mimeType: APP_MIME,
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      });
    } else if (method === "resources/read") {
      if (IS_CHAT_READONLY_MODE) {
        sendError(id, -32002, `Resource not found: ${params?.uri}`);
        return;
      }
      const uri = params?.uri;
      if (uri !== APP_URI) {
        sendError(id, -32002, `Resource not found: ${uri}`);
        return;
      }
      const html = buildSelfContainedPanelHtml();
      sendResponse(id, {
        contents: [
          {
            uri: APP_URI,
            mimeType: APP_MIME,
            text: html,
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      });
    } else if (method === "tools/call") {
      if (IS_CHAT_READONLY_MODE && !CHAT_READONLY_TOOLS.has(params?.name)) {
        sendResponse(id, {
          isError: true,
          content: [{ type: "text", text: `Tool not permitted in read-only chat mode: ${params?.name}` }],
        });
        return;
      }
      const out = await handleToolCall(params?.name, params?.arguments || {});
      const lightText = JSON.stringify(stripHeavyFieldsForText(out));
      sendResponse(id, {
        content: [{ type: "text", text: lightText }],
        structuredContent: out,
      });
    } else {
      sendError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    if (method === "tools/call") {
      sendResponse(id, {
        isError: true,
        content: [{ type: "text", text: err?.message || String(err) }],
      });
    } else {
      sendError(id, -32603, err?.message || String(err));
    }
  }
});
