/*
 * Dataverse solution provisioning sanity harness.
 *
 * Run:
 *   node --experimental-strip-types tests/dataverseSolution.sanity.mts
 *
 * Covers the pure parts of the per-component solution workflow:
 *   - role privilege parsing/depth conversion
 *   - flow definition auth scaffolding, template interpolation and aliases
 *   - clientdata serialization/deserialization
 *   - spec validation and connection reference resolution
 */

import assert from "node:assert/strict";

import {
  ACTION_PREFIX,
  collectConnectionAliases,
  depthFromEnum,
  depthFromMask,
  depthToEnum,
  interpolate,
  normalizeDefinition,
  normalizeDepth,
  parseTablePrivilege,
  slugify,
  stableStringify,
  stripAuthScaffolding,
} from "../src/extensions/dataverse/solution/pure.ts";

import {
  applyRolePlan,
  parseRoleSpec,
  desiredPrivilegeNames,
} from "../src/extensions/dataverse/solution/roles.ts";
import type { DataverseSolutionClient } from "../src/extensions/dataverse/solution/client.ts";

import {
  clientDataToFlowSpec,
  flowSpecToClientData,
  parseFlowSpec,
} from "../src/extensions/dataverse/solution/flows.ts";

import {
  parseConnectionReferences,
  resolveFlowReferences,
} from "../src/extensions/dataverse/solution/connections.ts";

import { parseEnvironmentVariables } from "../src/extensions/dataverse/solution/envVars.ts";

import {
  parseDataverseSchema,
  resolveDataverseSchema,
} from "../src/extensions/dataverse/schema.ts";
import {
  isLookupShadowColumn,
  optionChangesForColumn,
} from "../src/extensions/dataverse/solution/tables.ts";
import {
  formatSolutionPlan,
  solutionScaffoldConfig,
} from "../src/extensions/dataverse/solution/orchestrator.ts";

assert.equal(normalizeDepth("global"), "Global");
assert.equal(normalizeDepth("org"), "Global");
assert.equal(normalizeDepth("parentchild"), "Deep");
assert.equal(normalizeDepth("bu"), "Local");
assert.throws(() => normalizeDepth("everything"), /Invalid privilege depth/);

assert.equal(depthToEnum("Basic"), 0);
assert.equal(depthToEnum("Global"), 3);
assert.equal(depthFromEnum(2), "Deep");
assert.equal(depthFromMask(4), "Deep");
assert.equal(depthFromMask(8), "Global");

assert.deepEqual(parseTablePrivilege("prvAppendTonew_project"), {
  action: "appendTo",
  table: "new_project",
});
assert.deepEqual(parseTablePrivilege("prvReadnew_project"), {
  action: "read",
  table: "new_project",
});
assert.deepEqual(parseTablePrivilege("prvReadUser"), { action: "read", table: "user" });

assert.equal(slugify("Project Manager"), "project-manager");
assert.equal(slugify("!!!"), "component");

