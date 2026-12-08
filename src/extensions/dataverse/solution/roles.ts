import * as v from "valibot";

import { ROLE_SPEC_SCHEMA, formatIssues } from "./specs.js";
import { ACTION_PREFIX, depthToEnum, normalizeDepth, parseTablePrivilege } from "./pure.js";

import type { DataverseSolutionClient } from "./client.js";
import type { PrivilegeDepth, RoleSpec, SolutionApplyResult, SolutionPlanItem } from "./types.js";

export type RolePlan = {
  spec: RoleSpec;
  sourceFile?: string;
  businessUnitId: string;
  existingRoleId?: string;
  action: "create" | "update" | "skip" | "conflict";
  item: SolutionPlanItem;
  desired: { name: string; depth: PrivilegeDepth; privilegeId: string }[];
  syncMode: "add" | "replace";
};

export function parseRoleSpec(text: string, sourceFile?: string): RoleSpec {
  let json: unknown;

  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `${sourceFile ?? "role file"} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const result = v.safeParse(ROLE_SPEC_SCHEMA, json);

  if (!result.success) {
    throw new Error(`${sourceFile ?? "role file"} is invalid: ${formatIssues(result)}`);
  }

  return result.output as RoleSpec;
}

export function desiredPrivilegeNames(spec: RoleSpec): string[] {
  const names = new Set<string>();

  for (const [table, actions] of Object.entries(spec.tables ?? {})) {
    for (const [action, depth] of Object.entries(actions ?? {})) {
      if (depth == null) {
        continue;
      }

      const prefix = ACTION_PREFIX[action as keyof typeof ACTION_PREFIX];

      if (prefix == null) {
        throw new Error(
          `Unknown table privilege action "${action}" on "${table}". Valid actions: ${Object.keys(ACTION_PREFIX).join(", ")}.`,
        );
      }

      normalizeDepth(depth);
      names.add(`${prefix}${table.toLowerCase()}`);
    }
  }

  for (const [name, depth] of Object.entries(spec.extraPrivileges ?? {})) {
    normalizeDepth(depth);
    names.add(name);
  }

  return [...names];
}

export async function planRole(
  client: DataverseSolutionClient,
  spec: RoleSpec,
  options: { defaultSyncMode?: "add" | "replace"; sourceFile?: string } = {},
): Promise<RolePlan> {
  const businessUnit = await client.resolveBusinessUnit(spec.businessUnit);
  const syncMode = spec.syncMode ?? options.defaultSyncMode ?? "replace";
  const desiredNames = desiredPrivilegeNames(spec);
  const privileges = await client.getPrivileges(desiredNames);
  const missing = desiredNames.filter((name) => !privileges.has(name.toLowerCase()));

  if (missing.length > 0) {
    return {
      spec,
      sourceFile: options.sourceFile,
      businessUnitId: businessUnit.businessunitid,
      syncMode,
      action: "conflict",
      item: {
        kind: "role",
        action: "conflict",
        name: spec.name,
        reason: `Privilege(s) not found: ${missing.join(", ")}`,
        sourceFile: options.sourceFile,
      },
      desired: [],
    };
  }

  const desired = desiredNames.map((name) => {
    const privilege = privileges.get(name.toLowerCase())!;
    const depth = findDesiredDepth(spec, privilege.name) ?? normalizeDepth("Global");

    return {
      name: privilege.name,
      depth,
      privilegeId: privilege.privilegeid,
    };
  });

  const existing = await client.findRole(spec.name, businessUnit.businessunitid);

  if (existing == null) {
    return {
      spec,
      sourceFile: options.sourceFile,
      businessUnitId: businessUnit.businessunitid,
      syncMode,
      action: "create",
      item: {
        kind: "role",
        action: "create",
        name: spec.name,
        reason: `${desired.length} privilege(s)`,
        sourceFile: options.sourceFile,
      },
      desired,
    };
  }

  if (existing.ismanaged === true || existing.iscustomizable === false) {
    return {
      spec,
      sourceFile: options.sourceFile,
      businessUnitId: businessUnit.businessunitid,
      syncMode,
      existingRoleId: existing.roleid,
      action: "conflict",
      item: {
        kind: "role",
        action: "conflict",
        name: spec.name,
        reason: "Role is managed or not customizable.",
        sourceFile: options.sourceFile,
      },
      desired,
    };
  }

  const current = await client.getRolePrivileges(existing.roleid);
  const currentMap = new Map(current.map((item) => [item.name.toLowerCase(), item.depth]));
  const added = desired.filter((item) => !currentMap.has(item.name.toLowerCase()));
  const removed =
    syncMode === "replace"
      ? current.filter(
          (item) =>
            !desired.some((wanted) => wanted.name.toLowerCase() === item.name.toLowerCase()),
        )
      : [];
  const changed = desired.filter((item) => {
    const depth = currentMap.get(item.name.toLowerCase());

    return depth != null && depth !== item.depth;
  });

  if (added.length === 0 && removed.length === 0 && changed.length === 0) {
    return {
      spec,
      sourceFile: options.sourceFile,
      businessUnitId: businessUnit.businessunitid,
      syncMode,
      existingRoleId: existing.roleid,
      action: "skip",
      item: {
        kind: "role",
        action: "skip",
        name: spec.name,
        reason: "Privileges already match.",
        sourceFile: options.sourceFile,
      },
      desired,
    };
  }

  return {
    spec,
    sourceFile: options.sourceFile,
    businessUnitId: businessUnit.businessunitid,
    syncMode,
    existingRoleId: existing.roleid,
    action: "update",
    item: {
      kind: "role",
      action: "update",
      name: spec.name,
      reason: `${added.length} added, ${changed.length} changed, ${removed.length} removed`,
      changes: [
        ...added.slice(0, 5).map((item) => `+ ${item.name} (${item.depth})`),
        ...changed.slice(0, 5).map((item) => `~ ${item.name} -> ${item.depth}`),
        ...removed.slice(0, 5).map((item) => `- ${item.name}`),
      ],
      sourceFile: options.sourceFile,
    },
    desired,
  };
}

function findDesiredDepth(spec: RoleSpec, privilegeName: string): PrivilegeDepth | undefined {
  const parsed = parseTablePrivilege(privilegeName);

  if (parsed != null) {
    const tableKey = Object.keys(spec.tables ?? {}).find(
      (table) => table.toLowerCase() === parsed.table,
    );
    const depth = tableKey == null ? undefined : spec.tables?.[tableKey]?.[parsed.action];

    if (depth != null) {
      return normalizeDepth(depth);
    }
  }

  const lower = privilegeName.toLowerCase();
  const match = Object.entries(spec.extraPrivileges ?? {}).find(
    ([name]) => name.toLowerCase() === lower,
  );

  return match?.[1];
}

export async function applyRolePlan(
  client: DataverseSolutionClient,
  plan: RolePlan,
): Promise<{ result: SolutionApplyResult; item: SolutionPlanItem }> {
  const result: SolutionApplyResult = {
    created: [],
    updated: [],
    skipped: [],
    failures: [],
  };

  if (plan.action === "conflict") {
    result.failures.push({
      item: `role ${plan.spec.name}`,
      message: plan.item.reason ?? "Conflict.",
    });

    return { result, item: plan.item };
  }

  if (plan.action === "skip") {
    result.skipped.push(`role ${plan.spec.name}`);

    return { result, item: plan.item };
  }

  try {
    const roleId =
      plan.existingRoleId ?? (await client.createRole(plan.spec.name, plan.businessUnitId)).roleid;
    const syncMode = plan.syncMode;
    const privileges = plan.desired.map((item) => ({
      PrivilegeId: item.privilegeId,
      Depth: depthToEnum(item.depth),
      BusinessUnitId: plan.businessUnitId,
    }));

    if (syncMode === "add") {
      await client.addRolePrivileges(roleId, privileges);
    } else {
      await client.replaceRolePrivileges(roleId, privileges);
    }

    await client.addSolutionComponent(roleId, 20);

    result[plan.action === "create" ? "created" : "updated"].push(`role ${plan.spec.name}`);
  } catch (error) {
    result.failures.push({
      item: `role ${plan.spec.name}`,
      message: error instanceof Error ? error.message : String(error),
    });
  }

  return { result, item: plan.item };
}

export async function pullRoleSpec(
  client: DataverseSolutionClient,
  roleId: string,
  options: {
    rootBusinessUnitId: string;
    tableLogicalNames: Set<string>;
  },
): Promise<{ spec: RoleSpec; roleName: string } | undefined> {
  const role = await client.getRole(roleId);

  if (role == null) {
    return undefined;
  }

  if (role.ismanaged === true) {
    return undefined;
  }

  const privileges = await client.getRolePrivileges(roleId);
  const tables: RoleSpec["tables"] = {};
  const extraPrivileges: RoleSpec["extraPrivileges"] = {};

  for (const privilege of privileges) {
    const parsed = parseTablePrivilege(privilege.name);

    if (parsed != null && options.tableLogicalNames.has(parsed.table)) {
      tables[parsed.table] ??= {};
      tables[parsed.table]![parsed.action] = privilege.depth;
    } else {
      extraPrivileges[privilege.name] = privilege.depth;
    }
  }

  const businessUnits =
    role.businessunitid != null && role.businessunitid !== options.rootBusinessUnitId
      ? await client.getBusinessUnits()
      : [];
  const businessUnit = businessUnits.find((item) => item.businessunitid === role.businessunitid);

  return {
    roleName: role.name,
    spec: {
      name: role.name,
      ...(role.businessunitid != null &&
      role.businessunitid !== options.rootBusinessUnitId &&
      businessUnit != null
        ? { businessUnit: businessUnit.name }
        : {}),
      syncMode: "replace",
      tables,
      extraPrivileges,
    },
  };
}
