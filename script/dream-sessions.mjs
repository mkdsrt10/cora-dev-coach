#!/usr/bin/env node

import fs from "fs"
import os from "os"
import path from "path"
import { DatabaseSync } from "node:sqlite"

const ACTIVE_PROMPT_GAP_MS = 30 * 60 * 1000

function parseArgs(argv) {
  const options = {
    db: process.env.OPENCODE_DB ?? "opencode.db",
    session: undefined,
    limit: 5,
    format: "markdown",
    llm: false,
    llmModel: process.env.OPENCODE_DREAM_MODEL ?? process.env.OPENAI_MODEL ?? "gpt-4.1-mini",
    llmBaseUrl: process.env.OPENCODE_DREAM_BASE_URL ?? process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1",
    llmApiKey:
      process.env.OPENCODE_DREAM_API_KEY ?? process.env.OPENAI_API_KEY ?? process.env.OPENROUTER_API_KEY ?? "",
  }
  for (let i = 0; i < argv.length; i++) {
    const current = argv[i]
    const next = argv[i + 1]
    if (current === "--db" && next) {
      options.db = next
      i++
      continue
    }
    if (current === "--session" && next) {
      options.session = next
      i++
      continue
    }
    if (current === "--limit" && next) {
      options.limit = Number(next)
      i++
      continue
    }
    if (current === "--format" && next) {
      options.format = next
      i++
      continue
    }
    if (current === "--llm") {
      options.llm = true
      continue
    }
    if (current === "--llm-model" && next) {
      options.llmModel = next
      i++
      continue
    }
    if (current === "--llm-base-url" && next) {
      options.llmBaseUrl = next
      i++
      continue
    }
    if (current === "--llm-api-key" && next) {
      options.llmApiKey = next
      i++
      continue
    }
    if (current === "--help") {
      printHelp()
      process.exit(0)
    }
  }
  return options
}

function printHelp() {
  console.log(`Usage: node script/dream-sessions.mjs [options]

Options:
  --db <path>            Database path or OPENCODE_DB-style relative name
  --session <id>         Analyze a single session
  --limit <n>            Analyze latest N sessions when --session is omitted
  --format <markdown|json>
  --llm                  Add an OpenAI-compatible LLM-written summary layer
  --llm-model <model>
  --llm-base-url <url>
  --llm-api-key <key>
`)
}

function resolveDbPath(input) {
  if (input === ":memory:" || path.isAbsolute(input)) return input
  return path.join(os.homedir(), ".local", "share", "opencode", input)
}

function openDatabase(filename) {
  if (!fs.existsSync(filename)) throw new Error(`Database not found: ${filename}`)
  return new DatabaseSync(filename, { readOnly: true })
}

function all(db, sql, ...params) {
  return db.prepare(sql).all(...params)
}

function get(db, sql, ...params) {
  return db.prepare(sql).get(...params)
}

function safeJsonParse(input, fallback) {
  try {
    return JSON.parse(input)
  } catch {
    return fallback
  }
}

function normalizeWhitespace(input) {
  return input.replace(/\s+/g, " ").trim()
}

function clampText(input, length = 240) {
  if (!input) return ""
  return input.length <= length ? input : `${input.slice(0, length - 3)}...`
}

function extractReasoningHeadline(text) {
  const heading = text.match(/\*\*([^*]+)\*\*/)
  if (heading) return normalizeWhitespace(heading[1]).toLowerCase()
  const firstLine = text.split("\n").find((line) => line.trim().length > 0)
  return firstLine ? normalizeWhitespace(firstLine).toLowerCase() : ""
}

function normalizeCommand(command) {
  const compact = normalizeWhitespace(command)
  return compact
    .replace(/\/Users\/[^\s]+/g, "<path>")
    .replace(/\b[0-9a-f]{8,}\b/gi, "<id>")
    .replace(/\s+/g, " ")
}

function toolSignature(part) {
  if (part.type !== "tool") return ""
  const tool = part.tool ?? part.name ?? "tool"
  const command = part.state?.input?.command
  if (typeof command === "string" && command.length > 0) return `${tool}:${normalizeCommand(command)}`
  const description = part.state?.input?.description
  if (typeof description === "string" && description.length > 0) return `${tool}:${normalizeWhitespace(description)}`
  return tool
}

