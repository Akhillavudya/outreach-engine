-- Optional native development setup. Run with psql against an EMPTY dev DB
-- after creating the outreach role. Migrations also install the extensions.
-- Never execute this file against production.
--
-- citext backs the case-insensitive uniqueness the data model needs on
-- companies.domain and leads.email (Section 4). pgcrypto gives us gen_random_*
-- and digest() for the suppression email hash.
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Integration tests run against a physically separate database rather than a
-- schema, so a botched migration in a test run cannot touch dev data.
CREATE DATABASE outreach_test OWNER outreach;
\connect outreach_test
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
