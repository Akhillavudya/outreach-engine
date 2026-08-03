import { asc } from "drizzle-orm";

import {
  leadFacets,
  leadIdsMatching,
  searchLeads,
  type LeadFacets,
  type LeadPage,
  type LeadRow,
  type LeadTagChip,
} from "@/server/db/queries/leads";
import {
  leadDetail,
  leadTimeline,
  type LeadDetail,
  type TimelineEntry,
} from "@/server/db/queries/timeline";
import type { ScopedDb } from "@/server/db/scoped";

import type { LeadQuery } from "./filters";

/**
 * The lead grid's read API, in the shape pages and actions want it.
 *
 * A one-line seam over `src/server/db/queries/`, and it earns its place: those
 * modules take a bare `workspaceId` because they build SQL, and every caller
 * outside this file already holds a `ScopedDb`. Routing through here means no
 * page ever handles a workspace id itself, so there is no site where the wrong
 * one could be passed.
 */

export type { LeadDetail, LeadFacets, LeadPage, LeadRow, LeadTagChip, TimelineEntry };

export async function listLeads(data: ScopedDb, query: LeadQuery): Promise<LeadPage> {
  return searchLeads(data.workspaceId, query);
}

export async function listLeadFacets(
  data: ScopedDb,
  query: LeadQuery,
): Promise<LeadFacets> {
  return leadFacets(data.workspaceId, query);
}

/** Every id the current filter matches — "select all N matching" in the toolbar. */
export async function listMatchingLeadIds(
  data: ScopedDb,
  query: LeadQuery,
): Promise<string[]> {
  return leadIdsMatching(data.workspaceId, query);
}

export async function getLeadDetail(
  data: ScopedDb,
  leadId: string,
): Promise<LeadDetail | null> {
  return leadDetail(data.workspaceId, leadId);
}

export async function getLeadTimeline(
  data: ScopedDb,
  leadId: string,
): Promise<TimelineEntry[]> {
  return leadTimeline(data.workspaceId, leadId);
}

export interface GridContext {
  /** Owners the grid can filter by. Small by construction — §1 is one operator. */
  owners: { id: string; name: string | null; email: string }[];
  /** Campaigns available to the bulk enrol action. Archived ones are excluded. */
  campaigns: { id: string; name: string; status: string }[];
}

/**
 * The reference data the toolbar needs: owners and campaigns.
 *
 * Read through `scopedDb` rather than added to the grid's SQL — these are two
 * short workspace-wide lists that do not vary by filter, so joining them into
 * the paged query would repeat them fifty times per page for nothing.
 */
export async function getGridContext(data: ScopedDb): Promise<GridContext> {
  const [owners, campaigns] = await Promise.all([
    data.users.findMany({ orderBy: (t) => asc(t.email) }),
    data.campaigns.findMany({ orderBy: (t) => asc(t.name) }),
  ]);

  return {
    owners: owners.map((row) => ({ id: row.id, name: row.name, email: row.email })),
    campaigns: campaigns
      .filter((row) => row.status !== "archived")
      .map((row) => ({ id: row.id, name: row.name, status: row.status })),
  };
}
