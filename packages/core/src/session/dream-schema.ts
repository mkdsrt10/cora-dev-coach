import type { SessionSchema } from "./schema"

export type SessionDreamTrigger = "idle" | "turn-threshold" | "manual"

export type SessionDreamLLMSummary =
  | {
      status: "complete"
      summary: string[]
      repeated_patterns: string[]
      coaching: string[]
      caveats: string[]
    }
  | {
      status: "failed" | "skipped"
      reason: string
    }

export type SessionDreamMetrics = {
  user_turns: number
  assistant_turns: number
  tool_calls: number
  tool_failures: number
  provider_errors: number
  prompting_ms: number
  dormant_ms: number
  execution_ms: number
  correction_lag_ms: number
  elapsed_ms: number
  tokens_input: number
  tokens_output: number
  tokens_reasoning: number
  correction_turns: number
  repeated_search_cycles: number
  repeated_tool_patterns: number
  repeated_reasoning_patterns: number
  feature_request_count_proxy: number
  user_messages_per_feature_proxy: number | null
}

export type SessionDreamPatternCount = {
  value: string
  count: number
}

export type SessionDreamSummary = {
  overview: string[]
  friction: string[]
  suggestions: string[]
  evidence_message_ids: string[]
  repeated_tool_patterns: SessionDreamPatternCount[]
  repeated_reasoning_patterns: SessionDreamPatternCount[]
  llm?: SessionDreamLLMSummary
}

export type SessionDreamSource = {
  latest_seq: number
  analyzed_message_ids: string[]
  generator: "core/deterministic-v1"
}

export type SessionDreamRecord = {
  id: string
  session_id: SessionSchema.ID
  trigger: SessionDreamTrigger
  version: string
  metrics: SessionDreamMetrics
  summary: SessionDreamSummary
  source: SessionDreamSource
  time_created: number
  time_started: number
  time_finished: number
  error?: string | null
}

export type SessionDreamState = {
  session_id: SessionSchema.ID
  last_dream_seq: number | null
  last_run_at: number | null
}
