import * as v from "valibot";

import { DATAVERSE_TABLE_SCHEMA } from "../schema.js";

const depthSchema = v.picklist(["Basic", "Local", "Deep", "Global"] as const);

const optionalTrimmedText = v.optional(
  v.fallback(
    v.pipe(
      v.string(),
      v.transform((value) => {
        const trimmed = value.trim();

        return trimmed.length > 0 ? trimmed : undefined;
      }),
    ),
    undefined,
  ),
);

const tablePrivilegeSchema = v.strictObject({
  create: v.optional(depthSchema),
  read: v.optional(depthSchema),
  write: v.optional(depthSchema),
  delete: v.optional(depthSchema),
  append: v.optional(depthSchema),
  appendTo: v.optional(depthSchema),
  assign: v.optional(depthSchema),
  share: v.optional(depthSchema),
});

export const ROLE_SPEC_SCHEMA = v.strictObject({
  name: v.pipe(
    v.string(),
    v.transform((value) => value.trim()),
    v.minLength(1),
  ),
  businessUnit: optionalTrimmedText,
  syncMode: v.optional(v.picklist(["add", "replace"] as const)),
  tables: v.optional(v.record(v.string(), tablePrivilegeSchema), {}),
  extraPrivileges: v.optional(v.record(v.string(), depthSchema), {}),
});

const connectionReferenceSchema = v.strictObject({
  logicalName: v.pipe(
    v.string(),
    v.transform((value) => value.trim()),
    v.minLength(1),
  ),
  displayName: optionalTrimmedText,
  apiName: optionalTrimmedText,
  connectorId: optionalTrimmedText,
  runtimeSource: optionalTrimmedText,
  connectionId: optionalTrimmedText,
});

export const CONNECTION_REFERENCE_SPEC_SCHEMA = connectionReferenceSchema;

export const CONNECTION_REFERENCES_SCHEMA = v.record(v.string(), connectionReferenceSchema);

export const FLOW_SPEC_SCHEMA = v.strictObject({
  name: v.pipe(
    v.string(),
    v.transform((value) => value.trim()),
    v.minLength(1),
  ),
  description: optionalTrimmedText,
  activate: v.optional(v.boolean(), false),
  deactivate: v.optional(v.boolean(), false),
  adopt: v.optional(v.boolean(), false),
  connectionReferences: v.optional(v.record(v.string(), connectionReferenceSchema), {}),
  parameters: v.optional(v.record(v.string(), v.unknown())),
  definition: v.record(v.string(), v.unknown()),
});

export const ENVIRONMENT_VARIABLE_SPEC_SCHEMA = v.strictObject({
  schemaName: v.pipe(
    v.string(),
    v.transform((value) => value.trim()),
    v.minLength(1),
  ),
  displayName: optionalTrimmedText,
  description: optionalTrimmedText,
  type: v.optional(
    v.picklist(["String", "Number", "Boolean", "JSON", "DataSource", "Secret"] as const),
    "String",
  ),
  defaultValue: v.optional(v.string()),
  isRequired: v.optional(v.boolean(), false),
  currentValue: v.optional(v.string()),
});

export const ENVIRONMENT_VARIABLES_SCHEMA = v.array(ENVIRONMENT_VARIABLE_SPEC_SCHEMA);

export const TABLE_FILE_SCHEMA = DATAVERSE_TABLE_SCHEMA;

export function formatIssues(result: {
  issues?: readonly { message: string; path?: readonly unknown[] }[];
}): string {
  return (result.issues ?? [])
    .map((issue) => {
      const path = (issue.path ?? [])
        .map((item) => (item as { key?: string | number }).key)
        .filter((key) => key != null)
        .join(".");

      return `${path.length > 0 ? path : "(root)"}: ${issue.message}`;
    })
    .join("; ");
}
