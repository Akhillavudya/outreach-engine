import { customType, timestamp, uuid } from "drizzle-orm/pg-core";

import { uuidv7 } from "@/lib/uuid";

/**
 * Column helpers shared by every table.
 *
 * `PLAN.md` §4: "Every table has `id` (uuid v7), `createdAt`, `updatedAt`."
 * Defining that once means it cannot drift table to table.
 *
 * Column *names* are omitted throughout the schema — `casing: "snake_case"`
 * in `drizzle.config.ts` and in the `drizzle()` call derives them, so
 * `providerMessageId` becomes `provider_message_id` without it being written
 * out twice and risking a typo.
 */

/**
 * Case-insensitive text, backed by the `citext` extension installed in
 * migration 0000.
 *
 * Used for email and domain columns. `WHERE email = 'Ops@Example.com'` matches
 * a row stored as `ops@example.com`, and a unique index on the column blocks
 * the same address being imported twice in different casing — which `text`
 * would happily allow.
 */
export const citext = customType<{ data: string; driverData: string }>({
  dataType: () => "citext",
});

/**
 * Time-ordered uuid v7 primary key, generated in the application.
 *
 * A function rather than a shared constant: each table needs its own builder
 * instance.
 */
export function primaryId() {
  return uuid().primaryKey().$defaultFn(uuidv7);
}

/**
 * `createdAt` / `updatedAt`, spread into every table.
 *
 * `updatedAt` is maintained by Drizzle's `$onUpdate` rather than a Postgres
 * trigger, so it is visible in this file instead of hidden in a migration.
 * The consequence — a raw `UPDATE` outside the ORM will not touch it — is
 * acceptable because §2 confines raw SQL to named repository functions.
 */
export const timestamps = {
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
};
