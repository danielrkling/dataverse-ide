import type * as vscodeType from "vscode";

import {
  readSolutionConfig,
  readSolutionLocalConfig,
  solutionFolderUri,
  writeSolutionLocalConfig,
} from "./config.js";
import { DataverseSolutionClient } from "./client.js";
import {
  applyConnectionReferencePlan,
  planConnectionReference,
  resolveFlowReferences,
} from "./connections.js";
import {
  applyEnvironmentVariablePlan,
  parseEnvironmentVariables,
  planEnvironmentVariable,
} from "./envVars.js";
import { applyFlowPlan, parseFlowSpec, planFlow } from "./flows.js";
import { readManifest, writeManifest } from "./manifest.js";
import { errorMessage, interpolate, prettyJson, sha256Hex } from "./pure.js";
import { applyRolePlan, parseRoleSpec, planRole } from "./roles.js";
import {
  applyTablePlan,
  loadTableFiles,
  planTables,
  resolveTableSchema,
  type LoadedTableFiles,
  type TablePlan,
} from "./tables.js";

import type {
  ConnectionReferenceSpec,
  FlowSpec,
  RoleSpec,
  SolutionApplyResult,
  SolutionConfig,
  SolutionLocalConfig,
  SolutionManifest,
  SolutionPlan,
  SolutionPlanItem,
} from "./types.js";
import { parseConnectionReferences } from "./connections.js";

export type SolutionInputs = {
  config: SolutionConfig;
  local: SolutionLocalConfig;
  folderUri: vscodeType.Uri;
  tables: LoadedTableFiles;
  roles: { spec: RoleSpec; sourceFile: string }[];
  flows: { spec: FlowSpec; sourceFile: string }[];
  references: Record<string, ConnectionReferenceSpec>;
  environmentVariables: ReturnType<typeof parseEnvironmentVariables>;
};

export type SolutionRunOptions = {
  mode: "plan" | "push";
  /** Workspace-relative file paths to scope the run to. Empty means everything. */
  paths?: string[];
  force?: boolean;
  variables?: Record<string, string>;
  onProgress?: (message: string) => void;
};

export type SolutionRunResult = {
  config: SolutionConfig;
  plan: SolutionPlan;
  apply?: SolutionApplyResult;
  solutionExists: boolean;
  managed: boolean;
};

async function readJsonFile(
  vscode: typeof vscodeType,
  folderUri: vscodeType.Uri,
  relativePath: string,
): Promise<string | undefined> {
  try {
    const uri = vscode.Uri.joinPath(folderUri, ...relativePath.split("/"));
    const bytes = await vscode.workspace.fs.readFile(uri);

    return new TextDecoder().decode(bytes);
  } catch {
    return undefined;
  }
}

export async function loadSolutionInputs(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
): Promise<SolutionInputs> {
  const config = (await readSolutionConfig(vscode, rootUri)).config;
  const local = await readSolutionLocalConfig(vscode, rootUri);
  const folderUri = solutionFolderUri(vscode, rootUri, config);
  const tables = await loadTableFiles(vscode, folderUri, config);
  const roles: SolutionInputs["roles"] = [];
  const flows: SolutionInputs["flows"] = [];

  for (const directory of ["roles", "flows"]) {
    let entries: Array<[string, vscodeType.FileType]> = [];

    try {
      entries = await vscode.workspace.fs.readDirectory(vscode.Uri.joinPath(folderUri, directory));
    } catch {
      entries = [];
    }

    for (const [name, type] of entries) {
      if ((type & vscode.FileType.File) === 0 || !name.toLowerCase().endsWith(".json")) {
        continue;
      }

      const relativePath = `${directory}/${name}`;
      const text = await readJsonFile(vscode, folderUri, relativePath);

      if (text == null) {
        continue;
      }

      if (directory === "roles") {
        roles.push({ spec: parseRoleSpec(text, relativePath), sourceFile: relativePath });
      } else {
        flows.push({ spec: parseFlowSpec(text, relativePath), sourceFile: relativePath });
      }
    }
  }

  const referencesText = await readJsonFile(vscode, folderUri, "connection-references.json");
  const references =
    referencesText == null
      ? {}
      : parseConnectionReferences(referencesText, "connection-references.json");
  const environmentText = await readJsonFile(vscode, folderUri, "environment-variables.json");
  const environmentVariables =
    environmentText == null
      ? []
      : parseEnvironmentVariables(environmentText, "environment-variables.json");

  return {
    config,
    local,
    folderUri,
    tables,
    roles,
    flows,
    references,
    environmentVariables,
  };
}

