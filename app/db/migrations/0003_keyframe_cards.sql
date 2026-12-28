-- Keyframe cards (materials) are separate from keyframe images (generated results).
-- A card holds prompt/refs/segment link; each card has at most ONE image row
-- (keyframes.card_id is unique when present).  This keeps the keyframe list
-- count equal to the number of material cards instead of growing on re-runs.
CREATE TABLE IF NOT EXISTS keyframe_cards (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  segment_id TEXT REFERENCES segments(id) ON DELETE SET NULL,
  title TEXT NOT NULL DEFAULT '',
  prompt_text TEXT NOT NULL DEFAULT '',
  refs_json TEXT NOT NULL DEFAULT '[]',
  params_json TEXT NOT NULL DEFAULT '{}',
  idx INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

ALTER TABLE keyframes ADD COLUMN card_id TEXT;

CREATE INDEX IF NOT EXISTS idx_keyframe_cards_project ON keyframe_cards(project_id);
CREATE INDEX IF NOT EXISTS idx_keyframe_cards_segment ON keyframe_cards(segment_id);
CREATE INDEX IF NOT EXISTS idx_keyframes_card ON keyframes(card_id);
-- One generated image per card (unique only when card_id is set, so imported
-- legacy rows without a card remain valid).
CREATE UNIQUE INDEX IF NOT EXISTS uq_keyframes_card ON keyframes(card_id) WHERE card_id IS NOT NULL;
