import { z } from "zod";

export const configurationDateTime = z.iso.datetime({
  offset: true,
  error: "Expected an ISO 8601 date-time with a timezone (Z or ±hh:mm).",
});

const requiredPatchValue = z.unknown().refine((value) => value !== undefined, {
  message: "value is required for add/replace operations (RFC 6902)",
});

const patchPath = z.string().describe("Field path without a leading slash, e.g. 'warrantyExpirationDate'");

export const configurationPatchOperation = z.discriminatedUnion("op", [
  z.object({ op: z.literal("add"), path: patchPath, value: requiredPatchValue }),
  z.object({ op: z.literal("replace"), path: patchPath, value: requiredPatchValue }),
  z.object({ op: z.literal("remove"), path: patchPath, value: z.unknown().optional() }),
]);

type ConfigurationPatchOperation = z.infer<typeof configurationPatchOperation>;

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

  for (const { op, path, value } of operations) {
    const field = path.replace(/^\//, "");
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