export type SolutionValidationIssue = {
  severity: "error" | "warning";
  sourceFile?: string;
  message: string;
};

export type SolutionValidationResult = {
  config: SolutionConfig;
  folder: string;
  counts: {
    tables: number;
    columns: number;
    roles: number;
    flows: number;
    environmentVariables: number;
    connectionReferences: number;
  };
  issues: SolutionValidationIssue[];
};

async function readComponentFiles(
  vscode: typeof vscodeType,
  folderUri: vscodeType.Uri,
  directory: string,
): Promise<[string, string][]> {
  let entries: Array<[string, vscodeType.FileType]> = [];

  try {
    entries = await vscode.workspace.fs.readDirectory(vscode.Uri.joinPath(folderUri, directory));
  } catch {
    return [];
  }

  const files: [string, string][] = [];

  for (const [name, type] of entries) {
    if ((type & vscode.FileType.File) === 0 || !name.toLowerCase().endsWith(".json")) {
      continue;
    }

    const relativePath = `${directory}/${name}`;
    const text = await readJsonFile(vscode, folderUri, relativePath);

    if (text != null) {
      files.push([relativePath, text]);
    }
  }

  return files;
}

/*
 * Validate every solution component file without calling Dataverse. This is
 * the fast feedback loop before Plan/Push: it catches JSON/schema errors,
 * broken lookup targets, flow connection aliases, missing solution settings
 * and duplicate environment variable names.
 */
