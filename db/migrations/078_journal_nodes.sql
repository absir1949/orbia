-- Phase 2: Native Outliner Journal backed by a PostgreSQL node tree.
-- Each user has a continuous daily stream of structured outline nodes with
-- nesting, folding, todo states, fractional ordering, and live Task links.

CREATE TABLE IF NOT EXISTS journal_nodes (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  parent_id UUID REFERENCES journal_nodes(id) ON DELETE CASCADE,
  position DOUBLE PRECISION NOT NULL DEFAULT 0,
  content TEXT NOT NULL DEFAULT '',
  todo_status TEXT CHECK (todo_status IS NULL OR todo_status IN ('todo', 'done')),
  collapsed BOOLEAN NOT NULL DEFAULT FALSE,
  task_id UUID REFERENCES ai_conversations(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_journal_nodes_user_date_pos
  ON journal_nodes (user_id, date DESC, parent_id, position ASC);

CREATE INDEX IF NOT EXISTS idx_journal_nodes_parent
  ON journal_nodes (parent_id, position ASC);
