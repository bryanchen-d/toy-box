/** Install the current tables whose meaning is owned by Workers. */
export async function initializeWorkerSchema(db: Bun.SQL): Promise<void> {
  await db.unsafe(`
    CREATE TABLE IF NOT EXISTS workers (
      session_id        TEXT PRIMARY KEY,
      created_at        INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)),
      worker_type       TEXT NOT NULL
        CHECK (worker_type IN ('session', 'file', 'app', 'team', 'inbox')),
      parent_session_id TEXT,
      file_path         TEXT,
      app_id            TEXT,
      team_id        TEXT,
      ephemeral         INTEGER NOT NULL
        CHECK (ephemeral IN (0, 1)),
      name              TEXT,
      metadata          TEXT CHECK (metadata IS NULL OR json_valid(metadata)),
      CHECK ((parent_session_id IS NOT NULL) = (worker_type IN ('session', 'file'))),
      CHECK ((file_path IS NOT NULL) = (worker_type = 'file')),
      CHECK ((app_id IS NOT NULL) = (worker_type = 'app')),
      CHECK ((team_id IS NOT NULL) = (worker_type = 'team')),
      CHECK (worker_type <> 'inbox' OR ephemeral = 0)
    );

    CREATE INDEX IF NOT EXISTS idx_workers_parent_session_id
      ON workers(parent_session_id);

    CREATE INDEX IF NOT EXISTS idx_workers_app_id
      ON workers(app_id);

    CREATE INDEX IF NOT EXISTS idx_workers_team_id
      ON workers(team_id, session_id);

    CREATE INDEX IF NOT EXISTS idx_workers_type_created
      ON workers(worker_type, created_at DESC, session_id);

    -- Every sub session an owner created, kept after it closes so its use can be counted.
    -- The owner's team and the node are recorded at creation, since both can disappear.
    CREATE TABLE IF NOT EXISTS sub_session_history (
      session_id        TEXT PRIMARY KEY,
      owner_session_id  TEXT NOT NULL,
      team_id           TEXT,
      node              TEXT,
      name              TEXT,
      created_at        INTEGER NOT NULL,
      closed_at         INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_sub_session_history_created
      ON sub_session_history(created_at);

    -- What quarantined sub sessions submitted, kept after they close until the user reviews them.
    CREATE TABLE IF NOT EXISTS sub_session_outputs (
      id                INTEGER PRIMARY KEY,
      session_id        TEXT NOT NULL,
      name              TEXT,
      team_id           TEXT NOT NULL,
      owner_session_id  TEXT NOT NULL,
      deliver_to        TEXT NOT NULL,
      fields            TEXT NOT NULL CHECK (json_valid(fields)),
      output_values     TEXT NOT NULL CHECK (json_valid(output_values)),
      external_writes   TEXT NOT NULL CHECK (json_valid(external_writes)),
      status            TEXT NOT NULL CHECK (status IN ('pending', 'handed_over', 'rejected')),
      handed_to         TEXT,
      created_at        INTEGER NOT NULL,
      decided_at        INTEGER,
      CHECK ((handed_to IS NOT NULL) = (status = 'handed_over')),
      CHECK ((decided_at IS NOT NULL) = (status <> 'pending'))
    );

    CREATE INDEX IF NOT EXISTS idx_sub_session_outputs_team
      ON sub_session_outputs(team_id, created_at DESC);
  `);
}
