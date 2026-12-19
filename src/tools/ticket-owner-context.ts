/**
 * cw_find_ticket_owner_context: read-only, bounded owner investigation (#143).
 *
 * A user often has an external reference (a vendor support-case number, an
 * RMA, a PO) rather than the Manage ticket id, and the ticket that matches may
 * have no owner. This tool:
 *
 *   1. looks up the exact reference (ticket id when numeric, plus a summary /
 *      externalXRef search),
 *   2. when no exact ticket has a recorded owner, runs one bounded search per
 *      caller-supplied term (vendor/product names and their aliases) inside a
 *      date window, deduplicated by ticket id,
 *   3. reads owner/resource/assignment entries from the audit trail for the
 *      exact tickets and the strongest related candidates,
 *   4. returns exact-ticket owner evidence and related-ticket owners in
 *      separate sections. A related ticket's owner is never reported as the
 *      owner of the exact ticket, and no owner is ever inferred.
 *
 * Every request is a GET. Hard caps bound the number of terms, the window,
 * results and audit lookups, so a call makes at most 14 API requests.
 */
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CwManageClient, hasApiStatus } from "../api-client.js";
import { READ_ONLY } from "./annotations.js";

export const OWNER_CONTEXT_LIMITS = {
  maxTerms: 6,
  defaultDays: 30,
  maxDays: 90,
  defaultMaxRelated: 10,
  maxRelated: 25,
  maxExact: 10,
  defaultAuditTickets: 3,
  maxAuditTickets: 5,
  maxAuditEntriesPerTicket: 10,
} as const;

// Plain search text only: no quotes, brackets, parentheses or backslashes, so a
// value can never break out of the ConnectWise conditions string.
const SAFE_TEXT = /^[A-Za-z0-9 ._#:/&+-]+$/;

const ASSIGNMENT_AUDIT = /owner|resource|assign/i;

/** ConnectWise's maximum page size; one audit page this large is treated as possibly truncated. */
const AUDIT_PAGE_SIZE = 1000;

/**
 * True when `text` contains `reference` as a whole token: not preceded or
 * followed by a letter or digit. ConnectWise "contains" is a substring match,
 * so reference 123 would otherwise also match a summary that mentions 1234.
 */
export function mentionsReference(text: string | undefined, reference: string): boolean {
  if (!text) return false;
  const escaped = reference.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");
  return new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, "i").test(text);
}

interface TicketLike {
  id?: number;
  summary?: string;
  status?: { name?: string };
  board?: { id?: number; name?: string };
  company?: { id?: number; identifier?: string; name?: string };
  owner?: { id?: number; identifier?: string; name?: string } | null;
  resources?: string;
  externalXRef?: string;
  dateEntered?: string;
  _info?: { dateEntered?: string; lastUpdated?: string };
}

interface AuditEntryLike {
  text?: string;
  enteredDate?: string;
  enteredBy?: string;
  auditType?: string;
  auditSubType?: string;
}

export interface TicketView {
  id: number;
  summary: string | null;
  status: string | null;
  board: string | null;
  company: string | null;
  owner: { id: number | null; identifier: string | null; name: string | null } | null;
  resources: string | null;
  externalXRef: string | null;
  dateEntered: string | null;
}

function view(t: TicketLike): TicketView {
  const owner = t.owner && (t.owner.id || t.owner.identifier || t.owner.name)
    ? { id: t.owner.id ?? null, identifier: t.owner.identifier ?? null, name: t.owner.name ?? null }
    : null;
  return {
    id: t.id as number,
    summary: t.summary ?? null,
    status: t.status?.name ?? null,
    board: t.board?.name ?? null,
    company: t.company?.name ?? null,
    owner,
    resources: t.resources ? t.resources : null,
    externalXRef: t.externalXRef ? t.externalXRef : null,
    dateEntered: t.dateEntered ?? t._info?.dateEntered ?? null,
  };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Case-insensitive de-duplication that keeps the first spelling seen. */
export function dedupeTerms(terms: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of terms) {
    const term = raw.trim();
    const key = term.toLowerCase();
    if (term && !seen.has(key)) {
      seen.add(key);
      out.push(term);
    }
  }
  return out;
}

const safeText = (what: string) =>
  z.string().trim().min(2).max(64).regex(SAFE_TEXT, `${what} may contain only letters, digits, spaces and . _ # : / & + -`);