function isLikelyCorrection(text) {
  const normalized = text.toLowerCase()
  return [
    "no ",
    "not this",
    "instead",
    "fix",
    "wrong",
    "i meant",
    "don't",
    "dont",
    "why did",
    "how can i do it",
    "what now",
    "okay so",
  ].some((pattern) => normalized.includes(pattern))
}

function isSubstantiveUserText(text) {
  const normalized = normalizeWhitespace(text)
  if (normalized.length < 4) return false
  if (/^[0-9a-f-]{20,}$/i.test(normalized)) return false
  if (/^(connection id|integration id|nango secretkey)/i.test(normalized)) return false
  return true
}

function summarizePatternCounts(items) {
  const counts = new Map()
  for (const item of items) {
    if (!item) continue
    counts.set(item, (counts.get(item) ?? 0) + 1)
  }
  return [...counts.entries()]
    .filter(([, count]) => count > 1)
    .sort((a, b) => b[1] - a[1])
    .map(([value, count]) => ({ value, count }))
}

function loadSessions(db, sessionID, limit) {
  if (sessionID) {
    const row = get(
      db,
      `SELECT id, title, directory, time_created, time_updated, tokens_input, tokens_output, tokens_reasoning
       FROM session WHERE id = ?`,
      sessionID,
    )
    return row ? [row] : []
  }
  return all(
    db,
    `SELECT id, title, directory, time_created, time_updated, tokens_input, tokens_output, tokens_reasoning
     FROM session ORDER BY time_created DESC LIMIT ?`,
    limit,
  )
}

function loadSessionV2(db, sessionID) {
  const rows = all(
    db,
    `SELECT seq, id, type, time_created, data
     FROM session_message WHERE session_id = ?
     ORDER BY seq ASC`,
    sessionID,
  )
  if (rows.length === 0) return undefined
  return rows.map((row) => {
    const data = safeJsonParse(row.data, {})
    return { seq: row.seq, id: row.id, type: row.type, timeCreated: row.time_created, data }
  })
}

function loadSessionV1(db, sessionID) {
  const messages = all(
    db,
    `SELECT id, time_created, data
     FROM message WHERE session_id = ?
     ORDER BY time_created ASC, id ASC`,
    sessionID,
  ).map((row) => ({ id: row.id, timeCreated: row.time_created, data: safeJsonParse(row.data, {}) }))
  if (messages.length === 0) return undefined
  const parts = all(
    db,
    `SELECT id, message_id, time_created, data
     FROM part WHERE session_id = ?
     ORDER BY time_created ASC, id ASC`,
    sessionID,
  ).map((row) => ({ id: row.id, messageID: row.message_id, timeCreated: row.time_created, data: safeJsonParse(row.data, {}) }))
  const grouped = new Map()
  for (const part of parts) {
    const list = grouped.get(part.messageID) ?? []
    list.push(part.data)
    grouped.set(part.messageID, list)
  }
  return messages.map((message) => ({ ...message, parts: grouped.get(message.id) ?? [] }))
}

