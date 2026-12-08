import * as v from "valibot";

import type * as vscodeType from "vscode";

import {
  DATAVERSE_SCHEMA_SCHEMA,
  resolveDataverseSchema,
  type DataverseColumnSpec,
  type DataverseSchemaDocument,
  type DataverseSyncMode,
  type DataverseTableSpec,
  type ResolvedColumn,
  type ResolvedSchema,
  type ResolvedTable,
} from "../schema.js";
import {
  buildAttributeDefinition,
  buildEntityDefinition,
  buildRelationshipDefinition,
} from "../metadataDefinitions.js";

import { TABLE_FILE_SCHEMA, formatIssues } from "./specs.js";
import { prettyJson } from "./pure.js";

import type { DataverseSolutionClient, EntityAttributeInfo, EntityInfo } from "./client.js";
import type { SolutionApplyResult, SolutionConfig, SolutionPlanItem } from "./types.js";

type JsonObject = Record<string, unknown>;

export type LoadedTableFiles = {
  document: DataverseSchemaDocument;
  sourceFiles: Map<string, string>;
};

export type OptionChange = {
  action: "insert" | "update" | "delete";
  value: number;
  label: string;
  description?: string;
  previousLabel?: string;
};

export type ColumnUpdate = {
  table: ResolvedTable;
  column: ResolvedColumn;
  sync: DataverseSyncMode;
  changes: string[];
  optionChanges: OptionChange[];
  optionOrder?: number[];
};

export type TableCreate = {
  table: ResolvedTable;
  primaryName: boolean;
};

export type ColumnCreate = {
  table: ResolvedTable;
  column: ResolvedColumn;
};

export type TablePlan = {
  schema: ResolvedSchema;
  items: SolutionPlanItem[];
  blockers: SolutionPlanItem[];
  tablesToCreate: TableCreate[];
  columnsToCreate: ColumnCreate[];
  lookupsToCreate: ColumnCreate[];
  updates: ColumnUpdate[];
  changedEntities: Set<string>;
  sourceFiles: Map<string, string>;
};

const CAST_BY_TYPE: Record<string, string> = {
  string: "StringAttributeMetadata",
  memo: "MemoAttributeMetadata",
  integer: "IntegerAttributeMetadata",
  bigint: "BigIntAttributeMetadata",
  decimal: "DecimalAttributeMetadata",
  money: "MoneyAttributeMetadata",
  boolean: "BooleanAttributeMetadata",
  datetime: "DateTimeAttributeMetadata",
  choice: "PicklistAttributeMetadata",
  multichoice: "MultiSelectPicklistAttributeMetadata",
  lookup: "LookupAttributeMetadata",
};

function typeNameForAttribute(attribute: EntityAttributeInfo): string | undefined {
  return attribute.attributeTypeName ?? attribute.attributeType;
}

/**
 * Lookups create companion columns such as <lookup>name and <lookup>yominame.
 * AttributeOf is the authoritative marker; the name check is a fallback for
 * metadata responses that do not return AttributeOf.
 */
export function isLookupShadowColumn(
  attribute: EntityAttributeInfo,
  lookupNames: Set<string>,
): boolean {
  if (attribute.attributeOf != null) {
    return true;
  }

  const logicalName = attribute.logicalName.toLowerCase();

  for (const lookup of lookupNames) {
    if (logicalName === `${lookup}name` || logicalName === `${lookup}yominame`) {
      return true;
    }
  }

  return false;
}

function expectedTypeName(type: ResolvedColumn["type"]): string {
  switch (type) {
    case "string":
      return "StringType";
    case "memo":
      return "MemoType";
    case "integer":
      return "IntegerType";
    case "bigint":
      return "BigIntType";
    case "decimal":
      return "DecimalType";
    case "money":
      return "MoneyType";
    case "boolean":
      return "BooleanType";
    case "datetime":
      return "DateTimeType";
    case "choice":
      return "PicklistType";
    case "multichoice":
      return "MultiSelectPicklistType";
    case "lookup":
      return "LookupType";
  }
}