export async function validateSolutionInputs(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
): Promise<SolutionValidationResult> {
  const { config } = await readSolutionConfig(vscode, rootUri);
  const local = await readSolutionLocalConfig(vscode, rootUri);
  const folderUri = solutionFolderUri(vscode, rootUri, config);
  const issues: SolutionValidationIssue[] = [];
  const add = (severity: "error" | "warning", message: string, sourceFile?: string): void => {
    issues.push({ severity, message, sourceFile });
  };

  if (config.solution.trim().length === 0) {
    add("error", 'Set "solution" in dataverse/solution.json.', "solution.json");
  }

  if ((config.publisher.prefix ?? "").trim().length === 0) {
    add(
      "warning",
      'Set "publisher.prefix" in dataverse/solution.json before pushing new metadata.',
      "solution.json",
    );
  }

  try {
    await vscode.workspace.fs.stat(folderUri);
  } catch {
    add(
      "error",
      `Solution folder "${config.folder}" does not exist. Run Initialize Solution or Pull Solution first.`,
      "solution.json",
    );
  }

  let tables: LoadedTableFiles | undefined;

  try {
    tables = await loadTableFiles(vscode, folderUri, config);
  } catch (error) {
    add("error", errorMessage(error), "tables");
  }

  const tableCount = tables?.document.tables.length ?? 0;

  if (tables != null) {
    if (tableCount === 0) {
      add("warning", "No table files found in dataverse/tables/.", "tables");
    } else {
      const seenTables = new Map<string, string>();

      for (const table of tables.document.tables) {
        const key = table.name.toLowerCase();

        if (seenTables.has(key)) {
          add("error", `Table "${table.name}" is defined more than once.`, "tables");
        } else {
          seenTables.set(key, table.name);
        }

        const seenColumns = new Map<string, string>();

        for (const column of table.columns) {
          const columnKey = column.name.toLowerCase();

          if (seenColumns.has(columnKey)) {
            add(
              "error",
              `Column "${column.name}" is defined more than once in table "${table.name}".`,
              "tables",
            );
          } else {
            seenColumns.set(columnKey, column.name);
          }
        }
      }

      try {
        resolveTableSchema(tables, config);
      } catch (error) {
        add("error", errorMessage(error), "tables");
      }
    }
  }

  const roleSpecs: { spec: RoleSpec; sourceFile: string }[] = [];

  const seenRoles = new Map<string, string>();

  for (const [sourceFile, text] of await readComponentFiles(vscode, folderUri, "roles")) {
    try {
      const spec = parseRoleSpec(text, sourceFile);
      const key = spec.name.toLowerCase();

      if (seenRoles.has(key)) {
        add(
          "warning",
          `Security role "${spec.name}" is defined more than once; the last file wins.`,
          sourceFile,
        );
      } else {
        seenRoles.set(key, sourceFile);
      }

      roleSpecs.push({ spec, sourceFile });
    } catch (error) {
      add("error", errorMessage(error), sourceFile);
    }
  }

  const flowSpecs: { spec: FlowSpec; sourceFile: string }[] = [];
  const seenFlows = new Map<string, string>();

  for (const [sourceFile, text] of await readComponentFiles(vscode, folderUri, "flows")) {
    try {
      const spec = parseFlowSpec(text, sourceFile);
      const key = spec.name.toLowerCase();

      if (seenFlows.has(key)) {
        add(
          "warning",
          `Cloud flow "${spec.name}" is defined more than once; the last file wins.`,
          sourceFile,
        );
      } else {
        seenFlows.set(key, sourceFile);
      }

      flowSpecs.push({ spec, sourceFile });
    } catch (error) {
      add("error", errorMessage(error), sourceFile);
    }
  }

  let references: Record<string, ConnectionReferenceSpec> = {};
  const referencesText = await readJsonFile(vscode, folderUri, "connection-references.json");

  if (referencesText != null) {
    try {
      references = parseConnectionReferences(referencesText, "connection-references.json");
    } catch (error) {
      add("error", errorMessage(error), "connection-references.json");
    }
  }

  let environmentVariables: ReturnType<typeof parseEnvironmentVariables> = [];
  const environmentText = await readJsonFile(vscode, folderUri, "environment-variables.json");

  if (environmentText != null) {
    try {
      environmentVariables = parseEnvironmentVariables(
        environmentText,
        "environment-variables.json",
      );
    } catch (error) {
      add("error", errorMessage(error), "environment-variables.json");
    }
  }

  const variables = { ...config.variables, ...local.variables };

  for (const flow of flowSpecs) {
    try {
      const spec = interpolate(flow.spec, variables) as FlowSpec;

      resolveFlowReferences(spec, references);
    } catch (error) {
      add("error", errorMessage(error), flow.sourceFile);
    }
  }

  const seenEnvironmentNames = new Map<string, string>();

  for (const variable of environmentVariables) {
    const key = variable.schemaName.toLowerCase();

    if (seenEnvironmentNames.has(key)) {
      add(
        "warning",
        `Environment variable "${variable.schemaName}" is defined more than once.`,
        "environment-variables.json",
      );
    } else {
      seenEnvironmentNames.set(key, variable.schemaName);
    }
  }

  return {
    config,
    folder: config.folder,
    counts: {
      tables: tableCount,
      columns:
        tables?.document.tables.reduce((total, table) => total + table.columns.length, 0) ?? 0,
      roles: roleSpecs.length,
      flows: flowSpecs.length,
      environmentVariables: environmentVariables.length,
      connectionReferences: Object.keys(references).length,
    },
    issues,
  };
}

