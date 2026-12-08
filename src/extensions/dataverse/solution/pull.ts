import type * as vscodeType from "vscode";

import {
  LEGACY_SOLUTION_CONFIG_FILE_NAME,
  readSolutionLocalConfig,
  solutionFolderUri,
  updateSolutionConfig,
  writeSolutionLocalConfig,
} from "./config.js";
import { DataverseSolutionClient } from "./client.js";
import { normalizePrefix } from "../schema.js";
import { pullEnvironmentVariable } from "./envVars.js";
import { scaffoldSolution } from "./scaffold.js";
import { clientDataToFlowSpec } from "./flows.js";
import { readManifest, writeManagedFile, writeManifest } from "./manifest.js";
import { prettyJson, sha256Hex, slugify } from "./pure.js";
import { pullRoleSpec } from "./roles.js";
import { pullTableSpec, tableFileContent } from "./tables.js";

import type {
  ConnectionReferenceSpec,
  EnvironmentVariableSpec,
  PullResult,
  SolutionConfig,
  SolutionManifest,
} from "./types.js";
import { COMPONENT_TYPE_NAMES } from "./types.js";

export type PullOptions = {
  force?: boolean;
  onProgress?: (message: string) => void;
};

export async function pullSolution(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
  config: SolutionConfig,
  options: PullOptions = {},
): Promise<PullResult> {
  if (config.solution.length === 0) {
    throw new Error('Set "solution" in dataverse/solution.json before pulling.');
  }

  const folderUri = solutionFolderUri(vscode, rootUri, config);
  await vscode.workspace.fs.createDirectory(folderUri);

  const local = await readSolutionLocalConfig(vscode, rootUri);
  const client = new DataverseSolutionClient({
    apiBaseUrl: config.apiBaseUrl,
    solutionUniqueName: config.solution,
  });
  const solution = await client.getSolution(config.solution);

  if (solution == null) {
    throw new Error(`Solution "${config.solution}" was not found in this organisation.`);
  }

  const rawPrefix = solution.publisherPrefix ?? config.publisher.prefix;

  if (rawPrefix == null || rawPrefix.length === 0) {
    throw new Error(
      'The solution publisher prefix is unknown. Set "publisher.prefix" in dataverse/solution.json.',
    );
  }

  let prefix: string;

  try {
    prefix = normalizePrefix(rawPrefix);
  } catch (error) {
    throw new Error(
      `Invalid publisher prefix "${rawPrefix}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let legacyConfigExists = true;

  try {
    await vscode.workspace.fs.stat(vscode.Uri.joinPath(rootUri, LEGACY_SOLUTION_CONFIG_FILE_NAME));
  } catch {
    legacyConfigExists = false;
  }

  if (
    !legacyConfigExists &&
    (config.publisher.prefix !== rawPrefix || config.publisher.uniqueName == null)
  ) {
    await updateSolutionConfig(vscode, rootUri, {
      publisher: {
        ...config.publisher,
        prefix: rawPrefix,
        uniqueName: config.publisher.uniqueName ?? solution.publisherUniqueName,
      },
    });
  }

  await scaffoldSolution(vscode, rootUri, config);

  const manifest = await readManifest(vscode, folderUri);
  const nextManifest: SolutionManifest = {
    pulledAt: new Date().toISOString(),
    solution: {
      uniqueName: solution.uniquename,
      version: solution.version,
      managed: solution.ismanaged,
    },
    files: {},
    inventory: { tables: [], unsupported: {} },
  };
  const result: PullResult = {
    written: [],
    unchanged: [],
    conflicts: [],
    skipped: [],
    unsupported: {},
  };

  const mark = async (relativePath: string, content: string, component?: string): Promise<void> => {
    const status = await writeManagedFile(
      vscode,
      folderUri,
      relativePath,
      content,
      manifest,
      options.force === true,
    );

    if (status === "written") {
      result.written.push(relativePath);
    } else if (status === "unchanged") {
      result.unchanged.push(relativePath);
    } else {
      result.conflicts.push(relativePath);
      return;
    }

    nextManifest.files[relativePath] = {
      hash: await sha256Hex(content),
      component,
    };
  };

  const components = await client.getSolutionComponents(solution.solutionid);
  const byType = new Map<number, string[]>();

  for (const component of components) {
    const list = byType.get(component.componenttype) ?? [];
    list.push(component.objectid);
    byType.set(component.componenttype, list);
  }

  const supportedTypes = new Set([1, 2, 20, 29, 101, 103]);
  const unsupported: Record<string, number> = {};

  for (const [type, ids] of byType) {
    if (supportedTypes.has(type)) {
      continue;
    }

    const name = COMPONENT_TYPE_NAMES[type] ?? `Component type ${type}`;
    unsupported[name] = (unsupported[name] ?? 0) + ids.length;
  }

  nextManifest.inventory.unsupported = unsupported;
  result.unsupported = unsupported;

  const rootBusinessUnit = await client.getRootBusinessUnit();
  nextManifest.rootBusinessUnitId = rootBusinessUnit.businessunitid;

  /* Tables first: roles need the table logical-name set for compact privileges. */
  const tableLogicalNames = new Set<string>();
  options.onProgress?.("Reading tables…");

  for (const metadataId of byType.get(1) ?? []) {
    const pulled = await pullTableSpec(client, metadataId, prefix);

    if (pulled == null) {
      result.skipped.push(`table ${metadataId}`);
      continue;
    }

    tableLogicalNames.add(`${prefix}${pulled.spec.name}`.toLowerCase());
    nextManifest.inventory.tables.push({
      logicalName: `${prefix}${pulled.spec.name}`,
      displayName: pulled.spec.displayName,
      columns: pulled.spec.columns.map((column) => ({
        logicalName: `${prefix}${column.name}`,
        type: column.type,
        displayName: column.displayName,
      })),
    });
    await mark(pulled.sourceFile, tableFileContent(pulled.spec), pulled.spec.name);
  }

  const roleSlugs = new Set<string>();
  options.onProgress?.("Reading security roles…");

  for (const roleId of byType.get(20) ?? []) {
    const pulled = await pullRoleSpec(client, roleId, {
      rootBusinessUnitId: rootBusinessUnit.businessunitid,
      tableLogicalNames,
    });

    if (pulled == null) {
      result.skipped.push(`role ${roleId}`);
      continue;
    }

    const base = slugify(pulled.roleName);
    let slug = base;
    let suffix = 2;

    while (roleSlugs.has(slug)) {
      slug = `${base}-${suffix++}`;
    }

    roleSlugs.add(slug);
    await mark(`roles/${slug}.json`, prettyJson(pulled.spec), `role ${pulled.roleName}`);
  }

  const flowSlugs = new Set<string>();
  const pulledReferences: Record<string, ConnectionReferenceSpec> = {};
  options.onProgress?.("Reading cloud flows…");

  for (const workflowId of byType.get(29) ?? []) {
    const workflow = await client.getWorkflow(workflowId);

    if (workflow == null || workflow.category !== 5) {
      result.skipped.push(`workflow ${workflowId}`);
      continue;
    }

    const pulled = clientDataToFlowSpec(workflow);

    if (pulled == null) {
      result.skipped.push(`flow ${workflow.name}`);
      continue;
    }

    const base = slugify(workflow.name);
    let slug = base;
    let suffix = 2;

    while (flowSlugs.has(slug)) {
      slug = `${base}-${suffix++}`;
    }

    flowSlugs.add(slug);

    for (const [alias, reference] of Object.entries(pulled.references)) {
      const existing = await client.getConnectionReference(reference.logicalName);

      pulledReferences[alias] = {
        ...reference,
        ...(existing?.connectionreferencedisplayname == null
          ? {}
          : { displayName: existing.connectionreferencedisplayname }),
        ...(existing?.connectorid == null ? {} : { connectorId: existing.connectorid }),
      };
    }

    await mark(`flows/${slug}.json`, prettyJson(pulled.spec), `flow ${workflow.name}`);
  }

  const referencesFile = vscode.Uri.joinPath(folderUri, "connection-references.json");
  let existingReferences: Record<string, ConnectionReferenceSpec> = {};

  try {
    existingReferences = JSON.parse(
      new TextDecoder().decode(await vscode.workspace.fs.readFile(referencesFile)),
    ) as Record<string, ConnectionReferenceSpec>;
  } catch {
    existingReferences = {};
  }

  await mark(
    "connection-references.json",
    prettyJson({ ...existingReferences, ...pulledReferences }),
    "connection references",
  );

  const environmentVariables: EnvironmentVariableSpec[] = [];
  const localEnvironmentValues = { ...local.environmentVariables };
  options.onProgress?.("Reading environment variables…");

  for (const definitionId of byType.get(101) ?? []) {
    const pulled = await pullEnvironmentVariable(client, definitionId);

    if (pulled == null) {
      result.skipped.push(`environment variable ${definitionId}`);
      continue;
    }

    environmentVariables.push(pulled.spec);

    if (pulled.currentValue != null) {
      localEnvironmentValues[pulled.spec.schemaName] = pulled.currentValue;
    }
  }

  await mark(
    "environment-variables.json",
    prettyJson(environmentVariables),
    "environment variables",
  );

  if (Object.keys(localEnvironmentValues).length > 0) {
    await writeSolutionLocalConfig(vscode, rootUri, {
      ...local,
      environmentVariables: localEnvironmentValues,
    });
  }

  await writeManifest(vscode, folderUri, nextManifest);

  return result;
}
