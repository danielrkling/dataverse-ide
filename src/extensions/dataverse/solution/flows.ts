import * as v from "valibot";

import { FLOW_SPEC_SCHEMA, formatIssues } from "./specs.js";
import {
  collectConnectionAliases,
  isRecord,
  normalizeDefinition,
  stableStringify,
  stripAuthScaffolding,
} from "./pure.js";

import type { DataverseSolutionClient, WorkflowInfo } from "./client.js";
import type {
  ConnectionReferenceSpec,
  FlowSpec,
  SolutionApplyResult,
  SolutionPlanItem,
} from "./types.js";

type ClientData = {
  properties?: {
    definition?: Record<string, unknown>;
    connectionReferences?: Record<string, unknown>;
    parameters?: Record<string, unknown>;
  };
  schemaVersion?: string;
};

export type FlowPlan = {
  spec: FlowSpec;
  sourceFile?: string;
  action: "create" | "update" | "skip" | "conflict";
  item: SolutionPlanItem;
  existing?: WorkflowInfo;
  references: Record<string, ConnectionReferenceSpec>;
  activate: boolean;
  deactivate: boolean;
};

export function parseFlowSpec(text: string, sourceFile?: string): FlowSpec {
  let json: unknown;

  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `${sourceFile ?? "flow file"} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const result = v.safeParse(FLOW_SPEC_SCHEMA, json);

  if (!result.success) {
    throw new Error(`${sourceFile ?? "flow file"} is invalid: ${formatIssues(result)}`);
  }

  return result.output as FlowSpec;
}

export function flowSpecToClientData(
  spec: FlowSpec,
  references: Record<string, ConnectionReferenceSpec>,
): string {
  const connectionReferences: Record<string, unknown> = {};
  const aliases = collectConnectionAliases(spec.definition);

  for (const alias of aliases.length > 0 ? aliases : Object.keys(references)) {
    const reference = references[alias];

    if (reference == null) {
      throw new Error(`Connection alias "${alias}" is not defined in connection-references.json.`);
    }

    connectionReferences[alias] = {
      runtimeSource: reference.runtimeSource ?? "embedded",
      connection: {
        connectionReferenceLogicalName: reference.logicalName,
      },
      api: {
        name: reference.apiName ?? alias,
      },
    };
  }

  return JSON.stringify({
    properties: {
      connectionReferences,
      definition: normalizeDefinition(spec.definition),
      ...(spec.parameters == null ? {} : { parameters: spec.parameters }),
    },
    schemaVersion: "1.0.0.0",
  });
}

export function clientDataToFlowSpec(
  workflow: WorkflowInfo,
  sourceFile?: string,
): { spec: FlowSpec; references: Record<string, ConnectionReferenceSpec> } | undefined {
  if (workflow.clientdata == null || workflow.clientdataiscompressed === true) {
    return undefined;
  }

  let clientData: ClientData;

  try {
    clientData = JSON.parse(workflow.clientdata) as ClientData;
  } catch {
    return undefined;
  }

  const definition = clientData.properties?.definition;

  if (!isRecord(definition)) {
    return undefined;
  }

  const references: Record<string, ConnectionReferenceSpec> = {};
  const rawReferences = clientData.properties?.connectionReferences;

  if (isRecord(rawReferences)) {
    for (const [alias, raw] of Object.entries(rawReferences)) {
      if (!isRecord(raw)) {
        continue;
      }

      const connection = isRecord(raw.connection) ? raw.connection : undefined;
      const api = isRecord(raw.api) ? raw.api : undefined;
      const logicalName = connection?.connectionReferenceLogicalName;
      const apiName = api?.name;

      if (typeof logicalName === "string") {
        references[alias] = {
          logicalName,
          apiName: typeof apiName === "string" ? apiName : alias,
          runtimeSource: typeof raw.runtimeSource === "string" ? raw.runtimeSource : "embedded",
        };
      }
    }
  }

  return {
    spec: {
      name: workflow.name,
      description: workflow.description,
      activate: workflow.statecode === 1,
      definition: stripAuthScaffolding(definition),
      ...(isRecord(clientData.properties?.parameters)
        ? { parameters: clientData.properties?.parameters as Record<string, unknown> }
        : {}),
    },
    references,
  };
}

function existingDefinition(workflow: WorkflowInfo): Record<string, unknown> | undefined {
  if (workflow.clientdata == null || workflow.clientdataiscompressed === true) {
    return undefined;
  }

  try {
    const parsed = JSON.parse(workflow.clientdata) as ClientData;

    return isRecord(parsed.properties?.definition)
      ? stripAuthScaffolding(parsed.properties?.definition as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export async function planFlow(
  client: DataverseSolutionClient,
  spec: FlowSpec,
  options: {
    references: Record<string, ConnectionReferenceSpec>;
    solutionWorkflowIds: Set<string>;
    activateDefault?: boolean;
    sourceFile?: string;
    /** References that will receive a local binding as part of this push. */
    boundReferenceLogicalNames?: Set<string>;
  },
): Promise<FlowPlan> {
  const shouldActivate = spec.activate ?? options.activateDefault ?? false;
  const shouldDeactivate = spec.deactivate === true;
  const matches = await client.findWorkflowsByName(spec.name);

  if (matches.length > 1) {
    return {
      spec,
      sourceFile: options.sourceFile,
      action: "conflict",
      references: options.references,
      activate: shouldActivate,
      deactivate: shouldDeactivate,
      item: {
        kind: "flow",
        action: "conflict",
        name: spec.name,
        reason: `${matches.length} cloud flows share this name; rename the flow or remove the duplicate.`,
        sourceFile: options.sourceFile,
      },
    };
  }

  const existing = matches[0];

  if (shouldActivate) {
    for (const [alias, reference] of Object.entries(options.references)) {
      const found = await client.getConnectionReference(reference.logicalName);
      const willBind = options.boundReferenceLogicalNames?.has(reference.logicalName) === true;

      if (!willBind && (found?.connectionid == null || found.connectionid.length === 0)) {
        return {
          spec,
          sourceFile: options.sourceFile,
          action: "conflict",
          existing,
          references: options.references,
          activate: shouldActivate,
          deactivate: shouldDeactivate,
          item: {
            kind: "flow",
            action: "conflict",
            name: spec.name,
            reason: `Cannot activate: connection alias "${alias}" is not bound.`,
            sourceFile: options.sourceFile,
          },
        };
      }
    }
  }

  if (existing == null) {
    return {
      spec,
      sourceFile: options.sourceFile,
      action: "create",
      references: options.references,
      activate: shouldActivate,
      deactivate: shouldDeactivate,
      item: {
        kind: "flow",
        action: "create",
        name: spec.name,
        reason: shouldActivate ? "create and activate" : "create as draft",
        sourceFile: options.sourceFile,
      },
    };
  }

  if (existing.ismanaged === true) {
    return {
      spec,
      sourceFile: options.sourceFile,
      action: "conflict",
      existing,
      references: options.references,
      activate: shouldActivate,
      deactivate: shouldDeactivate,
      item: {
        kind: "flow",
        action: "conflict",
        name: spec.name,
        reason: "Flow is managed by another solution.",
        sourceFile: options.sourceFile,
      },
    };
  }

  const inSolution = options.solutionWorkflowIds.has(existing.workflowid);

  if (!inSolution && spec.adopt !== true) {
    return {
      spec,
      sourceFile: options.sourceFile,
      action: "conflict",
      existing,
      references: options.references,
      activate: shouldActivate,
      deactivate: shouldDeactivate,
      item: {
        kind: "flow",
        action: "conflict",
        name: spec.name,
        reason:
          'A cloud flow with this name exists outside the target solution. Set "adopt": true to take it over.',
        sourceFile: options.sourceFile,
      },
    };
  }

  const currentDefinition = existingDefinition(existing);

  if (
    currentDefinition != null &&
    stableStringify(currentDefinition) === stableStringify(stripAuthScaffolding(spec.definition))
  ) {
    return {
      spec,
      sourceFile: options.sourceFile,
      action: "skip",
      existing,
      references: options.references,
      activate: shouldActivate,
      deactivate: shouldDeactivate,
      item: {
        kind: "flow",
        action: "skip",
        name: spec.name,
        reason: "Definition already matches.",
        sourceFile: options.sourceFile,
      },
    };
  }

  return {
    spec,
    sourceFile: options.sourceFile,
    action: "update",
    existing,
    references: options.references,
    activate: shouldActivate,
    deactivate: shouldDeactivate,
    item: {
      kind: "flow",
      action: "update",
      name: spec.name,
      reason: shouldActivate ? "update and activate" : "update",
      sourceFile: options.sourceFile,
    },
  };
}

export async function applyFlowPlan(
  client: DataverseSolutionClient,
  plan: FlowPlan,
): Promise<SolutionApplyResult> {
  const result: SolutionApplyResult = { created: [], updated: [], skipped: [], failures: [] };

  if (plan.action === "conflict") {
    result.failures.push({
      item: `flow ${plan.spec.name}`,
      message: plan.item.reason ?? "Conflict.",
    });

    return result;
  }

  if (plan.action === "skip") {
    result.skipped.push(`flow ${plan.spec.name}`);

    return result;
  }

  try {
    const clientdata = flowSpecToClientData(plan.spec, plan.references);
    let workflowId = plan.existing?.workflowid;

    if (plan.action === "create") {
      const created = await client.createWorkflow({
        name: plan.spec.name,
        description: plan.spec.description,
        category: 5,
        type: 1,
        primaryentity: "none",
        statecode: 0,
        statuscode: 1,
        clientdata,
      });

      workflowId = created.workflowid;
      result.created.push(`flow ${plan.spec.name}`);
    } else if (workflowId != null) {
      await client.updateWorkflow(workflowId, {
        clientdata,
        ...(plan.spec.description == null ? {} : { description: plan.spec.description }),
      });
      result.updated.push(`flow ${plan.spec.name}`);
    }

    if (workflowId != null) {
      await client.addSolutionComponent(workflowId, 29);

      if (plan.deactivate) {
        await client.updateWorkflow(workflowId, { statecode: 0, statuscode: 1 });
      } else if (plan.activate) {
        await client.updateWorkflow(workflowId, { statecode: 1, statuscode: 2 });
      }
    }
  } catch (error) {
    result.failures.push({
      item: `flow ${plan.spec.name}`,
      message: error instanceof Error ? error.message : String(error),
    });
  }

  return result;
}