export function formatSolutionValidation(result: SolutionValidationResult): string {
  const errors = result.issues.filter((issue) => issue.severity === "error");
  const warnings = result.issues.filter((issue) => issue.severity === "warning");
  const lines: string[] = [];

  lines.push("# Dataverse solution validation");
  lines.push("");
  lines.push(`- **Solution:** \`${result.config.solution || "(not set)"}\``);
  lines.push(`- **Folder:** \`${result.folder}\``);
  lines.push(
    `- **Components:** ${result.counts.tables} table(s) · ${result.counts.columns} column(s) · ${result.counts.roles} role(s) · ${result.counts.flows} flow(s) · ${result.counts.environmentVariables} environment variable(s) · ${result.counts.connectionReferences} connection reference(s)`,
  );
  lines.push(
    `- **Result:** ${errors.length === 0 ? "OK" : `${errors.length} error(s)`}${warnings.length > 0 ? ` · ${warnings.length} warning(s)` : ""}`,
  );
  lines.push("");

  if (result.issues.length === 0) {
    lines.push("_No local validation issues found._");

    return lines.join("\n");
  }

  lines.push("```diff");

  for (const issue of [...errors, ...warnings]) {
    const symbol = issue.severity === "error" ? "!" : "~";
    const file = issue.sourceFile == null ? "" : ` [${issue.sourceFile}]`;

    lines.push(`${symbol} ${issue.message}${file}`);
  }

  lines.push("```");

  return lines.join("\n");
}

function workspacePath(config: SolutionConfig, folderRelativePath: string): string {
  return `${config.folder}/${folderRelativePath}`;
}

function selectedPathsSet(
  options: SolutionRunOptions,
  config: SolutionConfig,
): Set<string> | undefined {
  if (options.paths == null || options.paths.length === 0) {
    return undefined;
  }

  return new Set(
    options.paths.map((path) => {
      const normalized = path.replaceAll("\\", "/").replace(/^\/+/, "");

      return normalized.startsWith(`${config.folder}/`)
        ? normalized
        : `${config.folder}/${normalized}`;
    }),
  );
}

function isSelected(
  selected: Set<string> | undefined,
  config: SolutionConfig,
  folderRelativePath: string,
): boolean {
  return selected == null || selected.has(workspacePath(config, folderRelativePath));
}

function versionParts(value: string | undefined): number[] {
  return (value ?? "0.0.0.0")
    .split(".")
    .map((part) => Number.parseInt(part, 10))
    .map((part) => (Number.isFinite(part) ? part : 0));
}

function versionIsGreater(candidate: string, current: string | undefined): boolean {
  const left = versionParts(candidate);
  const right = versionParts(current);
  const length = Math.max(left.length, right.length);

  for (let index = 0; index < length; index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);

    if (difference !== 0) {
      return difference > 0;
    }
  }

  return false;
}

function mergeResult(target: SolutionApplyResult, source: SolutionApplyResult): void {
  target.created.push(...source.created);
  target.updated.push(...source.updated);
  target.skipped.push(...source.skipped);
  target.failures.push(...source.failures);
}

async function ensureSolution(
  client: DataverseSolutionClient,
  config: SolutionConfig,
  mode: "plan" | "push",
): Promise<{ solutionExists: boolean; managed: boolean; item: SolutionPlanItem }> {
  if (config.solution.trim().length === 0) {
    throw new Error('Set "solution" in dataverse/solution.json before planning or pushing.');
  }

  let solution = await client.getSolution(config.solution);

  if (solution == null) {
    if (mode === "plan") {
      return {
        solutionExists: false,
        managed: false,
        item: {
          kind: "solution",
          action: "create",
          name: config.solution,
          reason:
            config.publisher.prefix == null
              ? "publisher prefix required"
              : "solution does not exist",
        },
      };
    }

    if (config.publisher.prefix == null || config.publisher.prefix.trim().length === 0) {
      throw new Error(
        'Solution does not exist. Set "publisher.prefix" in dataverse/solution.json so it can be created.',
      );
    }

    const publisher = await client.ensurePublisher({
      uniqueName: config.publisher.uniqueName ?? config.solution,
      displayName: config.publisher.displayName,
      prefix: config.publisher.prefix,
      optionValuePrefix: config.publisher.optionValuePrefix,
    });

    solution = await client.ensureSolution({
      uniqueName: config.solution,
      displayName: config.publisher.displayName,
      version: config.version,
      publisherId: publisher.publisherid,
    });
  }

  if (solution.ismanaged === true) {
    if (mode === "push") {
      throw new Error(
        `Solution "${config.solution}" is managed and cannot be edited component-by-component.`,
      );
    }

    return {
      solutionExists: true,
      managed: true,
      item: {
        kind: "solution",
        action: "blocked",
        name: config.solution,
        reason: "managed solutions are read-only",
      },
    };
  }

  return {
    solutionExists: true,
    managed: false,
    item: {
      kind: "solution",
      action: "skip",
      name: config.solution,
      reason: `version ${solution.version ?? config.version}`,
    },
  };
}

