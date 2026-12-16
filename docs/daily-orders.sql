CREATE TABLE IF NOT EXISTS dashboard_daily_order_delivery (
 report_date date PRIMARY KEY, claimed_at timestamptz NOT NULL DEFAULT now(), sent_at timestamptz
);
