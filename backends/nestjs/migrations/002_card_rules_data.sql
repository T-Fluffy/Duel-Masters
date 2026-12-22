ALTER TABLE cards
    ADD COLUMN rules_data jsonb NOT NULL DEFAULT '{}'::jsonb;