export async function runSolution(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
  options: SolutionRunOptions,
): Promise<SolutionRunResult> {
  const inputs = await loadSolutionInputs(vscode, rootUri);
  const { config, local } = inputs;
  const selected = selectedPathsSet(options, config);
  const variables = { ...config.variables, ...local.variables, ...(options.variables ?? {}) };
  const bootstrapClient = new DataverseSolutionClient({ apiBaseUrl: config.apiBaseUrl });
  const client = new DataverseSolutionClient({
    apiBaseUrl: config.apiBaseUrl,
    solutionUniqueName: config.solution,
  });
  const solutionState = await ensureSolution(bootstrapClient, config, options.mode);
  const solution = await client.getSolution(config.solution);
  const components =
    solution == null ? [] : await client.getSolutionComponents(solution.solutionid);
  const solutionWorkflowIds = new Set(
    components
      .filter((component) => component.componenttype === 29)
      .map((component) => component.objectid),
  );
  const plan: SolutionPlan = {
    items: [solutionState.item],
    blockers: solutionState.item.action === "blocked" ? [solutionState.item] : [],
  };
  const applyResult: SolutionApplyResult = { created: [], updated: [], skipped: [], failures: [] };

  const schema =
    inputs.tables.document.tables.length === 0
      ? {
          prefix: config.publisher.prefix ?? "",
          solution: config.solution || undefined,
          languageCode: config.languageCode,
          tables: [],
        }
      : resolveTableSchema(inputs.tables, config);
  const tableSourceFiles = new Map<string, string>();

  for (const [tableName, relative] of inputs.tables.sourceFiles) {
    tableSourceFiles.set(tableName, relative);
  }

  const selectedTables =
    selected == null
      ? schema
      : {
          ...schema,
          tables: schema.tables.filter((table) => {
            const relative = tableSourceFiles.get(table.name.toLowerCase());

            return relative != null && isSelected(selected, config, relative);
          }),
        };
  const tablePlan = await planTables(client, selectedTables, {
    defaultSync: config.defaults.tableSync,
    sourceFiles: tableSourceFiles,
  });
  plan.items.push(...tablePlan.items);
  plan.blockers.push(...tablePlan.blockers);

  const selectedRoles = inputs.roles.filter((role) =>
    isSelected(selected, config, role.sourceFile),
  );
  const rolePlans = [];

  options.onProgress?.("Planning security roles…");

  for (const role of selectedRoles) {
    const rolePlan = await planRole(client, role.spec, {
      defaultSyncMode: config.defaults.roleSyncMode,
      sourceFile: role.sourceFile,
    });
    rolePlans.push(rolePlan);
    plan.items.push(rolePlan.item);

    if (rolePlan.action === "conflict") {
      plan.blockers.push(rolePlan.item);
    }
  }

  const selectedFlows = inputs.flows
    .filter((flow) => isSelected(selected, config, flow.sourceFile))
    .map((flow) => {
      try {
        return {
          ...flow,
          spec: interpolate(flow.spec, variables) as FlowSpec,
        };
      } catch (error) {
        throw new Error(`${flow.sourceFile}: ${errorMessage(error)}`);
      }
    });
  const flowPlans = [];
  const referencePlans = new Map<string, Awaited<ReturnType<typeof planConnectionReference>>>();
  const referencesSelected = isSelected(selected, config, "connection-references.json");
  const boundReferenceLogicalNames = new Set([
    ...Object.keys(local.connections),
    ...Object.values(inputs.references)
      .filter((reference) => reference.connectionId != null && reference.connectionId.length > 0)
      .map((reference) => reference.logicalName),
    ...inputs.flows.flatMap((flow) =>
      Object.values(flow.spec.connectionReferences ?? {})
        .filter((reference) => reference.connectionId != null && reference.connectionId.length > 0)
        .map((reference) => reference.logicalName),
    ),
  ]);

  options.onProgress?.("Planning cloud flows…");

  for (const flow of selectedFlows) {
    let references: Record<string, ConnectionReferenceSpec>;

    try {
      references = resolveFlowReferences(flow.spec, inputs.references);
    } catch (error) {
      const item: SolutionPlanItem = {
        kind: "flow",
        action: "blocked",
        name: flow.spec.name,
        reason: errorMessage(error),
        sourceFile: flow.sourceFile,
      };
      plan.items.push(item);
      plan.blockers.push(item);
      continue;
    }

    for (const [alias, reference] of Object.entries(references)) {
      if (referencePlans.has(reference.logicalName)) {
        continue;
      }

      const referencePlan = await planConnectionReference(
        client,
        alias,
        reference,
        local.connections[reference.logicalName],
      );
      referencePlans.set(reference.logicalName, referencePlan);
    }

    const flowPlan = await planFlow(client, flow.spec, {
      references,
      solutionWorkflowIds,
      activateDefault: config.defaults.activateFlows,
      sourceFile: flow.sourceFile,
      boundReferenceLogicalNames,
    });
    flowPlans.push(flowPlan);
    plan.items.push(flowPlan.item);

    if ((flowPlan.action as string) === "conflict") {
      plan.blockers.push(flowPlan.item);
    }
  }

  if (referencesSelected) {
    for (const [alias, reference] of Object.entries(inputs.references)) {
      if (referencePlans.has(reference.logicalName)) {
        continue;
      }

      const referencePlan = await planConnectionReference(
        client,
        alias,
        reference,
        local.connections[reference.logicalName],
      );
      referencePlans.set(reference.logicalName, referencePlan);
    }
  }

  for (const referencePlan of referencePlans.values()) {
    plan.items.push(referencePlan.item);

    if ((referencePlan.action as string) === "conflict") {
      plan.blockers.push(referencePlan.item);
    }
  }

  const environmentSelected = isSelected(selected, config, "environment-variables.json");
  const environmentPlans = [];

  if (environmentSelected) {
    options.onProgress?.("Planning environment variables…");

    for (const environmentVariable of inputs.environmentVariables) {
      const environmentPlan = await planEnvironmentVariable(
        client,
        environmentVariable,
        local.environmentVariables[environmentVariable.schemaName],
        "environment-variables.json",
      );
      environmentPlans.push(environmentPlan);
      plan.items.push(environmentPlan.item);

      if (environmentPlan.action === "conflict") {
        plan.blockers.push(environmentPlan.item);
      }
    }
  }

  if (options.mode === "plan") {
    return {
      config,
      plan,
      solutionExists: solutionState.solutionExists,
      managed: solutionState.managed,
    };
  }

  if (plan.blockers.length > 0) {
    throw new Error(
      `Solution plan has ${plan.blockers.length} blocker(s); fix them before pushing.`,
    );
  }

  options.onProgress?.("Applying connection references…");

  for (const referencePlan of referencePlans.values()) {
    mergeResult(applyResult, await applyConnectionReferencePlan(client, referencePlan));
  }

  options.onProgress?.("Applying environment variables…");

  for (const environmentPlan of environmentPlans) {
    mergeResult(applyResult, await applyEnvironmentVariablePlan(client, environmentPlan));
  }

  options.onProgress?.("Applying tables…");
  mergeResult(
    applyResult,
    await applyTablePlan(client, tablePlan, config.languageCode, options.onProgress),
  );

  options.onProgress?.("Applying security roles…");

  for (const rolePlan of rolePlans) {
    mergeResult(applyResult, (await applyRolePlan(client, rolePlan)).result);
  }

  options.onProgress?.("Applying cloud flows…");

  for (const flowPlan of flowPlans) {
    mergeResult(applyResult, await applyFlowPlan(client, flowPlan));
  }

  if (
    solution != null &&
    config.version !== solution.version &&
    versionIsGreater(config.version, solution.version)
  ) {
    try {
      await client.updateSolutionVersion(solution.solutionid, config.version);
      applyResult.updated.push(`solution ${config.solution} version ${config.version}`);
    } catch (error) {
      applyResult.failures.push({
        item: `solution ${config.solution} version`,
        message: errorMessage(error),
      });
    }
  }

  /* Refresh pull state for the files involved in this push. */
  const existingManifest = await readManifest(vscode, inputs.folderUri);
  const manifest: SolutionManifest = existingManifest ?? {
    pulledAt: new Date().toISOString(),
    solution: {
      uniqueName: config.solution,
      version: solution?.version ?? config.version,
      managed: solution?.ismanaged,
    },
    files: {},
    inventory: { tables: [], unsupported: {} },
  };

  if (applyResult.failures.length === 0) {
    const nextManifest: SolutionManifest = {
      ...manifest,
      files: { ...manifest.files },
    };

    for (const role of selectedRoles) {
      const uri = vscode.Uri.joinPath(inputs.folderUri, ...role.sourceFile.split("/"));
      const bytes = await vscode.workspace.fs.readFile(uri);
      nextManifest.files[role.sourceFile] = {
        ...(nextManifest.files[role.sourceFile] ?? {}),
        hash: await sha256Hex(bytes),
        component: `role ${role.spec.name}`,
      };
    }

    for (const flow of selectedFlows) {
      const uri = vscode.Uri.joinPath(inputs.folderUri, ...flow.sourceFile.split("/"));
      const bytes = await vscode.workspace.fs.readFile(uri);
      nextManifest.files[flow.sourceFile] = {
        ...(nextManifest.files[flow.sourceFile] ?? {}),
        hash: await sha256Hex(bytes),
        component: `flow ${flow.spec.name}`,
      };
    }

    for (const [tableName, relative] of inputs.tables.sourceFiles) {
      if (!selectedTables.tables.some((table) => table.name.toLowerCase() === tableName)) {
        continue;
      }

      const uri = relative.startsWith("../")
        ? vscode.Uri.joinPath(rootUri, ...relative.slice(3).split("/"))
        : vscode.Uri.joinPath(inputs.folderUri, ...relative.split("/"));
      const bytes = await vscode.workspace.fs.readFile(uri);
      nextManifest.files[relative] = {
        ...(nextManifest.files[relative] ?? {}),
        hash: await sha256Hex(bytes),
        component: `table ${tableName}`,
      };
    }

    for (const [relative, component] of [
      ["environment-variables.json", "environment variables"],
      ["connection-references.json", "connection references"],
    ] as const) {
      if (!isSelected(selected, config, relative)) {
        continue;
      }

      try {
        const uri = vscode.Uri.joinPath(inputs.folderUri, ...relative.split("/"));
        const bytes = await vscode.workspace.fs.readFile(uri);
        nextManifest.files[relative] = {
          ...(nextManifest.files[relative] ?? {}),
          hash: await sha256Hex(bytes),
          component,
        };
      } catch {
        // The file is optional.
      }
    }

    await writeManifest(vscode, inputs.folderUri, nextManifest);
  }

  /* Keep local environment values in sync when they were supplied in the source. */
  const localUpdates = { ...local.environmentVariables };

  for (const environmentPlan of environmentPlans) {
    if (environmentPlan.desiredCurrentValue != null) {
      localUpdates[environmentPlan.spec.schemaName] = environmentPlan.desiredCurrentValue;
    }
  }

  if (Object.keys(localUpdates).length > 0) {
    await writeSolutionLocalConfig(vscode, rootUri, {
      ...local,
      environmentVariables: localUpdates,
    });
  }

  return {
    config,
    plan,
    apply: applyResult,
    solutionExists: solutionState.solutionExists,
    managed: solutionState.managed,
  };
}

