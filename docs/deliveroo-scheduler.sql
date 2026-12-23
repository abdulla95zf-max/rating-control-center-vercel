-- Deliveroo dispatch claims. Additive; apply manually before setting DELIVEROO_SCHEDULER_ENABLED=1.
-- One row per Dubai business date (the day of the 09:00 tick) and workflow.
CREATE TABLE IF NOT EXISTS dashboard_deliveroo_scheduler(
 business_date date NOT NULL,
 workflow text NOT NULL CHECK(workflow IN('operations','ratings')),
 state text NOT NULL CHECK(state IN('DISPATCHING','ACCEPTED','UNKNOWN','REJECTED','DEFERRED')),
 run_id text,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(business_date,workflow)
);