function analyzeV1(session, messages) {
  const userMessages = []
  const assistantMessages = []
  const visibleReasoning = []
  const toolCalls = []
  const evidenceMessageIDs = new Set()
  let promptingMs = 0
  let dormantMs = 0
  let executionMs = 0
  let correctionLagMs = 0
  let lastAssistantCompletedAt = undefined
  for (const message of messages) {
    const role = message.data.role
    if (role === "user") {
      const text = message.parts
        .filter((part) => part.type === "text" && typeof part.text === "string")
        .map((part) => part.text)
        .join("\n")
      if (lastAssistantCompletedAt) {
        const gap = Math.max(0, message.timeCreated - lastAssistantCompletedAt)
        if (gap <= ACTIVE_PROMPT_GAP_MS) promptingMs += gap
        else dormantMs += gap
        if (isLikelyCorrection(text)) correctionLagMs += gap
      }
      userMessages.push({ id: message.id, text, timeCreated: message.timeCreated })
      continue
    }
    if (role !== "assistant") continue
    const completedAt = message.data.time?.completed ?? message.timeCreated
    executionMs += Math.max(0, completedAt - message.timeCreated)
    lastAssistantCompletedAt = completedAt
    const reasoningParts = message.parts.filter((part) => part.type === "reasoning" && typeof part.text === "string")
    for (const part of reasoningParts) {
      visibleReasoning.push(part.text)
      evidenceMessageIDs.add(message.id)
    }
    const tools = message.parts.filter((part) => part.type === "tool")
    for (const part of tools) {
      toolCalls.push(part)
      evidenceMessageIDs.add(message.id)
    }
    assistantMessages.push({ id: message.id, timeCreated: message.timeCreated, completedAt, data: message.data, parts: message.parts })
  }
  const substantiveUserMessages = userMessages.filter((message) => isSubstantiveUserText(message.text))
  const correctionTurns = substantiveUserMessages.filter((message) => isLikelyCorrection(message.text)).length
  const toolFailures = toolCalls.filter((part) => part.state?.status === "error").length
  const repeatedToolPatterns = summarizePatternCounts(toolCalls.map(toolSignature))
  const reasoningPatterns = summarizePatternCounts(visibleReasoning.map(extractReasoningHeadline).filter(Boolean))
  const repeatedSearchCycles = toolCalls.filter((part) => {
    const command = String(part.state?.input?.command ?? "")
    return /\b(ls|find|rg|grep|cat)\b/.test(command)
  }).length
  const featureRequestCountProxy = Math.max(1, substantiveUserMessages.filter((message) => !isLikelyCorrection(message.text)).length)
  const totalAssistantReasoningTokens = assistantMessages.reduce((sum, message) => sum + Number(message.data.tokens?.reasoning ?? 0), 0)
  return {
    schema: "v1",
    userMessages,
    assistantMessages,
    substantiveUserMessages,
    visibleReasoning,
    toolCalls,
    evidenceMessageIDs: [...evidenceMessageIDs],
    metrics: {
      user_turns: substantiveUserMessages.length,
      assistant_turns: assistantMessages.length,
      tool_calls: toolCalls.length,
      tool_failures: toolFailures,
      provider_errors: assistantMessages.filter((message) => message.data.finish === "error" || message.data.error).length,
      prompting_ms: promptingMs,
      dormant_ms: dormantMs,
      execution_ms: executionMs,
      correction_lag_ms: correctionLagMs,
      elapsed_ms:
        substantiveUserMessages.length > 0 && assistantMessages.length > 0
          ? Math.max(0, assistantMessages.at(-1).completedAt - substantiveUserMessages[0].timeCreated)
          : 0,
      tokens_input: Number(session.tokens_input ?? 0),
      tokens_output: Number(session.tokens_output ?? 0),
      tokens_reasoning: Number(session.tokens_reasoning ?? totalAssistantReasoningTokens ?? 0),
      correction_turns: correctionTurns,
      repeated_search_cycles: repeatedSearchCycles,
      repeated_tool_patterns: repeatedToolPatterns.reduce((sum, item) => sum + item.count - 1, 0),
      repeated_reasoning_patterns: reasoningPatterns.reduce((sum, item) => sum + item.count - 1, 0),
      feature_request_count_proxy: featureRequestCountProxy,
      user_messages_per_feature_proxy:
        featureRequestCountProxy > 0 ? Number((substantiveUserMessages.length / featureRequestCountProxy).toFixed(2)) : null,
    },
    patterns: {
      repeated_tool_patterns: repeatedToolPatterns.slice(0, 8),
      repeated_reasoning_patterns: reasoningPatterns.slice(0, 8),
      top_user_messages: substantiveUserMessages.slice(0, 8).map((message) => ({
        id: message.id,
        text: clampText(normalizeWhitespace(message.text), 180),
      })),
      top_reasoning_snippets: visibleReasoning.slice(0, 8).map((text) => clampText(normalizeWhitespace(text), 180)),
    },
  }
}

