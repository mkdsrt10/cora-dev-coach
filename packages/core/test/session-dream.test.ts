import { describe, expect } from "bun:test"
import { Database } from "@opencode-ai/core/database/database"
import { Project } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { SessionDream } from "@opencode-ai/core/session/dream"
import { SessionDreamStore } from "@opencode-ai/core/session/dream-store"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { SessionMessageTable, SessionTable } from "@opencode-ai/core/session/sql"
import { SessionStore } from "@opencode-ai/core/session/store"
import { LocationServiceMap } from "@opencode-ai/core/location-service-map"
import { LLMClient } from "@opencode-ai/llm"
import type { LLMClientShape } from "@opencode-ai/llm"
import { DateTime, Effect, Layer, Schema, Stream } from "effect"
import { testEffect } from "./lib/effect"

const sessionID = SessionSchema.ID.make("ses_dream_test")

const llm = Layer.succeed(
  LLMClient.Service,
  LLMClient.Service.of({
    prepare: () => Effect.die("unused"),
    stream: (() => Stream.fail("unused")) as unknown as LLMClientShape["stream"],
    generate: () => Effect.die("unused"),
  }),
)

const locations = Layer.succeed(
  LocationServiceMap.Service,
  LocationServiceMap.Service.of({
    get: () => Layer.empty,
  } as never),
)

const dreams = SessionDream.layer.pipe(
  Layer.provide(locations),
  Layer.provide(llm),
  Layer.provide(SessionDreamStore.defaultLayer),
  Layer.provide(SessionStore.defaultLayer),
  Layer.provide(Database.defaultLayer),
)

const it = testEffect(
  Layer.mergeAll(Database.defaultLayer, SessionStore.defaultLayer, SessionDreamStore.defaultLayer, llm, locations, dreams),
)

function encodeMessage(message: SessionMessage.Message) {
  const encoded = Schema.encodeSync(SessionMessage.Message)(message)
  const { id, type, ...data } = encoded
  return {
    id: message.id,
    type: message.type,
    data,
  }
}

