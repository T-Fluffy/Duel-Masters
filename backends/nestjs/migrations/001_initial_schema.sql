CREATE TABLE cards (
    id text PRIMARY KEY,
    name varchar(128),
    civilization varchar(32),
    card_type text NOT NULL DEFAULT 'Creature',
    mana_cost integer NOT NULL DEFAULT 1,
    mana_number integer NOT NULL DEFAULT 1,
    power integer,
    race text,
    image_path text NOT NULL DEFAULT '',
    keywords text[] NOT NULL DEFAULT '{}',
    script_effect_id text NOT NULL DEFAULT 'VANILLA'
);

CREATE TABLE users (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    username text NOT NULL UNIQUE,
    email text NOT NULL UNIQUE,
    password_hash text NOT NULL
);

CREATE TABLE decks (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX decks_user_updated_idx ON decks (user_id, updated_at DESC);

CREATE TABLE deck_cards (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    deck_id uuid NOT NULL REFERENCES decks(id) ON DELETE CASCADE,
    card_id text NOT NULL REFERENCES cards(id) ON DELETE RESTRICT,
    count integer NOT NULL DEFAULT 1
);
CREATE INDEX deck_cards_deck_idx ON deck_cards (deck_id);

CREATE TABLE player_profiles (
    user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    country text NOT NULL DEFAULT '',
    avatar_base64 text NOT NULL DEFAULT '',
    background_base64 text NOT NULL DEFAULT '',
    favourite_deck_id uuid,
    nickname varchar(64) NOT NULL UNIQUE,
    date_of_birth timestamptz,
    bio varchar(500) NOT NULL DEFAULT '',
    rating integer NOT NULL DEFAULT 1000,
    online_wins integer NOT NULL DEFAULT 0,
    online_losses integer NOT NULL DEFAULT 0,
    updated_at_utc timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE match_records (
    code varchar(16) PRIMARY KEY,
    host_user_id uuid,
    host_name text NOT NULL DEFAULT '',
    host_deck_id uuid,
    joiner_user_id uuid,
    joiner_name text NOT NULL DEFAULT '',
    joiner_deck_id uuid,
    created_at_utc timestamptz NOT NULL DEFAULT now(),
    finished_at_utc timestamptz,
    winner_side text,
    is_ranked boolean NOT NULL DEFAULT false,
    snapshot_json jsonb,
    snapshot_revision bigint NOT NULL DEFAULT 0
);
CREATE INDEX match_records_created_idx ON match_records (created_at_utc);

CREATE TABLE match_rounds (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    match_code varchar(16) NOT NULL REFERENCES match_records(code) ON DELETE CASCADE,
    round_number integer NOT NULL,
    host_user_id uuid,
    host_deck_id uuid,
    joiner_user_id uuid,
    joiner_deck_id uuid,
    started_at_utc timestamptz NOT NULL DEFAULT now(),
    finished_at_utc timestamptz,
    winner_side text,
    is_ranked boolean NOT NULL DEFAULT false,
    CONSTRAINT match_rounds_match_round_unique UNIQUE (match_code, round_number)
);
CREATE INDEX match_rounds_started_idx ON match_rounds (started_at_utc);

CREATE TABLE duel_results (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    match_code varchar(16) NOT NULL,
    match_round_id uuid REFERENCES match_rounds(id) ON DELETE SET NULL,
    won boolean NOT NULL,
    deck_id uuid REFERENCES decks(id) ON DELETE SET NULL,
    played_at_utc timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT duel_results_round_user_unique UNIQUE (match_round_id, user_id)
);
CREATE INDEX duel_results_user_played_idx ON duel_results (user_id, played_at_utc DESC);