export function formatSolutionPlan(
  result: SolutionRunResult,
  context: { apiBaseUrl: string },
): string {
  const { plan, config } = result;
  const lines: string[] = [];
  const counts = { create: 0, update: 0, skip: 0, conflict: 0, blocked: 0 };

  for (const item of plan.items) {
    counts[item.action] += 1;
  }

  lines.push("# Dataverse solution plan");
  lines.push("");
  lines.push(`- **Solution:** \`${config.solution}\``);
  lines.push(`- **Organisation:** ${context.apiBaseUrl}`);
  lines.push(`- **Folder:** \`${config.folder}\``);
  lines.push(
    `- **Summary:** ${counts.create} create · ${counts.update} update · ${counts.skip} skip · ${counts.conflict + counts.blocked} blocked`,
  );
  lines.push("");

  const visibleItems = plan.items.filter((item) => item.action !== "skip");
  const hiddenSkips = plan.items.length - visibleItems.length;

  if (plan.items.length === 0) {
    lines.push("_No solution components found._");
    return lines.join("\n");
  }

  if (visibleItems.length === 0) {
    lines.push("_No changes. Everything is already up to date._");
  } else {
    lines.push("```diff");

    for (const item of visibleItems) {
      const symbol = item.action === "create" ? "+" : item.action === "update" ? "~" : "!";
      const label = item.label == null ? item.name : `${item.name} — ${item.label}`;
      const reason = item.reason == null ? "" : ` — ${item.reason}`;
      const file = item.sourceFile == null ? "" : ` [${item.sourceFile}]`;

      lines.push(`${symbol} ${item.kind} ${label} (${item.action}${reason})${file}`);

      for (const change of item.changes ?? []) {
        lines.push(`    ${change}`);
      }
    }

    lines.push("```");
  }

  if (hiddenSkips > 0) {
    lines.push("");
    lines.push(`_${hiddenSkips} unchanged item(s) hidden._`);
  }

  lines.push("");

  if (plan.blockers.length > 0) {
    lines.push("**Blockers**");
    lines.push("");

    for (const blocker of plan.blockers) {
      lines.push(
        `- \`${blocker.sourceFile ?? blocker.kind}\`: ${blocker.name} — ${blocker.reason ?? "blocked"}`,
      );
    }
  } else if (visibleItems.length > 0) {
    lines.push("No blockers. Run `Dataverse: Push Solution` to apply.");
  }

  return lines.join("\n");
}