function analyzeV2(session, messages) {
  const userMessages = []
  const assistantMessages = []
  const visibleReasoning = []
  const toolCalls = []
  let promptingMs = 0
  let dormantMs = 0
  let executionMs = 0
  let correctionLagMs = 0
  let lastAssistantCompletedAt = undefined
  for (const message of messages) {
    if (message.type === "user") {
      const text = message.data.text?.map?.((part) => part.content ?? "").join("\n") ?? ""
      if (lastAssistantCompletedAt) {
        const gap = Math.max(0, message.timeCreated - lastAssistantCompletedAt)
        if (gap <= ACTIVE_PROMPT_GAP_MS) promptingMs += gap
        else dormantMs += gap
        if (isLikelyCorrection(text)) correctionLagMs += gap
      }
      userMessages.push({ id: message.id, text, timeCreated: message.timeCreated })
      continue
    }
    if (message.type !== "assistant") continue
    const completedAt = message.data.time?.completed ?? message.timeCreated
    executionMs += Math.max(0, completedAt - message.timeCreated)
    lastAssistantCompletedAt = completedAt
    for (const item of message.data.content ?? []) {
      if (item.type === "reasoning" && typeof item.text === "string") visibleReasoning.push(item.text)
      if (item.type === "tool") toolCalls.push(item)
    }
    assistantMessages.push({ id: message.id, timeCreated: message.timeCreated, completedAt, data: message.data })
  }
  const substantiveUserMessages = userMessages.filter((message) => isSubstantiveUserText(message.text))
  const correctionTurns = substantiveUserMessages.filter((message) => isLikelyCorrection(message.text)).length
  const repeatedToolPatterns = summarizePatternCounts(
    toolCalls.map((part) => {
      const tool = part.name ?? "tool"
      const command = part.state?.input?.command
      if (typeof command === "string") return `${tool}:${normalizeCommand(command)}`
      return tool
    }),
  )
  const reasoningPatterns = summarizePatternCounts(visibleReasoning.map(extractReasoningHeadline).filter(Boolean))
  return {
    schema: "v2",
    userMessages,
    assistantMessages,
    substantiveUserMessages,
    visibleReasoning,
    toolCalls,
    evidenceMessageIDs: assistantMessages.slice(0, 8).map((message) => message.id),
    metrics: {
      user_turns: substantiveUserMessages.length,
      assistant_turns: assistantMessages.length,
      tool_calls: toolCalls.length,
      tool_failures: toolCalls.filter((part) => part.state?.status === "error").length,
      provider_errors: assistantMessages.filter((message) => message.data.finish === "error" || message.data.error).length,
      prompting_ms: promptingMs,
      dormant_ms: dormantMs,
      execution_ms: executionMs,
      correction_lag_ms: correctionLagMs,
      elapsed_ms:
        substantiveUserMessages.length > 0 && assistantMessages.length > 0
          ? Math.max(0, assistantMessages.at(-1).completedAt - substantiveUserMessages[0].timeCreated)
          : 0,
      tokens_input: Number(session.tokens_input ?? 0),
      tokens_output: Number(session.tokens_output ?? 0),
      tokens_reasoning: Number(session.tokens_reasoning ?? 0),
      correction_turns: correctionTurns,
      repeated_search_cycles: toolCalls.filter((part) => String(part.state?.input?.command ?? "").match(/\b(ls|find|rg|grep|cat)\b/)).length,
      repeated_tool_patterns: repeatedToolPatterns.reduce((sum, item) => sum + item.count - 1, 0),
      repeated_reasoning_patterns: reasoningPatterns.reduce((sum, item) => sum + item.count - 1, 0),
      feature_request_count_proxy: Math.max(1, substantiveUserMessages.filter((message) => !isLikelyCorrection(message.text)).length),
      user_messages_per_feature_proxy:
        substantiveUserMessages.length > 0
          ? Number(
              (
                substantiveUserMessages.length /
                Math.max(1, substantiveUserMessages.filter((message) => !isLikelyCorrection(message.text)).length)
              ).toFixed(2),
            )
          : null,
    },
    patterns: {
      repeated_tool_patterns: repeatedToolPatterns.slice(0, 8),
      repeated_reasoning_patterns: reasoningPatterns.slice(0, 8),
      top_user_messages: substantiveUserMessages.slice(0, 8).map((message) => ({
        id: message.id,
        text: clampText(normalizeWhitespace(message.text), 180),
      })),
      top_reasoning_snippets: visibleReasoning.slice(0, 8).map((text) => clampText(normalizeWhitespace(text), 180)),
    },
  }
}

