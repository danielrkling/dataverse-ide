import * as v from "valibot";

import { ENVIRONMENT_VARIABLES_SCHEMA, formatIssues } from "./specs.js";

import type { DataverseSolutionClient, EnvironmentVariableDefinitionInfo } from "./client.js";
import type { EnvironmentVariableSpec, SolutionApplyResult, SolutionPlanItem } from "./types.js";

export const ENVIRONMENT_VARIABLE_TYPES: Record<string, number> = {
  String: 100000000,
  Number: 100000001,
  Boolean: 100000002,
  JSON: 100000003,
  DataSource: 100000004,
  Secret: 100000005,
};

const TYPE_NAMES = Object.fromEntries(
  Object.entries(ENVIRONMENT_VARIABLE_TYPES).map(([name, code]) => [code, name]),
) as Record<number, string>;

export type EnvironmentVariablePlan = {
  spec: EnvironmentVariableSpec;
  sourceFile?: string;
  existing?: EnvironmentVariableDefinitionInfo;
  existingValueId?: string;
  desiredCurrentValue?: string;
  action: "create" | "update" | "skip" | "conflict";
  item: SolutionPlanItem;
};

export function parseEnvironmentVariables(
  text: string,
  sourceFile?: string,
): EnvironmentVariableSpec[] {
  let json: unknown;

  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `${sourceFile ?? "environment-variables.json"} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const result = v.safeParse(ENVIRONMENT_VARIABLES_SCHEMA, json);

  if (!result.success) {
    throw new Error(
      `${sourceFile ?? "environment-variables.json"} is invalid: ${formatIssues(result)}`,
    );
  }

  return result.output as EnvironmentVariableSpec[];
}

export async function planEnvironmentVariable(
  client: DataverseSolutionClient,
  spec: EnvironmentVariableSpec,
  localValue?: string,
  sourceFile?: string,
): Promise<EnvironmentVariablePlan> {
  const [existing] = await client.getEnvironmentVariableDefinitionsByNames([spec.schemaName]);
  const desiredCurrentValue = localValue ?? spec.currentValue;

  if (existing == null) {
    return {
      spec,
      sourceFile,
      action: "create",
      desiredCurrentValue,
      item: {
        kind: "environmentVariable",
        action: "create",
        name: spec.schemaName,
        reason: `${spec.type ?? "String"}${desiredCurrentValue == null ? "" : " with current value"}`,
        sourceFile,
      },
    };
  }

  if (existing.ismanaged === true) {
    return {
      spec,
      sourceFile,
      existing,
      action: "conflict",
      desiredCurrentValue,
      item: {
        kind: "environmentVariable",
        action: "conflict",
        name: spec.schemaName,
        reason: "Environment variable is managed.",
        sourceFile,
      },
    };
  }

  const values = await client.getEnvironmentVariableValues([
    existing.environmentvariabledefinitionid,
  ]);
  const current = values[0];
  const changes: string[] = [];

  if (spec.displayName != null && spec.displayName !== existing.displayname) {
    changes.push("~ display name");
  }

  if (spec.description != null && spec.description !== existing.description) {
    changes.push("~ description");
  }

  if ((spec.type ?? "String") !== (TYPE_NAMES[existing.type ?? -1] ?? "String")) {
    changes.push("~ type");
  }

  if (spec.defaultValue != null && spec.defaultValue !== existing.defaultvalue) {
    changes.push("~ default value");
  }

  if ((spec.isRequired ?? false) !== (existing.isrequired ?? false)) {
    changes.push("~ required");
  }

  if (desiredCurrentValue != null && desiredCurrentValue !== current?.value) {
    changes.push("~ current value");
  }

  const action = changes.length > 0 ? "update" : "skip";

  return {
    spec,
    sourceFile,
    existing,
    existingValueId: current?.environmentvariablevalueid,
    desiredCurrentValue,
    action,
    item: {
      kind: "environmentVariable",
      action,
      name: spec.schemaName,
      reason: changes.length > 0 ? changes.join(", ") : "Already up to date.",
      changes,
      sourceFile,
    },
  };
}

export async function applyEnvironmentVariablePlan(
  client: DataverseSolutionClient,
  plan: EnvironmentVariablePlan,
): Promise<SolutionApplyResult> {
  const result: SolutionApplyResult = { created: [], updated: [], skipped: [], failures: [] };

  if (plan.action === "conflict") {
    result.failures.push({
      item: `environment variable ${plan.spec.schemaName}`,
      message: plan.item.reason ?? "Conflict.",
    });

    return result;
  }

  if (plan.action === "skip") {
    result.skipped.push(`environment variable ${plan.spec.schemaName}`);

    return result;
  }

  try {
    let definitionId = plan.existing?.environmentvariabledefinitionid;

    const definitionPayload: Record<string, unknown> = {
      displayname: plan.spec.displayName ?? plan.spec.schemaName,
      description: plan.spec.description,
      type: ENVIRONMENT_VARIABLE_TYPES[plan.spec.type ?? "String"],
      defaultvalue: plan.spec.defaultValue,
      isrequired: plan.spec.isRequired ?? false,
    };

    if (plan.action === "create") {
      await client.createEnvironmentVariableDefinition({
        schemaname: plan.spec.schemaName,
        ...definitionPayload,
      });
      await new Promise((resolve) => setTimeout(resolve, 500));
      const [created] = await client.getEnvironmentVariableDefinitionsByNames([
        plan.spec.schemaName,
      ]);
      definitionId = created?.environmentvariabledefinitionid;

      if (definitionId == null) {
        throw new Error("The definition was created but could not be read back.");
      }

      await client.addSolutionComponent(definitionId, 101);
      result.created.push(`environment variable ${plan.spec.schemaName}`);
    } else if (definitionId != null) {
      await client.updateEnvironmentVariableDefinition(definitionId, definitionPayload);
      result.updated.push(`environment variable ${plan.spec.schemaName}`);
    }

    if (plan.desiredCurrentValue != null && definitionId != null) {
      const payload = {
        value: plan.desiredCurrentValue,
        "environmentvariabledefinitionid@odata.bind": `/environmentvariabledefinitions(${definitionId})`,
      };

      if (plan.existingValueId != null) {
        await client.updateEnvironmentVariableValue(plan.existingValueId, {
          value: plan.desiredCurrentValue,
        });
        await client.addSolutionComponent(plan.existingValueId, 103);
      } else {
        await client.createEnvironmentVariableValue(payload);
        await new Promise((resolve) => setTimeout(resolve, 300));
        const values = await client.getEnvironmentVariableValues([definitionId]);

        if (values[0] != null) {
          await client.addSolutionComponent(values[0].environmentvariablevalueid, 103);
        }
      }
    }
  } catch (error) {
    result.failures.push({
      item: `environment variable ${plan.spec.schemaName}`,
      message: error instanceof Error ? error.message : String(error),
    });
  }

  return result;
}

export async function pullEnvironmentVariable(
  client: DataverseSolutionClient,
  definitionId: string,
): Promise<
  | {
      spec: EnvironmentVariableSpec;
      currentValue?: string;
    }
  | undefined
> {
  const body = await client.request(
    `/environmentvariabledefinitions(${definitionId})?$select=environmentvariabledefinitionid,schemaname,displayname,description,type,defaultvalue,isrequired,ismanaged`,
  );

  if (!body.ok) {
    return undefined;
  }

  const record = (await body.json()) as Record<string, unknown>;

  if (typeof record.schemaname !== "string" || record.ismanaged === true) {
    return undefined;
  }

  const definitionIdValue = record.environmentvariabledefinitionid as string;
  const values = await client.getEnvironmentVariableValues([definitionIdValue]);
  const currentValue = values[0]?.value;
  const typeCode = typeof record.type === "number" ? record.type : undefined;

  return {
    spec: {
      schemaName: record.schemaname,
      displayName: typeof record.displayname === "string" ? record.displayname : undefined,
      description: typeof record.description === "string" ? record.description : undefined,
      type: (typeCode == null
        ? "String"
        : (TYPE_NAMES[typeCode] ?? "String")) as EnvironmentVariableSpec["type"],
      defaultValue: typeof record.defaultvalue === "string" ? record.defaultvalue : undefined,
      isRequired: record.isrequired === true,
    },
    currentValue,
  };
}