assert.equal(stableStringify({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}');
assert.deepEqual(interpolate({ url: "{{SITE}}/x" }, { SITE: "https://example.test" }), {
  url: "https://example.test/x",
});
assert.throws(() => interpolate("{{MISSING}}", {}), /Missing template variable/);

const rawDefinition = {
  triggers: {
    manual: {
      type: "Request",
      kind: "Http",
    },
  },
  actions: {
    get: {
      type: "OpenApiConnection",
      inputs: {
        host: {
          connectionName: "shared_commondataserviceforapps",
          operationId: "GetItem",
        },
      },
    },
    scope: {
      type: "Scope",
      actions: {
        nested: {
          type: "OpenApiConnectionWebhook",
          inputs: {
            host: { connectionName: "shared_office365" },
          },
        },
      },
    },
  },
};

const normalized = normalizeDefinition(rawDefinition);
const getAction = (normalized.actions as Record<string, Record<string, unknown>>).get;
assert.equal(
  (getAction.inputs as Record<string, unknown>).authentication,
  "@parameters('$authentication')",
);
assert.equal(
  ((normalized.parameters as Record<string, unknown>).$connections as Record<string, unknown>).type,
  "Object",
);

const stripped = stripAuthScaffolding(normalized);
assert.equal(
  (stripped.actions as Record<string, Record<string, unknown>>).get.inputs &&
    Object.prototype.hasOwnProperty.call(
      (stripped.actions as Record<string, Record<string, unknown>>).get.inputs,
      "authentication",
    ),
  false,
);
assert.equal((stripped.parameters as Record<string, unknown> | undefined)?.$connections, undefined);
assert.deepEqual(stripped, rawDefinition);

assert.deepEqual(collectConnectionAliases(rawDefinition), [
  "shared_commondataserviceforapps",
  "shared_office365",
]);

const roleText = JSON.stringify({
  name: "Project Manager",
  tables: {
    new_project: { read: "Global", appendTo: "Local" },
  },
  extraPrivileges: { prvReadUser: "Global" },
});
const role = parseRoleSpec(roleText, "roles/project-manager.json");
assert.equal(role.name, "Project Manager");
assert.deepEqual(desiredPrivilegeNames(role).sort(), [
  "prvAppendTonew_project",
  "prvReadUser",
  "prvReadnew_project",
]);
assert.throws(
  () => parseRoleSpec(JSON.stringify({ name: "Bad", tables: { x: { readd: "Global" } } })),
  /invalid/,
);

const rolePrivilegePayloads: unknown[] = [];
const roleClient = {
  async createRole() {
    return { roleid: "role-1", name: role.name };
  },
  async replaceRolePrivileges(_roleId: string, privileges: unknown[]) {
    rolePrivilegePayloads.push(privileges);
  },
  async addRolePrivileges(_roleId: string, privileges: unknown[]) {
    rolePrivilegePayloads.push(privileges);
  },
  async addSolutionComponent() {},
} as unknown as DataverseSolutionClient;

const roleApplyResult = await applyRolePlan(roleClient, {
  spec: role,
  businessUnitId: "bu-1",
  action: "create",
  item: { kind: "role", action: "create", name: role.name },
  desired: [{ name: "prvReadnew_project", depth: "Global", privilegeId: "priv-1" }],
  syncMode: "replace",
});

assert.equal(roleApplyResult.result.created.length, 1);
assert.deepEqual(rolePrivilegePayloads, [
  [{ PrivilegeId: "priv-1", Depth: "Global", BusinessUnitId: "bu-1" }],
]);

const flowText = JSON.stringify({
  name: "Project approval",
  activate: false,
  connectionReferences: {
    shared_office365: {
      logicalName: "new_sharedoffice365",
      apiName: "shared_office365",
    },
  },
  definition: {
    $schema: "https://example.test/schema",
    contentVersion: "1.0.0.0",
    triggers: {},
    actions: {
      mail: {
        type: "OpenApiConnection",
        inputs: {
          host: { connectionName: "shared_office365" },
        },
      },
    },
  },
});
const flow = parseFlowSpec(flowText, "flows/project-approval.json");
assert.equal(flow.name, "Project approval");

const references = parseConnectionReferences(
  JSON.stringify({
    shared_office365: {
      logicalName: "new_sharedoffice365",
      apiName: "shared_office365",
    },
  }),
);
const resolved = resolveFlowReferences(flow, references);
assert.equal(resolved.shared_office365?.logicalName, "new_sharedoffice365");

const clientData = flowSpecToClientData(flow, resolved);
assert.match(clientData, /"connectionReferences"/);
assert.match(clientData, /"shared_office365"/);
assert.match(clientData, /"definition"/);

const roundTrip = clientDataToFlowSpec({
  workflowid: "00000000-0000-0000-0000-000000000001",
  name: "Project approval",
  statecode: 0,
  clientdata: clientData,
});
assert.equal(roundTrip?.spec.name, "Project approval");
assert.equal(roundTrip?.spec.activate, false);
assert.equal(roundTrip?.references.shared_office365?.logicalName, "new_sharedoffice365");

assert.throws(
  () => resolveFlowReferences({ ...flow, connectionReferences: {} }, {}),
  /Connection alias "shared_office365" is not defined/,
);

const envVars = parseEnvironmentVariables(
  JSON.stringify([
    {
      schemaName: "new_SharePointSiteUrl",
      type: "String",
      defaultValue: "https://example.test",
    },
  ]),
);
assert.equal(envVars[0]?.schemaName, "new_SharePointSiteUrl");
assert.equal(envVars[0]?.type, "String");

const schema = parseDataverseSchema(
  JSON.stringify({
    tables: [
      {
        name: "project",
        sync: "additive",
        columns: [
          { name: "status", type: "choice", sync: "replace", options: [{ label: "Active" }] },
        ],
      },
    ],
  }),
);
assert.equal(schema.tables[0]?.sync, "additive");
assert.equal(schema.tables[0]?.columns[0]?.sync, "replace");
assert.equal(ACTION_PREFIX.appendTo, "prvAppendTo");

const choiceSchema = resolveDataverseSchema(
  parseDataverseSchema(
    JSON.stringify({
      tables: [
        {
          name: "project",
          columns: [
            {
              name: "status",
              type: "choice",
              options: [{ label: "Active" }, { label: "Pending" }],
            },
          ],
        },
      ],
    }),
  ),
  { prefix: "new_" },
);
const choiceColumn = choiceSchema.tables[0]!.columns[0]!;
const additive = optionChangesForColumn(
  choiceColumn,
  {
    logicalName: "new_status",
    attributeTypeName: "PicklistType",
  },
  [
    { value: 100000000, label: "Active" },
    { value: 100000001, label: "Closed" },
  ],
  "additive",
);
assert.equal(additive.blockers.length, 0);
assert.deepEqual(additive.changes, [
  {
    action: "insert",
    value: 100000002,
    label: "Pending",
  },
]);
assert.equal(additive.items.filter((item) => item.action === "skip").length, 1);

const replace = optionChangesForColumn(
  choiceColumn,
  {
    logicalName: "new_status",
    attributeTypeName: "PicklistType",
  },
  [
    { value: 100000000, label: "Active" },
    { value: 100000001, label: "Closed" },
  ],
  "replace",
);
assert.equal(
  replace.changes.some((change) => change.action === "delete" && change.value === 100000001),
  true,
);

const lookupNames = new Set(["c221_user"]);
assert.equal(
  isLookupShadowColumn(
    {
      logicalName: "c221_username",
      attributeTypeName: "StringType",
      attributeOf: "c221_user",
    },
    lookupNames,
  ),
  true,
);
assert.equal(
  isLookupShadowColumn(
    { logicalName: "c221_useryominame", attributeTypeName: "StringType" },
    lookupNames,
  ),
  true,
);
assert.equal(
  isLookupShadowColumn({ logicalName: "c221_user", attributeTypeName: "LookupType" }, lookupNames),
  false,
);

const planText = formatSolutionPlan(
  {
    config: solutionScaffoldConfig("Contoso", "new"),
    plan: {
      items: [
        { kind: "solution", action: "skip", name: "Contoso" },
        { kind: "table", action: "skip", name: "new_project" },
        { kind: "role", action: "create", name: "Project Manager" },
        {
          kind: "column",
          action: "update",
          name: "new_project.new_status",
          changes: ["+ option Pending (100000002)"],
        },
      ],
      blockers: [],
    },
    solutionExists: true,
    managed: false,
  },
  { apiBaseUrl: "https://example.crm.dynamics.com" },
);
assert.doesNotMatch(planText, /\(skip/);
assert.match(planText, /\+ role Project Manager/);
assert.match(planText, /~ column new_project\.new_status/);
assert.match(planText, /2 unchanged item\(s\) hidden/);

console.log("dataverse solution sanity checks passed");