export function registerTicketOwnerContextTool(server: McpServer, client: CwManageClient) {
  server.tool(
    "cw_find_ticket_owner_context",
    "Read-only, bounded ticket owner investigation. Use when a user asks who owns or is working a ticket and gives an external reference (vendor support-case number, RMA, PO) or a ticket id. "
      + "Step 1 looks up the exact reference: the ticket with that id when the reference is numeric, plus tickets whose summary or externalXRef contains it. "
      + "Step 2, only when no exact ticket has a recorded owner (or relatedSearch='always'), runs one search per term in 'terms' over tickets entered in the last 'days' days (default 30, max 90), deduplicated by ticket id and capped at maxRelated (default 10, max 25). Pass the vendor or product plus its aliases and spelling variants as separate terms, e.g. [\"Ubiquiti\", \"UniFi\"]. "
      + "Step 3 reads owner/resource/assignment entries from the audit trail (System > Audit Trail) for the exact tickets and the top related candidates (default 3, max 5). "
      + "The result keeps exact-ticket evidence (exact.tickets, exact.ownerStatus) separate from relatedTickets. A related ticket's owner is NOT the owner of the exact ticket: never report it as such, never invent an owner, and say when results are truncated or a lookup failed (see scope).",
    {
      reference: safeText("reference").describe("Exact reference to look up: a Manage ticket id or an external reference / support-case number"),
      terms: z
        .array(safeText("term"))
        .max(OWNER_CONTEXT_LIMITS.maxTerms)
        .optional()
        .describe(`Vendor/product terms for the related search, including aliases and spelling variants (max ${OWNER_CONTEXT_LIMITS.maxTerms}; case-insensitive duplicates are dropped). Omit to skip the related search.`),
      days: z
        .number().int().positive().max(OWNER_CONTEXT_LIMITS.maxDays)
        .optional()
        .describe(`Related-search window in days back from now (default ${OWNER_CONTEXT_LIMITS.defaultDays}, max ${OWNER_CONTEXT_LIMITS.maxDays})`),
      boardId: z.number().int().positive().optional().describe("Limit the related search to one service board"),
      companyId: z.number().int().positive().optional().describe("Limit the related search to one company"),
      maxRelated: z
        .number().int().positive().max(OWNER_CONTEXT_LIMITS.maxRelated)
        .optional()
        .describe(`Max related tickets returned after de-duplication (default ${OWNER_CONTEXT_LIMITS.defaultMaxRelated}, max ${OWNER_CONTEXT_LIMITS.maxRelated})`),
      relatedSearch: z
        .enum(["auto", "always", "never"])
        .optional()
        .describe("auto (default): search related tickets only when no exact ticket has a recorded owner. always / never override that."),
      auditTickets: z
        .number().int().min(0).max(OWNER_CONTEXT_LIMITS.maxAuditTickets)
        .optional()
        .describe(`How many tickets to check in the audit trail, exact tickets first (default ${OWNER_CONTEXT_LIMITS.defaultAuditTickets}, max ${OWNER_CONTEXT_LIMITS.maxAuditTickets}, 0 to skip)`),
    },
    READ_ONLY,
    async (args) => {
      const result = await findTicketOwnerContext(client, args);
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    },
  );
}

export interface OwnerContextArgs {
  reference: string;
  terms?: string[];
  days?: number;
  boardId?: number;
  companyId?: number;
  maxRelated?: number;
  relatedSearch?: "auto" | "always" | "never";
  auditTickets?: number;
  /** Injectable clock for tests. */
  now?: Date;
}

