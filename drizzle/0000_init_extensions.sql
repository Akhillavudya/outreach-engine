-- Custom migration: database prerequisites.
--
-- Local dev gets these from scripts/init-db.sql, but a hosted database (Neon
-- free tier, a CI service container) never runs that file. Putting them in
-- migration 0000 means every environment has the same capabilities before the
-- first table lands in Phase 1.
--
-- citext   → case-insensitive uniqueness on companies.domain and leads.email
-- pgcrypto → digest() for the suppression email hash, gen_random_uuid()

CREATE EXTENSION IF NOT EXISTS citext;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS pgcrypto;
