import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20260628160000_session_dream",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`session_dream\` (
          \`id\` text PRIMARY KEY,
          \`session_id\` text NOT NULL,
          \`trigger\` text NOT NULL,
          \`version\` text NOT NULL,
          \`metrics\` text NOT NULL,
          \`summary\` text NOT NULL,
          \`source\` text NOT NULL,
          \`time_created\` integer NOT NULL,
          \`time_started\` integer NOT NULL,
          \`time_finished\` integer NOT NULL,
          \`error\` text,
          CONSTRAINT \`fk_session_dream_session_id_session_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_dream_state\` (
          \`session_id\` text PRIMARY KEY,
          \`last_dream_seq\` integer,
          \`last_run_at\` integer,
          CONSTRAINT \`fk_session_dream_state_session_id_session_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(
        `CREATE INDEX \`session_dream_session_time_created_idx\` ON \`session_dream\` (\`session_id\`,\`time_created\`);`,
      )
      yield* tx.run(
        `CREATE INDEX \`session_dream_session_trigger_time_created_idx\` ON \`session_dream\` (\`session_id\`,\`trigger\`,\`time_created\`);`,
      )
    })
  },
} satisfies DatabaseMigration.Migration
