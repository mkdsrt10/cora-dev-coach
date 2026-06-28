export * as SessionDreamStore from "./dream-store"

import { desc, eq } from "drizzle-orm"
import { Context, Effect, Layer } from "effect"
import { Database } from "../database/database"
import { makeGlobalNode } from "../effect/app-node"
import { SessionSchema } from "./schema"
import type { SessionDreamRecord, SessionDreamState } from "./dream-schema"
import { SessionDreamStateTable, SessionDreamTable } from "./sql"

export interface Interface {
  readonly latest: (sessionID: SessionSchema.ID) => Effect.Effect<SessionDreamRecord | undefined>
  readonly list: (sessionID: SessionSchema.ID, limit?: number) => Effect.Effect<SessionDreamRecord[]>
  readonly state: (sessionID: SessionSchema.ID) => Effect.Effect<SessionDreamState | undefined>
  readonly save: (record: SessionDreamRecord) => Effect.Effect<void>
  readonly updateState: (state: SessionDreamState) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/SessionDreamStore") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const db = (yield* Database.Service).db

    return Service.of({
      latest: Effect.fn("SessionDreamStore.latest")(function* (sessionID) {
        return yield* db
          .select()
          .from(SessionDreamTable)
          .where(eq(SessionDreamTable.session_id, sessionID))
          .orderBy(desc(SessionDreamTable.time_created))
          .limit(1)
          .get()
          .pipe(Effect.orDie)
      }),
      list: Effect.fn("SessionDreamStore.list")(function* (sessionID, limit = 20) {
        return yield* db
          .select()
          .from(SessionDreamTable)
          .where(eq(SessionDreamTable.session_id, sessionID))
          .orderBy(desc(SessionDreamTable.time_created))
          .limit(limit)
          .all()
          .pipe(Effect.orDie)
      }),
      state: Effect.fn("SessionDreamStore.state")(function* (sessionID) {
        return yield* db
          .select()
          .from(SessionDreamStateTable)
          .where(eq(SessionDreamStateTable.session_id, sessionID))
          .get()
          .pipe(Effect.orDie)
      }),
      save: Effect.fn("SessionDreamStore.save")(function* (record) {
        yield* db.insert(SessionDreamTable).values([record]).run().pipe(Effect.orDie)
      }),
      updateState: Effect.fn("SessionDreamStore.updateState")(function* (state) {
        yield* db
          .insert(SessionDreamStateTable)
          .values(state)
          .onConflictDoUpdate({
            target: SessionDreamStateTable.session_id,
            set: {
              last_dream_seq: state.last_dream_seq,
              last_run_at: state.last_run_at,
            },
          })
          .run()
          .pipe(Effect.orDie)
      }),
    })
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(Database.defaultLayer))

export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node] })
