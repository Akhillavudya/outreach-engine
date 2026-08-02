/**
 * Unit-test bootstrap.
 *
 * Unit tests must never reach a database or the network, so we install a
 * minimal, obviously-fake environment — note the unroutable database port.
 * Any test that needs real values should pass them explicitly rather than
 * depend on what is set here.
 *
 * NODE_ENV is set to "test" by Vitest itself and is read-only in Next's types.
 */

const FAKE_KEY_32 = Buffer.alloc(32, 7).toString("base64");

process.env.DATABASE_URL ??= "postgresql://unit:unit@127.0.0.1:1/unit";
process.env.AUTH_SECRET ??= FAKE_KEY_32;
process.env.ENCRYPTION_KEY ??= FAKE_KEY_32;
process.env.UNSUBSCRIBE_SECRET ??= FAKE_KEY_32;
process.env.LLM_PROVIDER ??= "ollama";
process.env.NEXT_PUBLIC_APP_URL ??= "http://localhost:3000";
