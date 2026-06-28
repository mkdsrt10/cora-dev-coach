export * as SessionDream from "./dream"

import { LLM, LLMClient } from "@opencode-ai/llm"
import { Context, DateTime, Effect, Layer, Schema } from "effect"
import { Database } from "../database/database"
import { Flag } from "../flag/flag"
import { LocationServiceMap } from "../location-service-map"
import { SessionRunnerModel } from "./runner/model"
import type { SessionDreamMetrics, SessionDreamPatternCount, SessionDreamRecord, SessionDreamSummary } from "./dream-schema"
import { SessionDreamStore } from "./dream-store"
import { SessionMessage } from "./message"
import { SessionSchema } from "./schema"
import { SessionMessageTable } from "./sql"
import { SessionStore } from "./store"
import { makeGlobalNode } from "../effect/app-node"
import { llmClient } from "../effect/app-node-platform"
import { desc, eq } from "drizzle-orm"

const ACTIVE_PROMPT_GAP_MS = 30 * 60 * 1000
const DREAM_VERSION = "v1"

const LLMOutput = Schema.Struct({
  summary: Schema.Array(Schema.String),
  repeated_patterns: Schema.Array(Schema.String),
  coaching: Schema.Array(Schema.String),
  caveats: Schema.Array(Schema.String),
})

type Analysis = {
  metrics: SessionDreamMetrics
  summary: SessionDreamSummary
  latestSeq: number
}

export interface Interface {
  readonly maybeRunOnIdle: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  readonly analyze: (
    sessionID: SessionSchema.ID,
    trigger: "idle" | "turn-threshold" | "manual",
  ) => Effect.Effect<SessionDreamRecord | undefined, unknown>
  readonly latest: (sessionID: SessionSchema.ID) => Effect.Effect<SessionDreamRecord | undefined>
  readonly list: (sessionID: SessionSchema.ID, limit?: number) => Effect.Effect<SessionDreamRecord[]>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/SessionDream") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const llm = yield* LLMClient.Service
    const db = (yield* Database.Service).db
    const locations = yield* LocationServiceMap.Service
    const store = yield* SessionStore.Service
    const dreams = yield* SessionDreamStore.Service

