ALTER TABLE match_records
  ADD COLUMN IF NOT EXISTS is_bot_match boolean NOT NULL DEFAULT false;
