/**
 * Access tier configuration: CW_TIERS parsing, role-to-tier selection and the
 * static-token tier.
 */
import { describe, expect, it } from "vitest";

import {
  describeTiers,
  resolveStaticTokenTier,
  resolveTiers,
  selectTier,
  tierEnvPrefix,
} from "../auth/tiers.js";

function baseEnv(): Record<string, string | undefined> {
  return {
    CW_MANAGE_COMPANY_ID: "acme",
    CW_MANAGE_CLIENT_ID: "client-id",
    CW_MANAGE_URL: "https://cw.example.invalid/",
    CW_TIERS: "readonly, Staff ,admin",
    CW_TIER_READONLY_ROLE: "CWM.ReadOnly",
    CW_TIER_READONLY_PUBLIC_KEY: "ro-public",
    CW_TIER_READONLY_PRIVATE_KEY: "ro-private",
    CW_TIER_STAFF_ROLE: "CWM.Staff",
    CW_TIER_STAFF_PUBLIC_KEY: "staff-public",
    CW_TIER_STAFF_PRIVATE_KEY: "staff-private",
    CW_TIER_STAFF_WRITE_MODE: "write",
    CW_TIER_ADMIN_ROLE: "CWM.Admin",
    CW_TIER_ADMIN_PUBLIC_KEY: "admin-public",
    CW_TIER_ADMIN_PRIVATE_KEY: "admin-private",
    CW_TIER_ADMIN_WRITE_MODE: "write",
  };
}

describe("resolveTiers", () => {
  it("returns no tiers when CW_TIERS is unset or empty", () => {
    expect(resolveTiers({})).toEqual([]);
    expect(resolveTiers({ CW_TIERS: "  " })).toEqual([]);
    expect(resolveTiers({ CW_TIERS: " , " })).toEqual([]);
  });

  it("reads each tier in order with its own key pair and the shared company, client id and URL", () => {
    const tiers = resolveTiers(baseEnv());
    expect(tiers.map((tier) => tier.name)).toEqual(["readonly", "staff", "admin"]);
    expect(tiers[0]).toEqual({
      name: "readonly",
      role: "CWM.ReadOnly",
      writeMode: "read-only",
      config: {
        baseUrl: "https://cw.example.invalid",
        companyId: "acme",
        clientId: "client-id",
        publicKey: "ro-public",
        privateKey: "ro-private",
      },
    });
    expect(tiers[1]).toMatchObject({ role: "CWM.Staff", writeMode: "write" });
    expect(tiers[1]!.config).toMatchObject({ publicKey: "staff-public", privateKey: "staff-private" });
  });

  it("defaults a tier to read-only and the URL to the NA cloud", () => {
    const env = baseEnv();
    delete env.CW_MANAGE_URL;
    delete env.CW_TIER_ADMIN_WRITE_MODE;
    const admin = resolveTiers(env)[2]!;
    expect(admin.writeMode).toBe("read-only");
    expect(admin.config.baseUrl).toBe("https://api-na.myconnectwise.net");
  });

  it("names the missing variables of an incomplete tier, never a key", () => {
    const env = baseEnv();
    delete env.CW_TIER_STAFF_ROLE;
    delete env.CW_TIER_STAFF_PRIVATE_KEY;
    let message = "";
    try {
      resolveTiers(env);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("CW_TIER_STAFF_ROLE");
    expect(message).toContain("CW_TIER_STAFF_PRIVATE_KEY");
    expect(message).not.toContain("CW_TIER_STAFF_PUBLIC_KEY");
    expect(message).not.toContain("staff-public");
  });

  it("refuses a duplicate tier, a role mapped twice, a bad name and a bad write mode", () => {
    const dupName = baseEnv();
    dupName.CW_TIERS = "staff,staff";
    expect(() => resolveTiers(dupName)).toThrow(/more than once/);

    const dupRole = baseEnv();
    dupRole.CW_TIER_ADMIN_ROLE = "CWM.Staff";
    expect(() => resolveTiers(dupRole)).toThrow(/more than one tier/);

    const badName = baseEnv();
    badName.CW_TIERS = "read-only";
    expect(() => resolveTiers(badName)).toThrow(/not a valid tier name/);

    const badMode = baseEnv();
    badMode.CW_TIER_STAFF_WRITE_MODE = "everything";
    expect(() => resolveTiers(badMode)).toThrow(/CW_TIER_STAFF_WRITE_MODE/);
  });

  it("requires the shared company id and client id", () => {
    const env = baseEnv();
    delete env.CW_MANAGE_CLIENT_ID;
    expect(() => resolveTiers(env)).toThrow(/CW_MANAGE_CLIENT_ID/);
  });
});

describe("selectTier", () => {
  const tiers = resolveTiers(baseEnv());

  it("picks the tier whose role the caller holds", () => {
    expect(selectTier(tiers, ["CWM.Staff"])?.name).toBe("staff");
    expect(selectTier(tiers, ["Something.Else", "CWM.ReadOnly"])?.name).toBe("readonly");
  });

  it("picks the tier listed last when the caller holds several", () => {
    expect(selectTier(tiers, ["CWM.Admin", "CWM.ReadOnly", "CWM.Staff"])?.name).toBe("admin");
    expect(selectTier(tiers, ["CWM.ReadOnly", "CWM.Staff"])?.name).toBe("staff");
  });

  it("returns null when the caller holds no tier role", () => {
    expect(selectTier(tiers, [])).toBeNull();
    expect(selectTier(tiers, ["CWM.Access", "cwm.staff"])).toBeNull();
  });
});

describe("static token tier and descriptions", () => {
  const tiers = resolveTiers(baseEnv());

  it("accepts the static token only when MCP_STATIC_TOKEN_TIER names a tier", () => {
    expect(resolveStaticTokenTier({}, tiers)).toBeNull();
    expect(resolveStaticTokenTier({ MCP_STATIC_TOKEN_TIER: "ReadOnly" }, tiers)?.name).toBe("readonly");
    expect(() => resolveStaticTokenTier({ MCP_STATIC_TOKEN_TIER: "root" }, tiers)).toThrow(/not one of CW_TIERS/);
  });

  it("describes tiers without any key and builds the variable prefix", () => {
    const text = describeTiers(tiers);
    expect(text).toBe("readonly (role CWM.ReadOnly, read-only); staff (role CWM.Staff, write); admin (role CWM.Admin, write)");
    expect(text).not.toMatch(/public|private/);
    expect(tierEnvPrefix("staff")).toBe("CW_TIER_STAFF_");
  });
});