    const analyzeMessages = (messages: SessionMessage.Message[]): Analysis | undefined => {
      const userMessages = messages.filter((message): message is SessionMessage.User => message.type === "user")
      const assistantMessages = messages.filter(
        (message): message is SessionMessage.Assistant => message.type === "assistant",
      )
      const substantiveUsers = userMessages.filter((message) => isSubstantiveUserText(message.text))
      if (substantiveUsers.length === 0) return

      const reasoning = assistantMessages.flatMap((message) =>
        message.content.filter((item): item is SessionMessage.AssistantReasoning => item.type === "reasoning"),
      )
      const tools = assistantMessages.flatMap((message) =>
        message.content.filter((item): item is SessionMessage.AssistantTool => item.type === "tool"),
      )

      let promptingMs = 0
      let dormantMs = 0
      let correctionLagMs = 0
      let executionMs = 0
      let lastAssistantCompletedAt: number | undefined

      for (const message of messages) {
        if (message.type === "assistant") {
          const completedAt =
            message.time.completed !== undefined
              ? DateTime.toEpochMillis(message.time.completed)
              : DateTime.toEpochMillis(message.time.created)
          executionMs += Math.max(0, completedAt - DateTime.toEpochMillis(message.time.created))
          lastAssistantCompletedAt = completedAt
          continue
        }
        if (message.type !== "user" || lastAssistantCompletedAt === undefined) continue
        const gap = Math.max(0, DateTime.toEpochMillis(message.time.created) - lastAssistantCompletedAt)
        if (gap <= ACTIVE_PROMPT_GAP_MS) promptingMs += gap
        else dormantMs += gap
        if (isLikelyCorrection(message.text)) correctionLagMs += gap
      }

      const repeatedToolPatterns = summarizePatternCounts(tools.map(toolSignature))
      const repeatedReasoningPatterns = summarizePatternCounts(
        reasoning.map((item) => extractReasoningHeadline(item.text)).filter((item) => item.length > 0),
      )
      const featureRequestCountProxy = Math.max(
        1,
        substantiveUsers.filter((message) => !isLikelyCorrection(message.text)).length,
      )
      const metrics: SessionDreamMetrics = {
        user_turns: substantiveUsers.length,
        assistant_turns: assistantMessages.length,
        tool_calls: tools.length,
        tool_failures: tools.filter((tool) => tool.state.status === "error").length,
        provider_errors: assistantMessages.filter((message) => message.finish === "error" || message.error).length,
        prompting_ms: promptingMs,
        dormant_ms: dormantMs,
        execution_ms: executionMs,
        correction_lag_ms: correctionLagMs,
        elapsed_ms: Math.max(0, lastConversationTimestamp(assistantMessages, substantiveUsers) - DateTime.toEpochMillis(substantiveUsers[0].time.created)),
        tokens_input: assistantMessages.reduce((sum, message) => sum + (message.tokens?.input ?? 0), 0),
        tokens_output: assistantMessages.reduce((sum, message) => sum + (message.tokens?.output ?? 0), 0),
        tokens_reasoning: assistantMessages.reduce((sum, message) => sum + (message.tokens?.reasoning ?? 0), 0),
        correction_turns: substantiveUsers.filter((message) => isLikelyCorrection(message.text)).length,
        repeated_search_cycles: tools.filter((tool) => isSearchLikeTool(tool)).length,
        repeated_tool_patterns: repeatedToolPatterns.reduce((sum, item) => sum + item.count - 1, 0),
        repeated_reasoning_patterns: repeatedReasoningPatterns.reduce((sum, item) => sum + item.count - 1, 0),
        feature_request_count_proxy: featureRequestCountProxy,
        user_messages_per_feature_proxy: Number((substantiveUsers.length / featureRequestCountProxy).toFixed(2)),
      }
      const summary = deterministicSummary({
        metrics,
        substantiveUsers,
        repeatedToolPatterns,
        repeatedReasoningPatterns,
        evidenceMessageIDs: assistantMessages.slice(0, 12).map((message) => message.id),
      })
      const latestSeq = Math.max(messages.length - 1, 0)
      return { metrics, summary, latestSeq }
    }

    const llmSummaryLayer = Effect.fn("SessionDream.llmSummary")(function* (input: {
      enabled: boolean
      session: SessionSchema.Info
      analysis: Analysis
    }) {
      if (!input.enabled)
        return {
          status: "skipped" as const,
          reason: "LLM layer disabled",
        }
      const model = yield* SessionRunnerModel.Service.pipe(
        Effect.flatMap((service) => service.resolve(input.session)),
        Effect.provide(locations.get(input.session.location)),
      )
      const response = yield* LLM.generateObject({
        model,
        generation: { temperature: 0.2 },
        system: [
          "You are generating a private developer productivity reflection for a coding-agent session.",
          "Use only the provided evidence.",
          "Do not claim access to hidden chain-of-thought.",
          "Visible reasoning snippets are allowed because they were persisted into session history.",
          "Keep every item short and concrete.",
        ].join(" "),
        prompt: JSON.stringify(
          {
            metrics: input.analysis.metrics,
            deterministic_summary: input.analysis.summary,
          },
          null,
          2,
        ),
        schema: LLMOutput,
      }).pipe(Effect.provideService(LLMClient.Service, llm))
      return {
        status: "complete" as const,
        summary: Array.from(response.object.summary),
        repeated_patterns: Array.from(response.object.repeated_patterns),
        coaching: Array.from(response.object.coaching),
        caveats: Array.from(response.object.caveats),
      }
    })