function buildDeterministicSummary(session, analysis) {
  const metrics = analysis.metrics
  const overview = []
  const friction = []
  const suggestions = []

  overview.push(
    `Processed ${metrics.user_turns} substantive user turns, ${metrics.assistant_turns} assistant turns, and ${metrics.tool_calls} tool calls.`,
  )
  overview.push(
    `Time split: ${formatDuration(metrics.prompting_ms)} active prompting, ${formatDuration(metrics.execution_ms)} execution, ${formatDuration(metrics.dormant_ms)} dormant.`,
  )
  overview.push(
    `Token split: ${metrics.tokens_input} input, ${metrics.tokens_output} output, ${metrics.tokens_reasoning} visible reasoning tokens.`,
  )

  if (metrics.correction_turns >= 2) {
    friction.push(`The session needed ${metrics.correction_turns} corrective user turns after the initial request.`)
    suggestions.push("State acceptance criteria, target files, and the expected end state in the first prompt.")
  }
  if (metrics.repeated_tool_patterns >= 3) {
    friction.push("The agent repeated similar tool patterns multiple times before converging.")
    suggestions.push("Point the agent at the likely package or file cluster before asking it to explore broadly.")
  }
  if (metrics.repeated_reasoning_patterns >= 2) {
    friction.push("The visible reasoning traces repeated similar investigation loops.")
    suggestions.push("When the agent is stuck, restate the goal as a narrower decision or file-level task.")
  }
  if (metrics.prompting_ms > metrics.execution_ms && metrics.user_turns > 1) {
    friction.push("More time was spent between prompts than in agent execution.")
    suggestions.push("Batch follow-up constraints together instead of drip-feeding them across multiple turns.")
  }
  if (metrics.tokens_reasoning > metrics.tokens_output * 2) {
    friction.push("Reasoning token usage was materially higher than answer output.")
    suggestions.push("Ask for a concrete plan or direct edit target first when the task is already well-scoped.")
  }
  if (friction.length === 0) {
    friction.push("The session was relatively direct; most cost came from normal exploration and tool execution.")
    suggestions.push("Use the same structure again: concise request, concrete target, and fast feedback.")
  }

  return {
    overview,
    friction,
    suggestions,
    evidence_message_ids: analysis.evidenceMessageIDs.slice(0, 12),
    title: session.title,
  }
}

function formatDuration(ms) {
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const remainder = seconds % 60
  return remainder === 0 ? `${minutes}m` : `${minutes}m ${remainder}s`
}

async function buildLlmSummary(options, session, analysis, deterministicSummary) {
  if (!options.llm) return undefined
  if (!options.llmApiKey) {
    return {
      status: "skipped",
      reason: "Missing API key. Provide --llm-api-key or set OPENCODE_DREAM_API_KEY / OPENAI_API_KEY.",
    }
  }
  const system = [
    "You are generating a private productivity reflection for a developer using an AI coding agent.",
    "Use only the provided evidence. Do not claim access to hidden chain-of-thought.",
    "Treat visible reasoning snippets as user-visible reasoning artifacts, not private thoughts.",
    'Return strict JSON with keys: summary, repeated_patterns, coaching, caveats.',
    "Each value must be an array of short strings.",
  ].join(" ")
  const prompt = JSON.stringify(
    {
      session: {
        id: session.id,
        title: session.title,
        directory: session.directory,
      },
      metrics: analysis.metrics,
      deterministic_summary: deterministicSummary,
      top_user_messages: analysis.patterns.top_user_messages,
      repeated_tool_patterns: analysis.patterns.repeated_tool_patterns,
      repeated_reasoning_patterns: analysis.patterns.repeated_reasoning_patterns,
      top_reasoning_snippets: analysis.patterns.top_reasoning_snippets,
    },
    null,
    2,
  )
  const response = await fetch(`${options.llmBaseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${options.llmApiKey}`,
    },
    body: JSON.stringify({
      model: options.llmModel,
      temperature: 0.2,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: system },
        { role: "user", content: prompt },
      ],
    }),
  })
  if (!response.ok) {
    const text = await response.text()
    throw new Error(`LLM summary request failed (${response.status}): ${text}`)
  }
  const payload = await response.json()
  const content = payload.choices?.[0]?.message?.content
  if (typeof content !== "string") throw new Error("LLM summary response did not include message content")
  return { status: "complete", content: safeJsonParse(content, { raw: content }) }
}

