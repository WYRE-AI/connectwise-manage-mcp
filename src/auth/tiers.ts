/**
 * Access tiers: one endpoint, several ConnectWise API members.
 *
 * Each tier pairs an Entra app role with the key pair of one ConnectWise API
 * member and a write mode. A request is served with the tier its token's
 * roles select, so the ConnectWise security role of that member is the
 * ceiling for the caller, and the tool catalog is the tier's write mode.
 *
 *   CW_TIERS=readonly,staff,admin          lowest to highest
 *   CW_TIER_<NAME>_ROLE=CWM.Staff          Entra app role value
 *   CW_TIER_<NAME>_PUBLIC_KEY=...          that tier's API member
 *   CW_TIER_<NAME>_PRIVATE_KEY=...
 *   CW_TIER_<NAME>_WRITE_MODE=read-only    optional; read-only when unset
 *
 * Company id, client id and base URL are shared (CW_MANAGE_COMPANY_ID,
 * CW_MANAGE_CLIENT_ID, CW_MANAGE_URL). A caller holding several tier roles
 * gets the one listed last in CW_TIERS. A caller holding none is refused.
 *
 * Nothing here logs a key.
 */
import type { CwManageConfig } from "../api-client.js";
import { resolveWriteMode, type WriteMode } from "../tool-policy.js";

export interface AccessTier {
  /** Lower-case name from CW_TIERS; appears in the audit log. */
  name: string;
  /** Entra app role value that selects this tier. */
  role: string;
  writeMode: WriteMode;
  config: CwManageConfig;
}

export type TierEnv = Record<string, string | undefined>;

const TIER_NAME = /^[a-z][a-z0-9_]{0,31}$/;
const DEFAULT_BASE_URL = "https://api-na.myconnectwise.net";

function value(env: TierEnv, key: string): string {
  return (env[key] ?? "").trim();
}

/** The environment variable prefix for a tier: `staff` -> `CW_TIER_STAFF_`. */
export function tierEnvPrefix(name: string): string {
  return `CW_TIER_${name.toUpperCase()}_`;
}

/**
 * Read the tiers from the environment. Returns an empty list when CW_TIERS is
 * unset or empty (the single-member behaviour). Throws on anything
 * incomplete or ambiguous, so a typo cannot quietly drop or widen a tier.
 */
export function resolveTiers(env: TierEnv): AccessTier[] {
  const names = value(env, "CW_TIERS")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
  if (names.length === 0) return [];

  const companyId = value(env, "CW_MANAGE_COMPANY_ID");
  const clientId = value(env, "CW_MANAGE_CLIENT_ID");
  if (!companyId || !clientId) {
    throw new Error("CW_TIERS requires CW_MANAGE_COMPANY_ID and CW_MANAGE_CLIENT_ID");
  }
  const baseUrl = (value(env, "CW_MANAGE_URL") || DEFAULT_BASE_URL).replace(/\/+$/, "");

  const tiers: AccessTier[] = [];
  const seenNames = new Set<string>();
  const seenRoles = new Set<string>();

  for (const name of names) {
    if (!TIER_NAME.test(name)) {
      throw new Error(
        `CW_TIERS: ${JSON.stringify(name)} is not a valid tier name (a letter, then letters, digits or underscores)`,
      );
    }
    if (seenNames.has(name)) throw new Error(`CW_TIERS lists ${name} more than once`);
    seenNames.add(name);

    const prefix = tierEnvPrefix(name);
    const role = value(env, `${prefix}ROLE`);
    const publicKey = value(env, `${prefix}PUBLIC_KEY`);
    const privateKey = value(env, `${prefix}PRIVATE_KEY`);
    const missing = [
      role ? "" : `${prefix}ROLE`,
      publicKey ? "" : `${prefix}PUBLIC_KEY`,
      privateKey ? "" : `${prefix}PRIVATE_KEY`,
    ].filter(Boolean);
    if (missing.length > 0) {
      throw new Error(`Tier ${name} is missing ${missing.join(", ")}`);
    }
    if (seenRoles.has(role)) {
      throw new Error(`Entra role ${JSON.stringify(role)} is mapped to more than one tier`);
    }
    seenRoles.add(role);

    let writeMode: WriteMode;
    try {
      writeMode = resolveWriteMode(env[`${prefix}WRITE_MODE`]);
    } catch {
      throw new Error(`${prefix}WRITE_MODE must be "read-only" or "write"`);
    }

    tiers.push({
      name,
      role,
      writeMode,
      config: { baseUrl, companyId, publicKey, privateKey, clientId },
    });
  }

  return tiers;
}

/**
 * The tier for a set of token roles: the last tier in CW_TIERS order whose
 * role the caller holds, or null when the caller holds none.
 */
export function selectTier(tiers: readonly AccessTier[], roles: readonly string[]): AccessTier | null {
  for (let i = tiers.length - 1; i >= 0; i--) {
    const tier = tiers[i]!;
    if (roles.includes(tier.role)) return tier;
  }
  return null;
}

/**
 * The tier the static bearer token is served with, or null when the static
 * token is not accepted. In tier mode a shared token has no identity, so it
 * is refused unless MCP_STATIC_TOKEN_TIER names a tier on purpose.
 */
export function resolveStaticTokenTier(env: TierEnv, tiers: readonly AccessTier[]): AccessTier | null {
  const name = value(env, "MCP_STATIC_TOKEN_TIER").toLowerCase();
  if (!name) return null;
  const tier = tiers.find((candidate) => candidate.name === name);
  if (!tier) {
    throw new Error(`MCP_STATIC_TOKEN_TIER=${JSON.stringify(name)} is not one of CW_TIERS`);
  }
  return tier;
}

/** One line per tier for the startup log. Names, roles and modes only. */
export function describeTiers(tiers: readonly AccessTier[]): string {
  return tiers.map((tier) => `${tier.name} (role ${tier.role}, ${tier.writeMode})`).join("; ");
}