    const analyze = Effect.fn("SessionDream.analyze")(function* (
      sessionID: SessionSchema.ID,
      trigger: "idle" | "turn-threshold" | "manual",
    ) {
      const enabled = Flag.OPENCODE_DREAM_ENABLED || trigger === "manual"
      if (!enabled) return
      const session = yield* store.get(sessionID)
      if (!session) return
      const messages = yield* store.context(sessionID)
      const analysis = analyzeMessages(messages)
      if (!analysis) return
      const latestMessage = yield* db
        .select({ seq: SessionMessageTable.seq })
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, sessionID))
        .orderBy(desc(SessionMessageTable.seq))
        .limit(1)
        .get()
        .pipe(Effect.orDie)
      const latestSeq = latestMessage?.seq ?? analysis.latestSeq
      const latest = yield* dreams.state(sessionID)
      if (latest?.last_dream_seq !== null && latest?.last_dream_seq !== undefined && latestSeq <= latest.last_dream_seq)
        return
      const llmSummary = yield* llmSummaryLayer({
        enabled: Flag.OPENCODE_DREAM_LLM,
        session,
        analysis: { ...analysis, latestSeq },
      }).pipe(
        Effect.catch((error) =>
          Effect.succeed({
            status: "failed" as const,
            reason: error instanceof Error ? error.message : String(error),
          }),
        ),
      )
      const now = Date.now()
      const record: SessionDreamRecord = {
        id: `drm_${crypto.randomUUID().replaceAll("-", "")}`,
        session_id: sessionID,
        trigger,
        version: DREAM_VERSION,
        metrics: analysis.metrics,
        summary:
          llmSummary === undefined ? analysis.summary : { ...analysis.summary, llm: llmSummary },
        source: {
          latest_seq: latestSeq,
          analyzed_message_ids: analysis.summary.evidence_message_ids,
          generator: "core/deterministic-v1",
        },
        time_created: now,
        time_started: now,
        time_finished: now,
        error: null,
      }
      yield* dreams.save(record)
      yield* dreams.updateState({
        session_id: sessionID,
        last_dream_seq: latestSeq,
        last_run_at: now,
      })
      return record
    })

    return Service.of({
      maybeRunOnIdle: (sessionID) =>
        analyze(sessionID, "idle").pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              console.error("Failed to run idle dream", sessionID, error)
            }).pipe(Effect.asVoid),
          ),
          Effect.asVoid,
        ),
      analyze,
      latest: dreams.latest,
      list: dreams.list,
    })
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(SessionDreamStore.defaultLayer))

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [Database.node, SessionDreamStore.node, SessionStore.node, LocationServiceMap.node, llmClient],
})

function deterministicSummary(input: {
  metrics: SessionDreamMetrics
  substantiveUsers: SessionMessage.User[]
  repeatedToolPatterns: SessionDreamPatternCount[]
  repeatedReasoningPatterns: SessionDreamPatternCount[]
  evidenceMessageIDs: string[]
}): SessionDreamSummary {
  const overview = [
    `Processed ${input.metrics.user_turns} substantive user turns, ${input.metrics.assistant_turns} assistant turns, and ${input.metrics.tool_calls} tool calls.`,
    `Time split: ${formatDuration(input.metrics.prompting_ms)} active prompting, ${formatDuration(input.metrics.execution_ms)} execution, ${formatDuration(input.metrics.dormant_ms)} dormant.`,
    `Token split: ${input.metrics.tokens_input} input, ${input.metrics.tokens_output} output, ${input.metrics.tokens_reasoning} visible reasoning tokens.`,
  ]
  const friction = new Array<string>()
  const suggestions = new Array<string>()

  if (input.metrics.correction_turns >= 2) {
    friction.push(`The session needed ${input.metrics.correction_turns} corrective user turns after the initial request.`)
    suggestions.push("State acceptance criteria, target files, and the expected end state in the first prompt.")
  }
  if (input.metrics.repeated_tool_patterns >= 3) {
    friction.push("The agent repeated similar tool patterns multiple times before converging.")
    suggestions.push("Point the agent at the likely package or file cluster before asking it to explore broadly.")
  }
  if (input.metrics.repeated_reasoning_patterns >= 2) {
    friction.push("The visible reasoning traces repeated similar investigation loops.")
    suggestions.push("When the agent is stuck, restate the goal as a narrower decision or file-level task.")
  }
  if (input.metrics.prompting_ms > input.metrics.execution_ms && input.metrics.user_turns > 1) {
    friction.push("More time was spent in active prompt iteration than in agent execution.")
    suggestions.push("Batch follow-up constraints together instead of drip-feeding them across multiple turns.")
  }
  if (input.metrics.tokens_reasoning > input.metrics.tokens_output * 2 && input.metrics.tokens_output > 0) {
    friction.push("Reasoning token usage was materially higher than answer output.")
    suggestions.push("Ask for a concrete plan or direct edit target first when the task is already well-scoped.")
  }
  if (friction.length === 0) {
    friction.push("The session was relatively direct; most cost came from normal exploration and tool execution.")
    suggestions.push("Reuse the same structure: concise request, concrete target, and fast feedback.")
  }

  return {
    overview,
    friction,
    suggestions,
    evidence_message_ids: input.evidenceMessageIDs,
    repeated_tool_patterns: input.repeatedToolPatterns.slice(0, 8),
    repeated_reasoning_patterns: input.repeatedReasoningPatterns.slice(0, 8),
  }
}

