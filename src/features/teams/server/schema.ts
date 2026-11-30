/** Install the current tables whose meaning is owned by Teams. */
export async function initializeTeamSchema(db: Bun.SQL): Promise<void> {
  await db.unsafe(`
    CREATE TABLE IF NOT EXISTS teams (
      id              TEXT PRIMARY KEY,
      name            TEXT NOT NULL,
      avatar          TEXT CHECK (avatar IS NULL OR json_valid(avatar)),
      paused          INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
      purpose         TEXT,
      directory       TEXT,
      model           TEXT NOT NULL CHECK (json_valid(model)),
      -- The counter behind t<N> task IDs; it never decreases, so removed numbers aren't reused.
      last_task_number INTEGER NOT NULL DEFAULT 0
        CHECK (typeof(last_task_number) = 'integer' AND last_task_number >= 0),
      preview         TEXT CHECK (preview IS NULL OR json_valid(preview)),
      canvas_artifact_id TEXT,
      -- The agent each connector's unaddressed messages wake instead of the lead, by connector ID.
      connector_coordinators TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(connector_coordinators)),
      latest_sequence INTEGER NOT NULL DEFAULT 0
        CHECK (typeof(latest_sequence) = 'integer' AND latest_sequence >= 0),
      -- The newest message that involves the user: top-level, in a thread the user posted in, or a
      -- question for the user. Only these mark the team unread.
      attention_sequence INTEGER NOT NULL DEFAULT 0
        CHECK (typeof(attention_sequence) = 'integer' AND attention_sequence >= 0),
      revision        INTEGER NOT NULL DEFAULT 0
        CHECK (typeof(revision) = 'integer' AND revision >= 0),
      seen_through    INTEGER NOT NULL DEFAULT 0
        CHECK (typeof(seen_through) = 'integer' AND seen_through >= 0),
      -- The questions still waiting on the user, one per thread: [{ sequence, threadSequence?, agentId }].
      pending_requests TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(pending_requests)),
      completed_sequence INTEGER,
      updated_at      TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_teams_updated_at
      ON teams(updated_at DESC, id);

    -- One row per task. Its status alone decides whether it's open, so the grouping stays in the
    -- model rather than a constraint.
    CREATE TABLE IF NOT EXISTS team_tasks (
      team_id          TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      id               TEXT NOT NULL,
      parent_id        TEXT,
      position         INTEGER NOT NULL CHECK (typeof(position) = 'integer'),
      title            TEXT NOT NULL,
      description      TEXT,
      status           TEXT NOT NULL,
      -- When a scheduled task starts; set exactly while its status is scheduled.
      scheduled_at     TEXT,
      -- What a blocked task waits on; set only while its status is blocked.
      blocked_by       TEXT,
      -- Whether only the user can unblock it; set only while its status is blocked.
      blocked_on_user  INTEGER NOT NULL DEFAULT 0 CHECK (blocked_on_user IN (0, 1)),
      priority         TEXT NOT NULL CHECK (priority IN ('high', 'normal', 'low')),
      assignee_id      TEXT,
      -- The agent that opened it, or NULL for the user.
      opened_by        TEXT,
      artifact_id      TEXT,
      diff             TEXT CHECK (diff IS NULL OR json_valid(diff)),
      -- The root of the task's thread; empty until the task's next activity gives it one.
      thread_sequence  INTEGER,
      opened_at        TEXT NOT NULL,
      updated_at       TEXT NOT NULL,
      -- The agent that made its latest change, or NULL when no agent has, as for migrated tasks.
      updated_by       TEXT,
      closed_at        TEXT,
      -- When the assignee's last report asked to continue it; a change of status or assignee clears it.
      continue_at      TEXT,
      -- Reports in a row that asked to continue it, which a limit caps.
      continues        INTEGER NOT NULL DEFAULT 0 CHECK (typeof(continues) = 'integer' AND continues >= 0),
      -- Turns in a row woken for it that ended without reporting on it; only the first wakes again.
      unreported_turns INTEGER NOT NULL DEFAULT 0
        CHECK (typeof(unreported_turns) = 'integer' AND unreported_turns >= 0),
      PRIMARY KEY(team_id, id),
      FOREIGN KEY(team_id, parent_id) REFERENCES team_tasks(team_id, id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_team_tasks_parent
      ON team_tasks(team_id, parent_id, position);

    CREATE INDEX IF NOT EXISTS idx_team_tasks_continue_at
      ON team_tasks(continue_at) WHERE continue_at IS NOT NULL;

    CREATE INDEX IF NOT EXISTS idx_team_tasks_scheduled_at
      ON team_tasks(scheduled_at) WHERE scheduled_at IS NOT NULL;

    CREATE TABLE IF NOT EXISTS team_messages (
      id                   TEXT PRIMARY KEY,
      team_id           TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      sequence             INTEGER NOT NULL
        CHECK (typeof(sequence) = 'integer' AND sequence > 0),
      sender_type          TEXT NOT NULL CHECK (sender_type IN ('user', 'agent', 'connector', 'team', 'system')),
      sender_agent_id      TEXT,
      sender_connector_id  TEXT,
      -- Another team that addressed this one; sender_agent_id names its lead when the lead wrote it.
      sender_team_id       TEXT,
      content              TEXT NOT NULL
        CHECK (sender_type <> 'system' OR json_valid(content)),
      request              INTEGER NOT NULL DEFAULT 0 CHECK (request IN (0, 1)),
      attachments          TEXT CHECK (
        attachments IS NULL OR (sender_type <> 'system' AND json_valid(attachments))
      ),
      -- Where a connector's forwarded content came from.
      origin               TEXT CHECK (
        origin IS NULL OR (sender_type = 'connector' AND json_valid(origin))
      ),
      -- The agent whose message a connector's reply answers.
      asked_by             TEXT CHECK (asked_by IS NULL OR sender_type = 'connector'),
      -- A reply names the earlier top-level message that starts its thread. The server's notes
      -- reply in task threads too.
      thread_sequence      INTEGER CHECK (thread_sequence IS NULL OR thread_sequence < sequence),
      timestamp            TEXT NOT NULL,
      -- The lead asks the user anywhere, and an assignee in its own task's thread.
      CHECK (request = 0 OR sender_type = 'agent'),
      CHECK (
        (sender_type = 'agent' AND sender_agent_id IS NOT NULL) OR
        (sender_type = 'team' AND (sender_agent_id IS NULL OR sender_agent_id = sender_team_id)) OR
        (sender_type NOT IN ('agent', 'team') AND sender_agent_id IS NULL)
      ),
      CHECK ((sender_type = 'connector') = (sender_connector_id IS NOT NULL)),
      CHECK ((sender_type = 'team') = (sender_team_id IS NOT NULL)),
      UNIQUE(team_id, sequence)
    );

    CREATE INDEX IF NOT EXISTS idx_team_messages_sender
      ON team_messages(team_id, sender_type, sequence);

    CREATE INDEX IF NOT EXISTS idx_team_messages_thread
      ON team_messages(team_id, thread_sequence, sequence)
      WHERE thread_sequence IS NOT NULL;

    -- Each connector conversation lives in one team thread; either side may start it.
    CREATE TABLE IF NOT EXISTS team_connector_threads (
      connector_id     TEXT NOT NULL REFERENCES connectors(id) ON DELETE CASCADE,
      conversation_id  TEXT NOT NULL,
      team_id          TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      thread_sequence  INTEGER NOT NULL,
      PRIMARY KEY(connector_id, conversation_id),
      UNIQUE(connector_id, team_id, thread_sequence)
    );

    -- A conversation between two teams spans one thread on each side; each side records the other's.
    CREATE TABLE IF NOT EXISTS team_peer_threads (
      team_id               TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      thread_sequence       INTEGER NOT NULL,
      peer_team_id          TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      peer_thread_sequence  INTEGER NOT NULL,
      PRIMARY KEY(team_id, thread_sequence, peer_team_id)
    );

    CREATE TABLE IF NOT EXISTS team_message_reactions (
      team_id       TEXT NOT NULL,
      message_sequence INTEGER NOT NULL,
      agent_id         TEXT NOT NULL,
      reaction         TEXT NOT NULL
        CHECK (reaction IN ('done', 'agree', 'celebrate', 'love', 'laugh')),
      PRIMARY KEY(team_id, message_sequence, agent_id),
      FOREIGN KEY(team_id, message_sequence)
        REFERENCES team_messages(team_id, sequence) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS team_artifacts (
      team_id           TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      kind                 TEXT NOT NULL CHECK (kind IN ('session', 'machine')),
      session_id           TEXT,
      path                 TEXT NOT NULL,
      title                TEXT NOT NULL,
      created_at           TEXT NOT NULL,
      -- The user's arrangement, ascending; a new share takes a position before every other.
      position             INTEGER NOT NULL DEFAULT 0 CHECK (typeof(position) = 'integer'),
      archived             INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
      pinned               INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
      CHECK (
        (kind = 'session' AND session_id IS NOT NULL) OR
        (kind = 'machine' AND session_id IS NULL)
      )
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_team_artifacts_machine
      ON team_artifacts(team_id, path) WHERE kind = 'machine';

    CREATE UNIQUE INDEX IF NOT EXISTS idx_team_artifacts_session
      ON team_artifacts(team_id, session_id, path) WHERE kind = 'session';

    CREATE INDEX IF NOT EXISTS idx_team_artifacts_position
      ON team_artifacts(team_id, position);

    CREATE TABLE IF NOT EXISTS team_routines (
      id          TEXT PRIMARY KEY,
      team_id  TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      title       TEXT NOT NULL,
      schedule    TEXT NOT NULL,
      prompt      TEXT NOT NULL,
      agent_id    TEXT,
      next_at     TEXT NOT NULL,
      created_at  TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_team_routines_next_at
      ON team_routines(next_at);

    -- Proposed improvements; only the user resolves one, by applying or dismissing it.
    CREATE TABLE IF NOT EXISTS team_advice (
      id           TEXT PRIMARY KEY,
      team_id      TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      author_id    TEXT NOT NULL,
      title        TEXT NOT NULL,
      finding      TEXT NOT NULL,
      action       TEXT NOT NULL CHECK (json_valid(action)),
      status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'applied', 'dismissed')),
      created_at   TEXT NOT NULL,
      resolved_at  TEXT,
      CHECK ((status = 'open') = (resolved_at IS NULL))
    );

    CREATE INDEX IF NOT EXISTS idx_team_advice_team
      ON team_advice(team_id, status, created_at);

    -- Each time the team woke one of its agents, and whether that started a turn, steered the
    -- running turn, interrupted it, or waited behind it. Rows outlive membership, like authored
    -- messages.
    CREATE TABLE IF NOT EXISTS team_wakes (
      team_id           TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      agent_id          TEXT NOT NULL,
      at                TEXT NOT NULL,
      cause             TEXT NOT NULL
                        CHECK (cause IN ('message', 'routine', 'follow_up', 'task')),
      -- Who caused it, for a message or task change: an agent, connector, or team ID, or 'user'.
      author            TEXT,
      message_sequence  INTEGER,
      disposition       TEXT NOT NULL
                        CHECK (disposition IN ('started', 'steered', 'interrupted', 'queued'))
    );

    CREATE INDEX IF NOT EXISTS idx_team_wakes_team_at ON team_wakes(team_id, at);
  `);
}
