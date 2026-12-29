-- Keeps the statements that follow, which contain passwords, out of the server log and
-- pg_stat_activity until the transaction ends, including when a statement fails.
-- log_transaction_sample_rate is set in begin.sql.
SET LOCAL log_statement = 'none';
SET LOCAL log_min_error_statement = 'panic';
SET LOCAL log_min_duration_statement = -1;
SET LOCAL log_min_duration_sample = -1;
SET LOCAL debug_print_parse = off;
SET LOCAL debug_print_rewritten = off;
SET LOCAL debug_print_plan = off;
SET LOCAL track_activities = off;
