import { z } from "zod";

/**
 * An ISO 8601 date-time with a timezone offset.
 */
export const configurationDateTime = z.iso.datetime({
  offset: true,
  error: "Expected an ISO 8601 date-time with a timezone (Z or ±hh:mm).",
});

/**
 * Requires a value for JSON Patch add and replace operations.
 */
const requiredPatchValue = z.unknown().refine((value) => value !== undefined, {
  message: "value is required for add/replace operations (RFC 6902)",
});

/**
 * A JSON Patch field path, optionally using a leading slash.
 */
const patchPath = z.string().describe("Field path without a leading slash, e.g. 'warrantyExpirationDate'");

/**
 * A JSON Patch operation that updates or removes a configuration field.
 */
export const configurationPatchOperation = z.discriminatedUnion("op", [
  z.object({ op: z.literal("add"), path: patchPath, value: requiredPatchValue }),
  z.object({ op: z.literal("replace"), path: patchPath, value: requiredPatchValue }),
  z.object({ op: z.literal("remove"), path: patchPath, value: z.unknown().optional() }),
]);

type ConfigurationPatchOperation = z.infer<typeof configurationPatchOperation>;

/**
 * Build a validated JSON Patch for a configuration update.
 *
 * The tool schema validates convenience fields, while raw operation paths remain unchanged. Invalid or conflicting inputs can throw.
 */
export function buildConfigurationPatch({
  operations = [],
  warrantyExpirationDate,
  needsRenewalFlag,
}: {
  operations?: ConfigurationPatchOperation[];
  warrantyExpirationDate?: string;
  needsRenewalFlag?: boolean;
}): ConfigurationPatchOperation[] {
  const renewalFields = { warrantyExpirationDate, needsRenewalFlag };
  const seenPaths = new Set<string>();

  for (const { op, path, value } of operations) {
    const normalizedPath = path.replace(/^\//, "");
    if (seenPaths.has(normalizedPath)) {
      throw new Error(`Duplicate configuration patch path: ${normalizedPath}`);
    }
    seenPaths.add(normalizedPath);

    const field = normalizedPath;
    if (field !== "warrantyExpirationDate" && field !== "needsRenewalFlag") continue;

    if (renewalFields[field] !== undefined) {
      throw new Error(`Specify ${field} either as a convenience field or in operations.`);
    }
    if (op === "remove") continue;

    if (field === "warrantyExpirationDate" && !configurationDateTime.safeParse(value).success) {
      throw new Error("warrantyExpirationDate must be an ISO 8601 date-time with a timezone (Z or ±hh:mm).");
    }
    if (field === "needsRenewalFlag" && typeof value !== "boolean") {
      throw new Error("needsRenewalFlag must be a boolean.");
    }
  }

  const patch = [...operations];
  for (const [path, value] of Object.entries(renewalFields)) {
    if (value !== undefined) patch.push({ op: "replace", path, value });
  }
  if (patch.length === 0) {
    throw new Error("Provide at least one operation, warrantyExpirationDate, or needsRenewalFlag.");
  }
  return patch;
}
