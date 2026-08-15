/**
 * The complete schema — `PLAN.md` §4, one module per domain area.
 *
 * Import tables from here rather than from the individual modules, so
 * `drizzle-kit` and the runtime always see the same set.
 *
 * Reading order: `identity` defines the tenancy root and every other module
 * hangs off it.
 */

export * from "./_shared";
export * from "./identity";
export * from "./prospects";
export * from "./instagram";
export * from "./campaigns";
export * from "./ai";
export * from "./messaging";
export * from "./meetings";
export * from "./ops";
// Last, because it is a view over everything above rather than a table of its
// own — see the module header for why drizzle-kit does not manage it.
export * from "./analytics";
