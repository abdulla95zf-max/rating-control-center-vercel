-- Noon Daily Orders dispatch ledger and run outcomes. Additive; apply manually, before any activation.
-- One row per Dubai report date and slot: at most one initial dispatch and one recovery.
CREATE TABLE IF NOT EXISTS dashboard_noon_scheduler(
 target_date date NOT NULL,
 slot text NOT NULL CHECK(slot IN('initial','recovery')),
 state text NOT NULL CHECK(state IN('DISPATCHING','ACCEPTED','UNKNOWN','REJECTED','DEFERRED')),
 run_id text,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(target_date,slot)
);

-- Claimed (RUNNING) and completed by the collector; read by RCC to decide recovery and by the guarded
-- native run. Without this table a scheduler slot collects nothing.
CREATE TABLE IF NOT EXISTS noon_daily_order_outcomes(
 target_date date NOT NULL,
 slot text NOT NULL CHECK(slot IN('initial','recovery')),
 outcome text NOT NULL,
 code text,
 yesterday_saved boolean NOT NULL DEFAULT false,
 login_allowed boolean NOT NULL DEFAULT false,
 started_at timestamptz NOT NULL DEFAULT now(),
 finished_at timestamptz,
 PRIMARY KEY(target_date,slot)
);
