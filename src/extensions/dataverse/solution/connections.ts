import * as v from "valibot";

import { CONNECTION_REFERENCES_SCHEMA, formatIssues } from "./specs.js";
import { collectConnectionAliases } from "./pure.js";

import type { DataverseSolutionClient } from "./client.js";
import type {
  ConnectionReferenceSpec,
  FlowSpec,
  SolutionApplyResult,
  SolutionPlanItem,
} from "./types.js";

export type ConnectionReferencePlan = {
  alias: string;
  spec: ConnectionReferenceSpec;
  action: "create" | "update" | "skip" | "conflict";
  item: SolutionPlanItem;
  existingId?: string;
  bindConnectionId?: string;
};

export function parseConnectionReferences(
  text: string,
  sourceFile?: string,
): Record<string, ConnectionReferenceSpec> {
  let json: unknown;

  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `${sourceFile ?? "connection-references.json"} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const result = v.safeParse(CONNECTION_REFERENCES_SCHEMA, json);

  if (!result.success) {
    throw new Error(
      `${sourceFile ?? "connection-references.json"} is invalid: ${formatIssues(result)}`,
    );
  }

  return result.output as Record<string, ConnectionReferenceSpec>;
}

export function resolveFlowReferences(
  flow: FlowSpec,
  globalReferences: Record<string, ConnectionReferenceSpec>,
): Record<string, ConnectionReferenceSpec> {
  const aliases = collectConnectionAliases(flow.definition);
  const resolved: Record<string, ConnectionReferenceSpec> = {};

  for (const alias of aliases) {
    const inline = flow.connectionReferences?.[alias];
    const global = globalReferences[alias];
    const spec = inline ?? global;

    if (spec == null) {
      throw new Error(`Connection alias "${alias}" is not defined in connection-references.json.`);
    }

    resolved[alias] = spec;
  }

  return resolved;
}

export function connectorIdFor(alias: string, spec: ConnectionReferenceSpec): string {
  return spec.connectorId ?? `/providers/Microsoft.PowerApps/apis/${spec.apiName ?? alias}`;
}

export async function planConnectionReference(
  client: DataverseSolutionClient,
  alias: string,
  spec: ConnectionReferenceSpec,
  localConnectionId?: string,
): Promise<ConnectionReferencePlan> {
  const existing = await client.getConnectionReference(spec.logicalName);
  const desiredConnectionId = localConnectionId ?? spec.connectionId;

  if (existing == null) {
    return {
      alias,
      spec,
      action: "create",
      bindConnectionId: desiredConnectionId,
      item: {
        kind: "connectionReference",
        action: "create",
        name: spec.logicalName,
        reason: `connector ${spec.apiName ?? alias}`,
      },
    };
  }

  const changes: string[] = [];

  if (
    spec.displayName != null &&
    existing.connectionreferencedisplayname != null &&
    spec.displayName !== existing.connectionreferencedisplayname
  ) {
    changes.push(`~ display name -> ${spec.displayName}`);
  }

  if (
    desiredConnectionId != null &&
    desiredConnectionId.length > 0 &&
    existing.connectionid !== desiredConnectionId
  ) {
    changes.push("~ bind connection");
  }

  return {
    alias,
    spec,
    existingId: existing.connectionreferenceid,
    bindConnectionId: desiredConnectionId,
    action: changes.length > 0 ? "update" : "skip",
    item: {
      kind: "connectionReference",
      action: changes.length > 0 ? "update" : "skip",
      name: spec.logicalName,
      reason:
        changes.length > 0
          ? changes.join(", ")
          : existing.connectionid == null
            ? "Exists; connection is not bound."
            : "Exists and is bound.",
      changes,
    },
  };
}

export async function applyConnectionReferencePlan(
  client: DataverseSolutionClient,
  plan: ConnectionReferencePlan,
): Promise<SolutionApplyResult> {
  const result: SolutionApplyResult = { created: [], updated: [], skipped: [], failures: [] };

  try {
    if (plan.action === "create") {
      await client.createConnectionReference({
        logicalName: plan.spec.logicalName,
        displayName: plan.spec.displayName,
        connectorId: connectorIdFor(plan.alias, plan.spec),
        connectionId: plan.bindConnectionId,
      });
      result.created.push(`connection reference ${plan.spec.logicalName}`);
      return result;
    }

    if (plan.action === "skip") {
      result.skipped.push(`connection reference ${plan.spec.logicalName}`);
      return result;
    }

    if (plan.action === "update" && plan.existingId != null) {
      const payload: Record<string, unknown> = {};

      if (plan.spec.displayName != null) {
        payload.connectionreferencedisplayname = plan.spec.displayName;
      }

      if (plan.bindConnectionId != null && plan.bindConnectionId.length > 0) {
        payload.connectionid = plan.bindConnectionId;
      }

      await client.updateConnectionReference(plan.existingId, payload);
      result.updated.push(`connection reference ${plan.spec.logicalName}`);
    }
  } catch (error) {
    result.failures.push({
      item: `connection reference ${plan.spec.logicalName}`,
      message: error instanceof Error ? error.message : String(error),
    });
  }

  return result;
}