describe("SessionDream", () => {
  it.effect("stores a deterministic dream report for a visible V2 session", () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const dream = yield* SessionDream.Service
      const now = 1_700_000_000_000
      yield* db
        .insert(ProjectTable)
        .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(SessionTable)
        .values({
          id: sessionID,
          project_id: Project.ID.global,
          slug: "dream-test",
          directory: "/project",
          title: "dream test",
          version: "test",
          time_created: now,
          time_updated: now + 1,
        })
        .run()
        .pipe(Effect.orDie)

      const user1 = SessionMessage.User.make({
        id: SessionMessage.ID.create(),
        type: "user",
        text: "Please fix the session runner and edit packages/core/src/session/runner/llm.ts directly.",
        time: { created: DateTime.makeUnsafe(now + 10) },
      })
      const assistant1 = SessionMessage.Assistant.make({
        id: SessionMessage.ID.create(),
        type: "assistant",
        agent: "build",
        model: {
          providerID: ProviderV2.ID.make("fake"),
          id: ModelV2.ID.make("fake-model"),
          variant: ModelV2.VariantID.make("default"),
        },
        content: [
          SessionMessage.AssistantReasoning.make({
            type: "reasoning",
            id: "rsn_1",
            text: "**Investigating Session Runner** Looking through the session runner flow before editing.",
            time: { created: DateTime.makeUnsafe(now + 20), completed: DateTime.makeUnsafe(now + 30) },
          }),
          SessionMessage.AssistantTool.make({
            type: "tool",
            id: "call_1",
            name: "read",
            state: SessionMessage.ToolStateCompleted.make({
              status: "completed",
              input: { command: "cat packages/core/src/session/runner/llm.ts" },
              structured: {},
              content: [],
            }),
            time: { created: DateTime.makeUnsafe(now + 31), completed: DateTime.makeUnsafe(now + 35) },
          }),
          SessionMessage.AssistantTool.make({
            type: "tool",
            id: "call_2",
            name: "read",
            state: SessionMessage.ToolStateCompleted.make({
              status: "completed",
              input: { command: "cat packages/core/src/session/runner/model.ts" },
              structured: {},
              content: [],
            }),
            time: { created: DateTime.makeUnsafe(now + 36), completed: DateTime.makeUnsafe(now + 40) },
          }),
        ],
        finish: "tool-calls",
        tokens: { input: 100, output: 20, reasoning: 40, cache: { read: 0, write: 0 } },
        time: { created: DateTime.makeUnsafe(now + 20), completed: DateTime.makeUnsafe(now + 45) },
      })
      const user2 = SessionMessage.User.make({
        id: SessionMessage.ID.create(),
        type: "user",
        text: "No, keep it small and only touch llm.ts.",
        time: { created: DateTime.makeUnsafe(now + 60) },
      })
      const assistant2 = SessionMessage.Assistant.make({
        id: SessionMessage.ID.create(),
        type: "assistant",
        agent: "build",
        model: {
          providerID: ProviderV2.ID.make("fake"),
          id: ModelV2.ID.make("fake-model"),
          variant: ModelV2.VariantID.make("default"),
        },
        content: [
          SessionMessage.AssistantReasoning.make({
            type: "reasoning",
            id: "rsn_2",
            text: "**Investigating Session Runner** Narrowing the same investigation to llm.ts only.",
            time: { created: DateTime.makeUnsafe(now + 70), completed: DateTime.makeUnsafe(now + 80) },
          }),
          SessionMessage.AssistantTool.make({
            type: "tool",
            id: "call_3",
            name: "read",
            state: SessionMessage.ToolStateCompleted.make({
              status: "completed",
              input: { command: "cat packages/core/src/session/runner/llm.ts" },
              structured: {},
              content: [],
            }),
            time: { created: DateTime.makeUnsafe(now + 81), completed: DateTime.makeUnsafe(now + 85) },
          }),
          SessionMessage.AssistantTool.make({
            type: "tool",
            id: "call_4",
            name: "read",
            state: SessionMessage.ToolStateCompleted.make({
              status: "completed",
              input: { command: "cat packages/core/src/session/runner/llm.ts" },
              structured: {},
              content: [],
            }),
            time: { created: DateTime.makeUnsafe(now + 86), completed: DateTime.makeUnsafe(now + 90) },
          }),
        ],
        finish: "stop",
        tokens: { input: 80, output: 12, reasoning: 35, cache: { read: 0, write: 0 } },
        time: { created: DateTime.makeUnsafe(now + 70), completed: DateTime.makeUnsafe(now + 95) },
      })

      const messages = [user1, assistant1, user2, assistant2].map(encodeMessage)
      yield* db
        .insert(SessionMessageTable)
        .values(
          messages.map((message, index) => ({
            id: message.id,
            session_id: sessionID,
            type: message.type,
            seq: index,
            time_created: now + 10 + index,
            time_updated: now + 10 + index,
            data: message.data,
          })),
        )
        .run()
        .pipe(Effect.orDie)

      const record = yield* dream.analyze(sessionID, "manual")
      expect(record).toBeDefined()
      expect(record?.metrics.user_turns).toBe(2)
      expect(record?.metrics.tool_calls).toBe(4)
      expect(record?.metrics.repeated_tool_patterns).toBeGreaterThan(0)
      expect(record?.metrics.repeated_reasoning_patterns).toBeGreaterThan(0)
      expect(record?.summary.repeated_tool_patterns[0]?.count).toBeGreaterThanOrEqual(2)
      expect(record?.summary.repeated_reasoning_patterns[0]?.count).toBeGreaterThanOrEqual(2)

      const latest = yield* dream.latest(sessionID)
      expect(latest?.id).toBe(record?.id)
      expect(latest?.summary.repeated_tool_patterns[0]?.count).toBeGreaterThanOrEqual(2)
    }),
  )
})
