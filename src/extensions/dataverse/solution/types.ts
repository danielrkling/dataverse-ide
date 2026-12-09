import type { DataverseSyncMode } from "../schema.js";

/*
 * Shared types for the per-component solution provisioning workflow.
 *
 * The files under `dataverse/` are intentionally small and AI-friendly:
 *   - one file per table, role and cloud flow
 *   - one file for environment variables
 *   - one file for connection references
 */

export type DataverseSolutionInfo = {
  solutionid: string;
  uniquename: string;
  friendlyname?: string;
  version?: string;
  ismanaged?: boolean;
  isvisible?: boolean;
  publisherId?: string;
  publisherUniqueName?: string;
  publisherPrefix?: string;
};

export type DataverseSolutionComponent = {
  componenttype: number;
  objectid: string;
  rootsolutioncomponentid?: string;
};

export type PrivilegeDepth = "Basic" | "Local" | "Deep" | "Global";

export type TablePrivilegeSpec = {
  create?: PrivilegeDepth;
  read?: PrivilegeDepth;
  write?: PrivilegeDepth;
  delete?: PrivilegeDepth;
  append?: PrivilegeDepth;
  appendTo?: PrivilegeDepth;
  assign?: PrivilegeDepth;
  share?: PrivilegeDepth;
};

export type RoleSpec = {
  name: string;
  businessUnit?: string;
  syncMode?: "add" | "replace";
  tables?: Record<string, TablePrivilegeSpec>;
  extraPrivileges?: Record<string, PrivilegeDepth>;
};

export type ConnectionReferenceSpec = {
  logicalName: string;
  displayName?: string;
  apiName?: string;
  connectorId?: string;
  runtimeSource?: string;
  connectionId?: string;
};

export type FlowSpec = {
  name: string;
  description?: string;
  activate?: boolean;
  deactivate?: boolean;
  adopt?: boolean;
  connectionReferences?: Record<string, ConnectionReferenceSpec>;
  parameters?: Record<string, unknown>;
  definition: Record<string, unknown>;
};

export type EnvironmentVariableSpec = {
  schemaName: string;
  displayName?: string;
  description?: string;
  type?: "String" | "Number" | "Boolean" | "JSON" | "DataSource" | "Secret";
  defaultValue?: string;
  isRequired?: boolean;
  /** Current value. Usually supplied by solution.local.json, not the committed file. */
  currentValue?: string;
};

export type SolutionLocalConfig = {
  variables: Record<string, string>;
  connections: Record<string, string>;
  environmentVariables: Record<string, string>;
};

export type SolutionDefaults = {
  activateFlows: boolean;
  roleSyncMode: "add" | "replace";
  tableSync: DataverseSyncMode;
};

export type SolutionConfig = {
  solution: string;
  folder: string;
  apiBaseUrl?: string;
  languageCode: number;
  version: string;
  bumpVersion: "none" | "revision" | "build";
  publisher: {
    uniqueName?: string;
    displayName?: string;
    prefix?: string;
    optionValuePrefix: number;
  };
  defaults: SolutionDefaults;
  variables: Record<string, string>;
};

export type SolutionManifestFile = {
  path: string;
  hash: string;
};

export type SolutionManifest = {
  pulledAt: string;
  solution: {
    uniqueName: string;
    version?: string;
    managed?: boolean;
  };
  rootBusinessUnitId?: string;
  files: Record<string, { hash: string; component?: string }>;
  inventory: {
    tables: {
      logicalName: string;
      displayName?: string;
      columns: { logicalName: string; type: string; displayName?: string }[];
    }[];
    unsupported: Record<string, number>;
  };
};

export type SolutionPlanKind =
  | "solution"
  | "table"
  | "column"
  | "lookup"
  | "option"
  | "role"
  | "flow"
  | "connectionReference"
  | "environmentVariable";

export type SolutionPlanAction = "create" | "update" | "skip" | "conflict" | "blocked";

export type SolutionPlanItem = {
  kind: SolutionPlanKind;
  action: SolutionPlanAction;
  name: string;
  label?: string;
  reason?: string;
  changes?: string[];
  sourceFile?: string;
};

export type SolutionPlan = {
  items: SolutionPlanItem[];
  blockers: SolutionPlanItem[];
};

export type SolutionApplyResult = {
  created: string[];
  updated: string[];
  skipped: string[];
  failures: { item: string; message: string }[];
};

export type PullResult = {
  written: string[];
  unchanged: string[];
  conflicts: string[];
  skipped: string[];
  unsupported: Record<string, number>;
};

export const COMPONENT_TYPE_NAMES: Record<number, string> = {
  1: "Table",
  2: "Column",
  10: "Relationship",
  20: "Security Role",
  26: "View",
  29: "Workflow / Cloud Flow",
  59: "Chart",
  60: "Form",
  61: "Web Resource",
  62: "Site Map",
  80: "Model-driven App",
  90: "Plugin Type",
  91: "Plugin Assembly",
  92: "Plugin Step",
  101: "Environment Variable Definition",
  103: "Environment Variable Value",
  300: "Canvas App",
};
