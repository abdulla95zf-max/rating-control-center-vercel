-- Keeta Daily Orders dispatch ledger. Additive; apply manually before enabling KEETA_SCHEDULER_ENABLED.
-- One row per Dubai report date and slot: at most one initial dispatch and one recovery.
CREATE TABLE IF NOT EXISTS dashboard_keeta_scheduler(
 target_date date NOT NULL,
 slot text NOT NULL CHECK(slot IN('initial','recovery')),
 state text NOT NULL CHECK(state IN('DISPATCHING','ACCEPTED','UNKNOWN','REJECTED','DEFERRED')),
 accounts text NOT NULL,
 run_id text,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(target_date,slot)
);

-- Written by the Daily Orders runner (one row per account and run), read by RCC to decide recovery.
-- Without this table no account is retried after an accepted initial run.
CREATE TABLE IF NOT EXISTS keeta_daily_order_outcomes(
 target_date date NOT NULL,
 scheduler_slot timestamptz NOT NULL,
 account_key text NOT NULL,
 outcome text NOT NULL,
 recorded_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(target_date,scheduler_slot,account_key)
);
