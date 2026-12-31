-- Lightweight external delivery anchors (GitHub Issues, PRs, Lody sessions) on Tasks.
ALTER TABLE ai_conversations
  ADD COLUMN IF NOT EXISTS delivery_links JSONB NOT NULL DEFAULT '[]'::jsonb;