function formatDuration(ms: number) {
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const remainder = seconds % 60
  return remainder === 0 ? `${minutes}m` : `${minutes}m ${remainder}s`
}

function lastConversationTimestamp(assistantMessages: SessionMessage.Assistant[], userMessages: SessionMessage.User[]) {
  const assistant = assistantMessages.at(-1)
  if (assistant?.time.completed !== undefined) return DateTime.toEpochMillis(assistant.time.completed)
  if (assistant) return DateTime.toEpochMillis(assistant.time.created)
  return DateTime.toEpochMillis(userMessages.at(-1)?.time.created ?? userMessages[0].time.created)
}

function isLikelyCorrection(text: string) {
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
  ].some((pattern) => normalized.includes(pattern))
}

function isSubstantiveUserText(text: string) {
  const normalized = normalizeWhitespace(text)
  if (normalized.length < 4) return false
  return !/^[0-9a-f-]{20,}$/i.test(normalized)
}

function normalizeWhitespace(text: string) {
  return text.replace(/\s+/g, " ").trim()
}

function extractReasoningHeadline(text: string) {
  const heading = text.match(/\*\*([^*]+)\*\*/)
  if (heading) return normalizeWhitespace(heading[1]).toLowerCase()
  const first = text.split("\n").find((line) => line.trim().length > 0)
  return first ? normalizeWhitespace(first).toLowerCase() : ""
}

function normalizeCommand(command: string) {
  return normalizeWhitespace(command)
    .replace(/\/Users\/[^\s]+/g, "<path>")
    .replace(/\b[0-9a-f]{8,}\b/gi, "<id>")
}

function toolSignature(tool: SessionMessage.AssistantTool) {
  if (tool.state.status === "pending") return tool.name
  const command = "command" in tool.state.input ? tool.state.input.command : undefined
  return typeof command === "string" && command.length > 0 ? `${tool.name}:${normalizeCommand(command)}` : tool.name
}

function isSearchLikeTool(tool: SessionMessage.AssistantTool) {
  if (tool.name === "read" || tool.name === "grep" || tool.name === "glob") return true
  if (tool.state.status === "pending") return false
  const command = "command" in tool.state.input ? tool.state.input.command : undefined
  return typeof command === "string" && /\b(ls|find|rg|grep|cat)\b/.test(command)
}

function summarizePatternCounts(values: string[]) {
  const counts = new Map<string, number>()
  for (const value of values) {
    counts.set(value, (counts.get(value) ?? 0) + 1)
  }
  return [...counts.entries()]
    .filter((entry) => entry[1] > 1)
    .sort((left, right) => right[1] - left[1])
    .map(([value, count]) => ({ value, count }))
}