export function formatApplyResult(result: SolutionApplyResult): string {
  const lines: string[] = [];

  if (result.created.length > 0) {
    lines.push(`Created: ${result.created.length}`);
    for (const item of result.created) {
      lines.push(`  + ${item}`);
    }
  }

  if (result.updated.length > 0) {
    lines.push(`Updated: ${result.updated.length}`);
    for (const item of result.updated) {
      lines.push(`  ~ ${item}`);
    }
  }

  if (result.failures.length > 0) {
    lines.push(`Failures: ${result.failures.length}`);
    for (const failure of result.failures) {
      lines.push(`  ! ${failure.item}: ${failure.message}`);
    }
  }

  return lines.join("\n");
}

export function solutionScaffoldConfig(solution: string, prefix: string): SolutionConfig {
  return {
    solution,
    folder: "dataverse",
    languageCode: 1033,
    version: "1.0.0.0",
    bumpVersion: "none",
    publisher: {
      uniqueName: solution,
      displayName: solution,
      prefix,
      optionValuePrefix: 10000,
    },
    defaults: {
      activateFlows: false,
      roleSyncMode: "replace",
      tableSync: "additive",
    },
    variables: {},
  };
}

export function tablePlanSummary(plan: TablePlan): string {
  return `${plan.tablesToCreate.length} table(s), ${plan.columnsToCreate.length} column(s), ${plan.lookupsToCreate.length} lookup(s), ${plan.updates.length} update(s)`;
}

export { prettyJson };