function sameType(attribute: EntityAttributeInfo, type: ResolvedColumn["type"]): boolean {
  const actual = typeNameForAttribute(attribute);

  if (actual == null) {
    return true;
  }

  return actual === expectedTypeName(type);
}

function sourceKey(table: string): string {
  return table.toLowerCase();
}

export async function loadTableFiles(
  vscode: typeof vscodeType,
  folderUri: vscodeType.Uri,
  config: SolutionConfig,
  rootUri: vscodeType.Uri = folderUri,
): Promise<LoadedTableFiles> {
  const tablesUri = vscode.Uri.joinPath(folderUri, "tables");
  const tables: DataverseTableSpec[] = [];
  const sourceFiles = new Map<string, string>();
  let entries: Array<[string, vscodeType.FileType]> = [];

  try {
    entries = await vscode.workspace.fs.readDirectory(tablesUri);
  } catch {
    entries = [];
  }

  for (const [name, type] of entries) {
    if ((type & vscode.FileType.File) === 0 || !name.toLowerCase().endsWith(".json")) {
      continue;
    }

    const uri = vscode.Uri.joinPath(tablesUri, name);
    const text = new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
    let json: unknown;

    try {
      json = JSON.parse(text);
    } catch (error) {
      throw new Error(
        `solution/tables/${name} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const result = v.safeParse(TABLE_FILE_SCHEMA, json);

    if (!result.success) {
      throw new Error(`solution/tables/${name} is invalid: ${formatIssues(result)}`);
    }

    const spec = result.output as DataverseTableSpec;

    tables.push(spec);
    sourceFiles.set(sourceKey(spec.name), `tables/${name}`);
  }

  if (tables.length === 0) {
    /* Legacy single files are still supported. */
    const candidates: [vscodeType.Uri, string][] = [
      [vscode.Uri.joinPath(folderUri, "tables.json"), "tables.json"],
      [vscode.Uri.joinPath(rootUri, "dataverse.schema.json"), "../dataverse.schema.json"],
    ];

    for (const [uri, candidate] of candidates) {
      try {
        const text = new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
        const json = JSON.parse(text) as unknown;
        const result = v.safeParse(DATAVERSE_SCHEMA_SCHEMA, json);

        if (!result.success) {
          throw new Error(`Invalid table schema: ${formatIssues(result)}`);
        }

        for (const table of result.output.tables) {
          tables.push(table);
          sourceFiles.set(sourceKey(table.name), candidate);
        }

        break;
      } catch {
        // Try the next legacy location.
      }
    }
  }

  const document: DataverseSchemaDocument = {
    prefix: config.publisher.prefix,
    solution: config.solution || undefined,
    languageCode: config.languageCode,
    tables,
  };

  return { document, sourceFiles };
}

export function resolveTableSchema(
  loaded: LoadedTableFiles,
  config: SolutionConfig,
): ResolvedSchema {
  return resolveDataverseSchema(loaded.document, {
    prefix: config.publisher.prefix,
    solution: config.solution || undefined,
  });
}

function syncFor(
  column: ResolvedColumn,
  table: ResolvedTable,
  fallback: DataverseSyncMode,
): DataverseSyncMode {
  return column.sync ?? table.sync ?? fallback;
}

function requiredName(value: string | undefined): string | undefined {
  return value == null || value.length === 0 ? undefined : value;
}

function changesForColumn(
  column: ResolvedColumn,
  existing: EntityAttributeInfo,
  sync: DataverseSyncMode,
): string[] {
  const changes: string[] = [];

  if (column.displayName !== existing.displayName) {
    changes.push(`~ display name: ${existing.displayName ?? "?"} -> ${column.displayName}`);
  }

  if (column.description != null && column.description !== existing.description) {
    changes.push("~ description");
  }

  const existingRequired =
    existing.requiredLevel === "ApplicationRequired" || existing.requiredLevel === "SystemRequired";

  if (column.required !== existingRequired) {
    changes.push(
      `~ required: ${existingRequired ? "required" : "optional"} -> ${column.required ? "required" : "optional"}`,
    );
  }

  if (
    (column.type === "string" || column.type === "memo") &&
    column.maxLength != null &&
    existing.maxLength != null &&
    column.maxLength !== existing.maxLength &&
    (sync === "replace" || column.maxLength > existing.maxLength)
  ) {
    changes.push(`~ maxLength: ${existing.maxLength} -> ${column.maxLength}`);
  }

  if (
    (column.type === "decimal" || column.type === "money") &&
    column.precision != null &&
    existing.precision != null &&
    column.precision !== existing.precision
  ) {
    changes.push(`~ precision: ${existing.precision} -> ${column.precision}`);
  }

  if (
    (column.type === "string" || column.type === "memo" || column.type === "datetime") &&
    column.format != null &&
    existing.format != null &&
    column.format !== existing.format
  ) {
    changes.push(`~ format: ${existing.format ?? "?"} -> ${column.format}`);
  }

  return changes;
}

export function optionChangesForColumn(
  column: ResolvedColumn,
  existing: EntityAttributeInfo,
  currentOptions: { value: number; label: string; description?: string }[],
  sync: DataverseSyncMode,
): {
  changes: OptionChange[];
  order?: number[];
  items: SolutionPlanItem[];
  blockers: SolutionPlanItem[];
} {
  const changes: OptionChange[] = [];
  const items: SolutionPlanItem[] = [];
  const blockers: SolutionPlanItem[] = [];
  const currentByValue = new Map(currentOptions.map((option) => [option.value, option]));
  const matchedExisting = new Set<number>();
  const desiredValues = new Set<number>();
  const usedValues = new Set(currentOptions.map((option) => option.value));
  let nextValue = Math.max(100000000, ...currentOptions.map((option) => option.value + 1));
  const planned: { label: string; value: number; explicit: boolean }[] = [];

  for (const desired of column.options) {
    let value = desired.value;

    if (desired.explicit !== true) {
      const byLabel = currentOptions.find(
        (option) => option.label.toLowerCase() === desired.label.toLowerCase(),
      );

      if (byLabel != null) {
        value = byLabel.value;
      } else {
        while (usedValues.has(value)) {
          value = nextValue++;
        }

        usedValues.add(value);
      }
    }

    planned.push({ label: desired.label, value, explicit: desired.explicit === true });
    desiredValues.add(value);
  }

  for (const desired of planned) {
    const exact = currentByValue.get(desired.value);
    const byLabel =
      exact == null
        ? currentOptions.find(
            (option) => option.label.toLowerCase() === desired.label.toLowerCase(),
          )
        : undefined;
    const current = exact ?? byLabel;

    if (current == null) {
      changes.push({
        action: "insert",
        value: desired.value,
        label: desired.label,
      });
      items.push({
        kind: "option",
        action: "create",
        name: `${column.logicalName}:${desired.value}`,
        label: desired.label,
        reason: "option does not exist",
        sourceFile: undefined,
      });
      continue;
    }

    matchedExisting.add(current.value);

    if (exact == null && desired.explicit) {
      /* An explicit value points at a different option with the same label. */
      blockers.push({
        kind: "option",
        action: "conflict",
        name: `${column.logicalName}:${desired.value}`,
        label: desired.label,
        reason: `Option label already exists with value ${current.value}; use that value in the table file.`,
      });
    }

    if (desired.label !== current.label) {
      changes.push({
        action: "update",
        value: current.value,
        label: desired.label,
        previousLabel: current.label,
      });
      items.push({
        kind: "option",
        action: "update",
        name: `${column.logicalName}:${current.value}`,
        label: desired.label,
        reason: `label "${current.label}" -> "${desired.label}"`,
      });
    }
  }

  const extras = currentOptions.filter((option) => !matchedExisting.has(option.value));

  for (const extra of extras) {
    if (sync === "replace") {
      changes.push({ action: "delete", value: extra.value, label: extra.label });
      items.push({
        kind: "option",
        action: "update",
        name: `${column.logicalName}:${extra.value}`,
        label: extra.label,
        reason: "remove option",
      });
    } else {
      items.push({
        kind: "option",
        action: "skip",
        name: `${column.logicalName}:${extra.value}`,
        label: extra.label,
        reason: "extra option left unchanged (additive sync)",
      });
    }
  }

  let order: number[] | undefined;

  if (sync === "replace") {
    const desiredOrder = planned.map((option) => option.value);
    const currentOrder = currentOptions
      .map((option) => option.value)
      .filter((value) => desiredValues.has(value));

    if (
      desiredOrder.length === currentOrder.length &&
      desiredOrder.some((value, index) => currentOrder[index] !== value)
    ) {
      order = desiredOrder;
      items.push({
        kind: "option",
        action: "update",
        name: `${column.logicalName}:order`,
        reason: "reorder options",
      });
    }
  }

  return { changes, order, items, blockers };
}

export async function planTables(
  client: DataverseSolutionClient,
  schema: ResolvedSchema,
  options: {
    defaultSync: DataverseSyncMode;
    sourceFiles: Map<string, string>;
  },
): Promise<TablePlan> {
  const plan: TablePlan = {
    schema,
    items: [],
    blockers: [],
    tablesToCreate: [],
    columnsToCreate: [],
    lookupsToCreate: [],
    updates: [],
    changedEntities: new Set(),
    sourceFiles: options.sourceFiles,
  };

  for (const table of schema.tables) {
    const sourceFile = options.sourceFiles.get(table.name.toLowerCase());
    const existing = await client.getEntity(table.logicalName);

    if (existing == null) {
      plan.tablesToCreate.push({ table, primaryName: true });
      plan.items.push({
        kind: "table",
        action: "create",
        name: table.logicalName,
        label: table.displayName,
        reason: "table does not exist",
        sourceFile,
      });
      plan.items.push({
        kind: "column",
        action: "create",
        name: table.primaryName.logicalName,
        label: table.primaryName.displayName,
        reason: "primary name column",
        sourceFile,
      });

      for (const column of table.columns) {
        if (column.type === "lookup") {
          plan.lookupsToCreate.push({ table, column });
          plan.items.push({
            kind: "lookup",
            action: "create",
            name: `${table.logicalName}.${column.logicalName}`,
            label: column.displayName,
            reason: `lookup -> ${column.targetLogicalName}`,
            sourceFile,
          });
        } else {
          plan.columnsToCreate.push({ table, column });
          plan.items.push({
            kind: "column",
            action: "create",
            name: `${table.logicalName}.${column.logicalName}`,
            label: column.displayName,
            reason: column.type,
            sourceFile,
          });
        }
      }

      plan.changedEntities.add(table.logicalName);
      continue;
    }

    plan.items.push({
      kind: "table",
      action: "skip",
      name: table.logicalName,
      label: table.displayName,
      reason: "table already exists",
      sourceFile,
    });

    const primary = existing.attributes.get(table.primaryName.logicalName.toLowerCase());

    if (primary == null) {
      plan.blockers.push({
        kind: "column",
        action: "conflict",
        name: table.primaryName.logicalName,
        label: table.primaryName.displayName,
        reason: "primary name column is missing and cannot be added to an existing table",
        sourceFile,
      });
    } else if (!sameType(primary, "string")) {
      plan.blockers.push({
        kind: "column",
        action: "conflict",
        name: table.primaryName.logicalName,
        label: table.primaryName.displayName,
        reason: `existing ${typeNameForAttribute(primary) ?? "unknown type"}, expected StringType`,
        sourceFile,
      });
    }

    for (const column of table.columns) {
      let current = existing.attributes.get(column.logicalName.toLowerCase());
      const sync = syncFor(column, table, options.defaultSync);

      if (
        current != null &&
        column.type !== "lookup" &&
        sync !== "create-only" &&
        CAST_BY_TYPE[column.type] != null
      ) {
        try {
          const details = await client.getAttributeDetails(
            table.logicalName,
            column.logicalName,
            CAST_BY_TYPE[column.type]!,
          );

          if (details != null) {
            current = { ...current, ...details };
            existing.attributes.set(column.logicalName.toLowerCase(), current);
          }
        } catch {
          // Fall back to the summary metadata when the typed cast is unavailable.
        }
      }

      if (current == null) {
        if (column.type === "lookup") {
          plan.lookupsToCreate.push({ table, column });
          plan.items.push({
            kind: "lookup",
            action: "create",
            name: `${table.logicalName}.${column.logicalName}`,
            label: column.displayName,
            reason: `lookup -> ${column.targetLogicalName}`,
            sourceFile,
          });
        } else {
          plan.columnsToCreate.push({ table, column });
          plan.items.push({
            kind: "column",
            action: "create",
            name: `${table.logicalName}.${column.logicalName}`,
            label: column.displayName,
            reason: column.type,
            sourceFile,
          });
        }

        plan.changedEntities.add(table.logicalName);
        continue;
      }

      if (current.attributeOf != null) {
        plan.items.push({
          kind: "column",
          action: "skip",
          name: `${table.logicalName}.${column.logicalName}`,
          label: column.displayName,
          reason: `lookup shadow column for ${current.attributeOf}; remove it from the table file`,
          sourceFile,
        });
        continue;
      }

      if (!sameType(current, column.type)) {
        plan.blockers.push({
          kind: "column",
          action: "conflict",
          name: `${table.logicalName}.${column.logicalName}`,
          label: column.displayName,
          reason: `existing ${typeNameForAttribute(current) ?? "unknown type"}, expected ${expectedTypeName(column.type)}`,
          sourceFile,
        });
        continue;
      }

      if (current.isManaged === true || current.isCustomizable === false) {
        plan.blockers.push({
          kind: "column",
          action: "conflict",
          name: `${table.logicalName}.${column.logicalName}`,
          label: column.displayName,
          reason: "column is managed or not customizable",
          sourceFile,
        });
        continue;
      }

      if (column.type === "lookup") {
        plan.items.push({
          kind: "lookup",
          action: "skip",
          name: `${table.logicalName}.${column.logicalName}`,
          label: column.displayName,
          reason: "lookup already exists",
          sourceFile,
        });
        continue;
      }

      if (sync === "create-only") {
        plan.items.push({
          kind: "column",
          action: "skip",
          name: `${table.logicalName}.${column.logicalName}`,
          label: column.displayName,
          reason: "column already exists (create-only sync)",
          sourceFile,
        });
        continue;
      }

      const changes = changesForColumn(column, current, sync);
      let optionResult:
        | {
            changes: OptionChange[];
            order?: number[];
            items: SolutionPlanItem[];
            blockers: SolutionPlanItem[];
          }
        | undefined;

      if (column.type === "choice" || column.type === "multichoice") {
        const currentOptions = await client.getChoiceOptions(
          table.logicalName,
          column.logicalName,
          column.type === "multichoice",
        );

        if (currentOptions.isGlobal) {
          plan.blockers.push({
            kind: "column",
            action: "conflict",
            name: `${table.logicalName}.${column.logicalName}`,
            label: column.displayName,
            reason:
              "column uses a global choice; manage the global choice separately or convert it to a local choice",
            sourceFile,
          });
          continue;
        }

        optionResult = optionChangesForColumn(column, current, currentOptions.options, sync);
        changes.push(...optionResult.changes.map((change) => optionChangeLabel(change)));

        if (optionResult.order != null) {
          changes.push("~ option order");
        }

        plan.items.push(...optionResult.items);
        plan.blockers.push(...optionResult.blockers);
      }

      if (changes.length === 0) {
        plan.items.push({
          kind: "column",
          action: "skip",
          name: `${table.logicalName}.${column.logicalName}`,
          label: column.displayName,
          reason: "up to date",
          sourceFile,
        });
        continue;
      }

      plan.updates.push({
        table,
        column,
        sync,
        changes,
        optionChanges: optionResult?.changes ?? [],
        optionOrder: optionResult?.order,
      });
      plan.items.push({
        kind: "column",
        action: "update",
        name: `${table.logicalName}.${column.logicalName}`,
        label: column.displayName,
        reason: changes.join(", "),
        changes,
        sourceFile,
      });
      plan.changedEntities.add(table.logicalName);
    }
  }

  return plan;
}

function optionChangeLabel(change: OptionChange): string {
  switch (change.action) {
    case "insert":
      return `+ option ${change.label} (${change.value})`;
    case "update":
      return `~ option ${change.previousLabel ?? change.label} -> ${change.label} (${change.value})`;
    case "delete":
      return `- option ${change.label} (${change.value})`;
  }
}

function labelPayload(text: string, languageCode: number): JsonObject {
  return {
    "@odata.type": "Microsoft.Dynamics.CRM.Label",
    LocalizedLabels: [
      {
        "@odata.type": "Microsoft.Dynamics.CRM.LocalizedLabel",
        Label: text,
        LanguageCode: languageCode,
        IsManaged: false,
      },
    ],
  };
}

function applyMetadataChanges(
  metadata: JsonObject,
  column: ResolvedColumn,
  languageCode: number,
  changes: string[],
): JsonObject {
  const next = structuredClone(metadata);
  const has = (prefix: string): boolean => changes.some((change) => change.startsWith(prefix));

  if (has("~ display name")) {
    next.DisplayName = labelPayload(column.displayName, languageCode);
  }

  if (has("~ description") && column.description != null) {
    next.Description = labelPayload(column.description, languageCode);
  }

  if (has("~ required")) {
    next.RequiredLevel = {
      Value: column.required ? "ApplicationRequired" : "None",
      CanBeChanged: true,
      ManagedPropertyLogicalName: "canmodifyrequirementlevelsettings",
    };
  }

  if (has("~ maxLength") && column.maxLength != null) {
    next.MaxLength = column.maxLength;
  }

  if (has("~ precision") && column.precision != null) {
    if (column.type === "money") {
      next.PrecisionSource = 0;
    }

    next.Precision = column.precision;
  }

  if (has("~ format") && column.format != null) {
    if (column.type === "string") {
      next.FormatName = { Value: column.format };
    } else {
      next.Format = column.format;
    }
  }

  return next;
}

export async function applyTablePlan(
  client: DataverseSolutionClient,
  plan: TablePlan,
  languageCode: number,
  onProgress?: (message: string) => void,
): Promise<SolutionApplyResult> {
  const result: SolutionApplyResult = { created: [], updated: [], skipped: [], failures: [] };
  const failedTables = new Set<string>();
  const publish = new Set<string>(plan.changedEntities);

  for (const { table } of plan.tablesToCreate) {
    onProgress?.(`Creating table ${table.logicalName}…`);

    try {
      await client.createEntity(buildEntityDefinition(table, languageCode));
      result.created.push(`table ${table.logicalName}`);
      publish.add(table.logicalName);
    } catch (error) {
      failedTables.add(table.logicalName);
      result.failures.push({
        item: `table ${table.logicalName}`,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  for (const { table, column } of plan.columnsToCreate) {
    if (failedTables.has(table.logicalName)) {
      continue;
    }

    onProgress?.(`Creating column ${table.logicalName}.${column.logicalName}…`);

    try {
      await client.createAttribute(
        table.logicalName,
        buildAttributeDefinition(column, languageCode),
      );
      result.created.push(`column ${table.logicalName}.${column.logicalName}`);
      publish.add(table.logicalName);
    } catch (error) {
      result.failures.push({
        item: `column ${table.logicalName}.${column.logicalName}`,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  for (const { table, column } of plan.lookupsToCreate) {
    if (failedTables.has(table.logicalName)) {
      continue;
    }

    onProgress?.(`Creating lookup ${table.logicalName}.${column.logicalName}…`);

    try {
      await client.createRelationship(buildRelationshipDefinition(table, column, languageCode));
      result.created.push(`lookup ${table.logicalName}.${column.logicalName}`);
      publish.add(table.logicalName);
    } catch (error) {
      result.failures.push({
        item: `lookup ${table.logicalName}.${column.logicalName}`,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  for (const update of plan.updates) {
    if (failedTables.has(update.table.logicalName)) {
      continue;
    }

    const key = `${update.table.logicalName}.${update.column.logicalName}`;
    onProgress?.(`Updating column ${key}…`);

    try {
      const cast = CAST_BY_TYPE[update.column.type];

      if (cast == null) {
        throw new Error(`Unsupported column type ${update.column.type}.`);
      }

      const metadata = await client.getAttributeMetadata(
        update.table.logicalName,
        update.column.logicalName,
        cast,
      );

      if (metadata == null) {
        throw new Error("Column metadata could not be read.");
      }

      if (
        update.changes.some(
          (change) =>
            !change.startsWith("+ option") &&
            !change.startsWith("~ option") &&
            !change.startsWith("- option"),
        )
      ) {
        await client.updateAttribute(
          update.table.logicalName,
          update.column.logicalName,
          applyMetadataChanges(metadata, update.column, languageCode, update.changes),
        );
        result.updated.push(`column ${key}`);
        publish.add(update.table.logicalName);
      }

      for (const change of update.optionChanges) {
        if (change.action === "insert") {
          await client.insertOptionValue({
            entityLogicalName: update.table.logicalName,
            attributeLogicalName: update.column.logicalName,
            value: change.value,
            label: change.label,
            description: change.description,
            languageCode,
          });
          result.created.push(`option ${key}:${change.value}`);
        } else if (change.action === "update") {
          await client.updateOptionValue({
            entityLogicalName: update.table.logicalName,
            attributeLogicalName: update.column.logicalName,
            value: change.value,
            label: change.label,
            description: change.description,
            mergeLabels: true,
            languageCode,
          });
          result.updated.push(`option ${key}:${change.value}`);
        } else {
          await client.deleteOptionValue({
            entityLogicalName: update.table.logicalName,
            attributeLogicalName: update.column.logicalName,
            value: change.value,
          });
          result.updated.push(`option ${key}:${change.value} (deleted)`);
        }

        publish.add(update.table.logicalName);
      }

      if (update.optionOrder != null && update.optionOrder.length > 0) {
        await client.orderOption({
          entityLogicalName: update.table.logicalName,
          attributeLogicalName: update.column.logicalName,
          values: update.optionOrder,
        });
        result.updated.push(`option order ${key}`);
        publish.add(update.table.logicalName);
      }
    } catch (error) {
      result.failures.push({
        item: `column ${key}`,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (publish.size > 0) {
    onProgress?.(`Publishing ${publish.size} table(s)…`);

    try {
      await client.publishEntities([...publish]);
    } catch (error) {
      result.failures.push({
        item: "publish",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return result;
}

function attributeTypeToColumnType(
  attribute: EntityAttributeInfo,
): DataverseColumnSpec["type"] | undefined {
  switch (attribute.attributeTypeName ?? attribute.attributeType) {
    case "StringType":
    case "String":
      return "string";
    case "MemoType":
    case "Memo":
      return "memo";
    case "IntegerType":
    case "Integer":
      return "integer";
    case "BigIntType":
    case "BigInt":
      return "bigint";
    case "DecimalType":
    case "Decimal":
      return "decimal";
    case "MoneyType":
    case "Money":
      return "money";
    case "BooleanType":
    case "Boolean":
      return "boolean";
    case "DateTimeType":
    case "DateTime":
      return "datetime";
    case "PicklistType":
    case "Picklist":
      return "choice";
    case "MultiSelectPicklistType":
    case "Virtual":
      return "multichoice";
    case "LookupType":
    case "Lookup":
      return "lookup";
    default:
      return undefined;
  }
}

export async function pullTableSpec(
  client: DataverseSolutionClient,
  metadataId: string,
  prefix: string,
): Promise<{ spec: DataverseTableSpec; sourceFile: string } | undefined> {
  const entity = await client.getEntityByMetadataId(metadataId);

  if (entity == null || entity.isCustomEntity !== true || entity.isManaged === true) {
    return undefined;
  }

  if (!entity.logicalName.toLowerCase().startsWith(prefix.toLowerCase())) {
    return undefined;
  }

  const tableName = entity.logicalName.slice(prefix.length);
  const primaryAttributeName = entity.primaryNameAttribute;
  const primary =
    primaryAttributeName == null
      ? undefined
      : entity.attributes.get(primaryAttributeName.toLowerCase());

  if (
    primaryAttributeName == null ||
    primary == null ||
    !primary.logicalName.toLowerCase().startsWith(prefix.toLowerCase())
  ) {
    return undefined;
  }

  let primaryDetails = primary;

  try {
    const fetched = await client.getAttributeDetails(
      entity.logicalName,
      primary.logicalName,
      "StringAttributeMetadata",
    );

    if (fetched != null) {
      primaryDetails = { ...primary, ...fetched };
    }
  } catch {
    // Keep the summary metadata.
  }

  const columns: DataverseColumnSpec[] = [];
  const lookupNames = new Set(
    [...entity.attributes.values()]
      .filter(
        (attribute) =>
          attribute.attributeTypeName === "LookupType" || attribute.attributeType === "Lookup",
      )
      .map((attribute) => attribute.logicalName.toLowerCase()),
  );
  for (const attribute of entity.attributes.values()) {
    if (attribute.logicalName.toLowerCase() === primaryAttributeName.toLowerCase()) {
      continue;
    }

    if (
      attribute.isCustomAttribute !== true ||
      attribute.isManaged === true ||
      isLookupShadowColumn(attribute, lookupNames) ||
      !attribute.logicalName.toLowerCase().startsWith(prefix.toLowerCase())
    ) {
      continue;
    }

    const type = attributeTypeToColumnType(attribute);

    if (type == null) {
      continue;
    }

    let details = attribute;

    if (type !== "lookup" && CAST_BY_TYPE[type] != null) {
      try {
        const fetched = await client.getAttributeDetails(
          entity.logicalName,
          attribute.logicalName,
          CAST_BY_TYPE[type]!,
        );

        if (fetched != null) {
          details = { ...attribute, ...fetched };
        }
      } catch {
        // Keep the summary metadata.
      }
    }

    const column: DataverseColumnSpec = {
      name: attribute.logicalName.slice(prefix.length),
      type,
      displayName: details.displayName,
      description: details.description,
      required: details.requiredLevel === "ApplicationRequired",
      maxLength: details.maxLength,
      format: details.format,
      precision: details.precision,
      minValue: details.minValue,
      maxValue: details.maxValue,
      options: [],
      optionSetBase: 100000000,
      autoNumberFormat: details.autoNumberFormat,
      ...(type === "boolean" && typeof details.defaultValue === "boolean"
        ? { defaultValue: details.defaultValue }
        : {}),
    };

    if (type === "choice" || type === "multichoice") {
      const options = await client.getChoiceOptions(
        entity.logicalName,
        attribute.logicalName,
        type === "multichoice",
      );

      if (options.isGlobal) {
        continue;
      }

      column.options = options.options.map((option) => ({
        label: option.label,
        value: option.value,
      }));
    }

    if (type === "lookup") {
      const lookup = await client.getLookupInfo(entity.logicalName, attribute.logicalName);
      const target = lookup?.targets[0];

      if (target == null) {
        continue;
      }

      column.target = target;

      if (lookup?.relationshipSchemaName?.toLowerCase().startsWith(prefix.toLowerCase())) {
        column.relationshipName = lookup.relationshipSchemaName;
      }
    }

    columns.push(column);
  }

  const spec: DataverseTableSpec = {
    name: tableName,
    displayName: entity.displayName,
    displayCollectionName: entity.displayCollectionName,
    description: entity.description,
    ownership: entity.ownershipType === "OrganizationOwned" ? "OrganizationOwned" : "UserOwned",
    primaryName: {
      name: primary.logicalName.slice(prefix.length),
      displayName: primaryDetails.displayName,
      description: primaryDetails.description,
      maxLength: primaryDetails.maxLength ?? 200,
      autoNumberFormat: primaryDetails.autoNumberFormat,
    },
    columns,
  };

  return {
    spec,
    sourceFile: `tables/${tableName.toLowerCase()}.json`,
  };
}

export function tableFileContent(spec: DataverseTableSpec): string {
  return prettyJson(spec);
}