export async function findTicketOwnerContext(client: CwManageClient, args: OwnerContextArgs) {
  const L = OWNER_CONTEXT_LIMITS;
  const reference = args.reference.trim();
  const days = args.days ?? L.defaultDays;
  const maxRelated = args.maxRelated ?? L.defaultMaxRelated;
  const auditTickets = args.auditTickets ?? L.defaultAuditTickets;
  const relatedMode = args.relatedSearch ?? "auto";
  const terms = dedupeTerms(args.terms ?? []).slice(0, L.maxTerms);
  const now = args.now ?? new Date();
  const since = new Date(now.getTime() - days * 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z");

  const failures: { step: string; error: string }[] = [];
  const notes: string[] = [];

  // ---- Step 1: exact reference ----------------------------------------
  const exact = new Map<number, TicketView>();
  const exactHow = new Map<number, string[]>();
  const addExact = (t: TicketLike, how: string) => {
    if (typeof t.id !== "number") return;
    if (!exact.has(t.id)) exact.set(t.id, view(t));
    const list = exactHow.get(t.id) ?? [];
    if (!list.includes(how)) list.push(how);
    exactHow.set(t.id, list);
  };

  if (/^\d+$/.test(reference)) {
    try {
      addExact(await client.get<TicketLike>(`/service/tickets/${Number(reference)}`), "ticket id");
    } catch (err) {
      if (!hasApiStatus(err, 404)) failures.push({ step: "exact ticket id lookup", error: errorText(err) });
    }
  }

  let exactTruncated = false;
  let substringOnly = 0;
  let externalXRefSkipped = false;
  const exactSearch = async (conditions: string, how: string) => {
    const rows = await client.get<TicketLike[]>("/service/tickets", {
      conditions,
      orderBy: "id desc",
      page: 1,
      pageSize: L.maxExact + 1,
    });
    const list = Array.isArray(rows) ? rows : [];
    const matchingTickets = list.filter((t) =>
      mentionsReference(t.summary, reference) || mentionsReference(t.externalXRef, reference)
    );
    if (matchingTickets.length > L.maxExact) {
      exactTruncated = true;
    }
    for (const t of matchingTickets.slice(0, L.maxExact)) {
      addExact(t, how);
    }
    for (const t of list) {
      if (mentionsReference(t.summary, reference) || mentionsReference(t.externalXRef, reference)) continue;
      substringOnly += 1;
    }
  };
  try {
    await exactSearch(`summary contains "${reference}" or externalXRef contains "${reference}"`, "summary or externalXRef contains reference");
  } catch (err) {
    if (hasApiStatus(err, 400)) {
      // Some Manage versions refuse externalXRef in conditions; fall back to summary only.
      externalXRefSkipped = true;
      notes.push("externalXRef could not be searched on this Manage instance; the exact search used the ticket summary only.");
      try {
        await exactSearch(`summary contains "${reference}"`, "summary contains reference");
      } catch (err2) {
        failures.push({ step: "exact reference search", error: errorText(err2) });
      }
    } else {
      failures.push({ step: "exact reference search", error: errorText(err) });
    }
  }

  if (substringOnly > 0) {
    notes.push(`${substringOnly} ticket(s) contained the reference only inside a longer number or word and were not treated as exact matches.`);
  }
  let exactTickets = [...exact.values()];
  if (exactTickets.length > L.maxExact) {
    exactTruncated = true;
    exactTickets = exactTickets.slice(0, L.maxExact);
  }
  const exactOwned = exactTickets.filter((t) => t.owner);
  const ownerStatus = exactTickets.length === 0
    ? "no_exact_ticket_found"
    : exactOwned.length > 0 ? "owner_recorded" : "no_owner_recorded";

  // ---- Step 2: bounded related search ---------------------------------
  const runRelated = terms.length > 0 && (relatedMode === "always" || (relatedMode === "auto" && exactOwned.length === 0));
  const related = new Map<number, TicketView & { matchedTerms: string[] }>();
  let relatedTruncated = false;
  if (runRelated) {
    const scope = [
      `dateEntered >= [${since}]`,
      args.boardId ? `board/id = ${args.boardId}` : null,
      args.companyId ? `company/id = ${args.companyId}` : null,
    ].filter(Boolean).join(" and ");
    // Room for every exact ticket plus maxRelated others, plus one to detect truncation.
    const relatedPageSize = maxRelated + exact.size + 1;
    for (const term of terms) {
      try {
        const rows = await client.get<TicketLike[]>("/service/tickets", {
          conditions: `summary contains "${term}" and ${scope}`,
          orderBy: "dateEntered desc",
          page: 1,
          pageSize: relatedPageSize,
        });
        const list = Array.isArray(rows) ? rows : [];
        // A full page means this term may have more matches than were read.
        if (list.length >= relatedPageSize) relatedTruncated = true;
        for (const t of list) {
          if (typeof t.id !== "number" || exact.has(t.id)) continue;
          if (mentionsReference(t.summary, reference) || mentionsReference(t.externalXRef, reference)) continue;
          const existing = related.get(t.id);
          if (existing) {
            if (!existing.matchedTerms.includes(term)) existing.matchedTerms.push(term);
          } else {
            related.set(t.id, { ...view(t), matchedTerms: [term] });
          }
        }
      } catch (err) {
        failures.push({ step: `related search for term "${term}"`, error: errorText(err) });
      }
    }
  } else if (terms.length === 0 && relatedMode !== "never" && exactOwned.length === 0) {
    notes.push("No terms were given, so no related-ticket search ran. Pass the vendor/product and its aliases in 'terms' to search related tickets.");
  }

  // Strongest first: more matched terms, then newest.
  let relatedTickets = [...related.values()].sort((a, b) =>
    b.matchedTerms.length - a.matchedTerms.length
    || (b.dateEntered ?? "").localeCompare(a.dateEntered ?? "")
    || b.id - a.id);
  if (relatedTickets.length > maxRelated) {
    relatedTruncated = true;
    relatedTickets = relatedTickets.slice(0, maxRelated);
  }

  // ---- Step 3: audit trail for assignment evidence --------------------
  const auditTargets = [...exactTickets.map((t) => t.id), ...relatedTickets.map((t) => t.id)].slice(0, auditTickets);
  const audit = new Map<number, { status: "ok" | "unavailable"; entries: AuditEntryLike[]; error?: string; truncated?: boolean }>();
  for (const id of auditTargets) {
    try {
      const rows = await client.get<AuditEntryLike[]>("/system/audittrail", {
        type: "Ticket",
        id,
        page: 1,
        pageSize: AUDIT_PAGE_SIZE,
      });
      const all = Array.isArray(rows) ? rows : [];
      const matches = all.filter((e) =>
        ASSIGNMENT_AUDIT.test(`${e.text ?? ""} ${e.auditSubType ?? ""}`));
      audit.set(id, {
        status: "ok",
        entries: matches.slice(0, L.maxAuditEntriesPerTicket).map((e) => ({
          enteredDate: e.enteredDate,
          enteredBy: e.enteredBy,
          auditSubType: e.auditSubType,
          text: e.text,
        })),
        ...(matches.length > L.maxAuditEntriesPerTicket || all.length >= AUDIT_PAGE_SIZE ? { truncated: true } : {}),
      });
    } catch (err) {
      audit.set(id, { status: "unavailable", entries: [], error: errorText(err) });
    }
  }
  const withAudit = <T extends { id: number }>(t: T) => {
    const a = audit.get(t.id);
    return { ...t, assignmentHistory: a ?? { status: "not_checked" as const, entries: [] } };
  };
  const auditTruncated = [...audit.values()].some((entry) => entry.truncated);

  return {
    reference,
    exact: {
      ownerStatus,
      ownerEvidence: exactOwned.map((t) => ({ ticketId: t.id, owner: t.owner, source: "ticket.owner (live)" })),
      tickets: exactTickets.map((t) => ({ ...withAudit(t), matchedBy: exactHow.get(t.id) ?? [] })),
      truncated: exactTruncated,
    },
    relatedTickets: relatedTickets.map((t) => ({ ...withAudit(t), relation: "related_not_exact" as const })),
    interpretation:
      ownerStatus === "owner_recorded"
        ? "An owner is recorded on the exact ticket(s) listed in exact.ownerEvidence."
        : "No owner is recorded on any exact ticket. Owners on relatedTickets belong to those other tickets only and are not evidence of who owns the exact reference. Report the exact reference as having no verified owner unless exact assignment history shows one.",
    scope: {
      exactSearch: "ticket id (when numeric) and tickets whose summary or externalXRef contains the reference",
      relatedSearch: runRelated
        ? { ran: true, terms, since, days, boardId: args.boardId ?? null, companyId: args.companyId ?? null, maxRelated }
        : { ran: false, reason: relatedMode === "never" ? "relatedSearch=never" : terms.length === 0 ? "no terms given" : "exact ticket has a recorded owner" },
      auditChecked: auditTargets,
      truncated: exactTruncated || relatedTruncated || auditTruncated,
      complete: failures.length === 0 && !exactTruncated && !relatedTruncated && !auditTruncated && !externalXRefSkipped
        && [...audit.values()].every((a) => a.status === "ok" && !a.truncated),
      failures,
      notes,
    },
  };
}
