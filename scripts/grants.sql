-- Run once after migrating, as the schema owner. These are server-side logins.
GRANT USAGE ON SCHEMA automation TO automation_app, analytics_ro;
GRANT SELECT ON ALL TABLES IN SCHEMA automation TO analytics_ro;
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA automation TO automation_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA automation TO automation_app;
REVOKE EXECUTE ON ALL ROUTINES IN SCHEMA automation FROM PUBLIC;
GRANT EXECUTE ON ALL ROUTINES IN SCHEMA automation TO automation_app;