function formatMarkdownReport(report) {
  const lines = []
  lines.push(`# Dream Report`)
  lines.push("")
  lines.push(`Database: \`${report.database}\``)
  lines.push(`Generated at: ${new Date().toISOString()}`)
  lines.push("")
  for (const session of report.sessions) {
    lines.push(`## ${session.session.title}`)
    lines.push("")
    lines.push(`- Session ID: \`${session.session.id}\``)
    lines.push(`- Directory: \`${session.session.directory}\``)
    lines.push(`- Schema: \`${session.analysis.schema}\``)
    lines.push(`- Created: ${new Date(session.session.time_created).toISOString()}`)
    lines.push("")
    lines.push(`### Metrics`)
    lines.push("")
    for (const [key, value] of Object.entries(session.analysis.metrics)) lines.push(`- ${key}: ${value}`)
    lines.push("")
    lines.push(`### Deterministic Summary`)
    lines.push("")
    lines.push(`Overview:`)
    for (const item of session.summary.overview) lines.push(`- ${item}`)
    lines.push(`Friction:`)
    for (const item of session.summary.friction) lines.push(`- ${item}`)
    lines.push(`Coaching:`)
    for (const item of session.summary.suggestions) lines.push(`- ${item}`)
    lines.push("")
    lines.push(`### Patterns`)
    lines.push("")
    lines.push(`Repeated tool patterns:`)
    for (const item of session.analysis.patterns.repeated_tool_patterns) lines.push(`- ${item.value} x${item.count}`)
    lines.push(`Repeated reasoning patterns:`)
    for (const item of session.analysis.patterns.repeated_reasoning_patterns) lines.push(`- ${item.value} x${item.count}`)
    lines.push("")
    if (session.llmSummary) {
      lines.push(`### LLM Summary Layer`)
      lines.push("")
      if (session.llmSummary.status === "complete") {
        for (const [key, value] of Object.entries(session.llmSummary.content)) {
          lines.push(`${key}:`)
          if (Array.isArray(value)) {
            for (const item of value) lines.push(`- ${item}`)
          } else {
            lines.push(`- ${JSON.stringify(value)}`)
          }
        }
      } else {
        lines.push(`- ${session.llmSummary.reason}`)
      }
      lines.push("")
    }
  }
  return lines.join("\n")
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const filename = resolveDbPath(options.db)
  const db = openDatabase(filename)
  const sessions = loadSessions(db, options.session, options.limit)
  if (sessions.length === 0) throw new Error("No sessions found")
  const results = []
  for (const session of sessions) {
    const v2 = loadSessionV2(db, session.id)
    const analysis = v2 && v2.some((message) => message.type === "assistant" || message.type === "user")
      ? analyzeV2(session, v2)
      : analyzeV1(session, loadSessionV1(db, session.id) ?? [])
    const summary = buildDeterministicSummary(session, analysis)
    const llmSummary = await buildLlmSummary(options, session, analysis, summary).catch((error) => ({
      status: "failed",
      reason: error instanceof Error ? error.message : String(error),
    }))
    results.push({ session, analysis, summary, llmSummary })
  }
  const report = { database: filename, sessions: results }
  if (options.format === "json") {
    console.log(JSON.stringify(report, null, 2))
    return
  }
  console.log(formatMarkdownReport(report))
}

await main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
