-- Create application role idempotently.
-- Audit DB-02: the development login password only exists when a superuser runs this (local
-- Docker / test databases). On managed PostgreSQL (Neon), where the owner is not a superuser and
-- a weak password is rejected, documind_app is created NOLOGIN: it is only a SET ROLE target
-- there (migrate.js also forces NOLOGIN in production). Superuser behaviour is unchanged, so the
-- earlier checksum stays valid (migrate.js EQUIVALENT_CHECKSUMS).
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'documind_app') THEN
    IF (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user) THEN
      CREATE ROLE documind_app WITH LOGIN PASSWORD 'app_password';
    ELSE
      CREATE ROLE documind_app WITH NOLOGIN;
    END IF;
  END IF;
END
$$;

-- Grant permissions
GRANT USAGE ON SCHEMA public TO documind_app;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO documind_app;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO documind_app;

-- Ensure future tables also get permissions
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL PRIVILEGES ON TABLES TO documind_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL PRIVILEGES ON SEQUENCES TO documind_app;
