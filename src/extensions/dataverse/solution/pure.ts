import type { PrivilegeDepth } from "./types.js";

export const ACTION_PREFIX = {
  create: "prvCreate",
  read: "prvRead",
  write: "prvWrite",
  delete: "prvDelete",
  append: "prvAppend",
  appendTo: "prvAppendTo",
  assign: "prvAssign",
  share: "prvShare",
} as const;

export type TablePrivilegeAction = keyof typeof ACTION_PREFIX;

const ACTION_ENTRIES = Object.entries(ACTION_PREFIX).sort(
  ([, left], [, right]) => right.length - left.length,
) as [TablePrivilegeAction, string][];

const DEPTH_ALIASES: Record<string, PrivilegeDepth> = {
  basic: "Basic",
  user: "Basic",
  local: "Local",
  bu: "Local",
  deep: "Deep",
  parentchild: "Deep",
  global: "Global",
  org: "Global",
};

export function normalizeDepth(value: unknown): PrivilegeDepth {
  const key = String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z]/g, "");
  const resolved = DEPTH_ALIASES[key];

  if (resolved == null) {
    throw new Error(
      `Invalid privilege depth "${String(value)}". Use Basic (User), Local (BU), Deep (ParentChild), or Global (Org).`,
    );
  }

  return resolved;
}

/** PrivilegeDepth enum used by the Web API: 0 Basic, 1 Local, 2 Deep, 3 Global. */
export function depthToEnum(depth: PrivilegeDepth): number {
  switch (depth) {
    case "Basic":
      return 0;
    case "Local":
      return 1;
    case "Deep":
      return 2;
    case "Global":
      return 3;
  }
}

export function depthFromEnum(value: number | undefined): PrivilegeDepth | undefined {
  switch (value) {
    case 0:
      return "Basic";
    case 1:
      return "Local";
    case 2:
      return "Deep";
    case 3:
      return "Global";
    default:
      return undefined;
  }
}

/** roleprivileges.privilegedepthmask is a bitmask: 1/2/4/8. */
export function depthFromMask(value: number | undefined): PrivilegeDepth | undefined {
  switch (value) {
    case 1:
      return "Basic";
    case 2:
      return "Local";
    case 4:
      return "Deep";
    case 8:
      return "Global";
    default:
      return undefined;
  }
}

export function parseTablePrivilege(
  privilegeName: string,
): { action: TablePrivilegeAction; table: string } | undefined {
  const lower = privilegeName.toLowerCase();

  for (const [action, prefix] of ACTION_ENTRIES) {
    if (lower.startsWith(prefix.toLowerCase())) {
      const table = privilegeName.slice(prefix.length);

      if (table.length > 0) {
        return { action, table: table.toLowerCase() };
      }
    }
  }

  return undefined;
}

export function slugify(value: string): string {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

  return slug.length > 0 ? slug : "component";
}

export function stableStringify(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortValue);
  }

  if (value != null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) =>
      left.localeCompare(right),
    );

    return Object.fromEntries(entries.map(([key, item]) => [key, sortValue(item)]));
  }

  return value;
}

export function interpolate(value: unknown, vars: Record<string, string>): unknown {
  if (typeof value === "string") {
    return value.replace(/\{\{(\w+)\}\}/g, (_, key: string) => {
      if (!(key in vars)) {
        throw new Error(`Missing template variable: {{${key}}}`);
      }

      return vars[key];
    });
  }

  if (Array.isArray(value)) {
    return value.map((item) => interpolate(item, vars));
  }

  if (value != null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        interpolate(item, vars),
      ]),
    );
  }

  return value;
}

const AUTH_EXPR = "@parameters('$authentication')";

/**
 * Add the boilerplate Power Automate expects on connector actions.
 * This is the inverse of stripAuthScaffolding() for the generated pieces.
 */
export function normalizeDefinition(
  rawDefinition: Record<string, unknown>,
): Record<string, unknown> {
  const definition = structuredClone(rawDefinition) as Record<string, unknown>;
  const parameters = (definition.parameters ?? {}) as Record<string, unknown>;

  definition.parameters = {
    $connections: { defaultValue: {}, type: "Object" },
    $authentication: { defaultValue: {}, type: "SecureObject" },
    ...parameters,
  };
  definition.outputs ??= {};

  const injectAuth = (node: unknown): void => {
    if (node == null || typeof node !== "object") {
      return;
    }

    const record = node as Record<string, unknown>;
    const inputs = record.inputs;
    const type = record.type;

    if (
      typeof type === "string" &&
      (type === "OpenApiConnection" ||
        type === "OpenApiConnectionWebhook" ||
        type === "ApiConnection" ||
        type === "ApiConnectionWebhook") &&
      inputs != null &&
      typeof inputs === "object" &&
      (inputs as Record<string, unknown>).authentication == null
    ) {
      (inputs as Record<string, unknown>).authentication = AUTH_EXPR;
    }

    for (const key of ["actions", "triggers"]) {
      const collection = record[key];

      if (collection != null && typeof collection === "object") {
        for (const child of Object.values(collection as Record<string, unknown>)) {
          injectAuth(child);
        }
      }
    }

    const elseBranch = record.else;

    if (elseBranch != null && typeof elseBranch === "object") {
      injectAuth(elseBranch);
    }

    const defaultBranch = record.default;

    if (defaultBranch != null && typeof defaultBranch === "object") {
      injectAuth(defaultBranch);
    }

    const cases = record.cases;

    if (cases != null && typeof cases === "object") {
      for (const branch of Object.values(cases as Record<string, unknown>)) {
        injectAuth(branch);
      }
    }
  };

  for (const key of ["triggers", "actions"]) {
    const collection = definition[key];

    if (collection != null && typeof collection === "object") {
      for (const child of Object.values(collection as Record<string, unknown>)) {
        injectAuth(child);
      }
    }
  }

  return definition;
}

/**
 * Remove the auth boilerplate that normalizeDefinition() adds so pulled files
 * match the concise authoring format. Custom parameters are preserved.
 */
export function stripAuthScaffolding(
  rawDefinition: Record<string, unknown>,
): Record<string, unknown> {
  const definition = structuredClone(rawDefinition) as Record<string, unknown>;
  const parameters = definition.parameters as Record<string, unknown> | undefined;

  if (
    definition.outputs != null &&
    typeof definition.outputs === "object" &&
    Object.keys(definition.outputs as Record<string, unknown>).length === 0
  ) {
    delete definition.outputs;
  }

  if (parameters != null) {
    const connections = parameters.$connections as Record<string, unknown> | undefined;
    const authentication = parameters.$authentication as Record<string, unknown> | undefined;

    if (
      connections != null &&
      connections.type === "Object" &&
      connections.defaultValue != null &&
      typeof connections.defaultValue === "object" &&
      Object.keys(connections.defaultValue as Record<string, unknown>).length === 0
    ) {
      delete parameters.$connections;
    }

    if (
      authentication != null &&
      authentication.type === "SecureObject" &&
      authentication.defaultValue != null &&
      typeof authentication.defaultValue === "object" &&
      Object.keys(authentication.defaultValue as Record<string, unknown>).length === 0
    ) {
      delete parameters.$authentication;
    }

    if (Object.keys(parameters).length === 0) {
      delete definition.parameters;
    }
  }

  const stripAuth = (node: unknown): void => {
    if (node == null || typeof node !== "object") {
      return;
    }

    const record = node as Record<string, unknown>;
    const inputs = record.inputs;

    if (
      inputs != null &&
      typeof inputs === "object" &&
      (inputs as Record<string, unknown>).authentication === AUTH_EXPR
    ) {
      delete (inputs as Record<string, unknown>).authentication;
    }

    for (const key of ["actions", "triggers"]) {
      const collection = record[key];

      if (collection != null && typeof collection === "object") {
        for (const child of Object.values(collection as Record<string, unknown>)) {
          stripAuth(child);
        }
      }
    }

    if (record.else != null) {
      stripAuth(record.else);
    }

    if (record.default != null) {
      stripAuth(record.default);
    }

    if (record.cases != null && typeof record.cases === "object") {
      for (const branch of Object.values(record.cases as Record<string, unknown>)) {
        stripAuth(branch);
      }
    }
  };

  for (const key of ["triggers", "actions"]) {
    const collection = definition[key];

    if (collection != null && typeof collection === "object") {
      for (const child of Object.values(collection as Record<string, unknown>)) {
        stripAuth(child);
      }
    }
  }

  return definition;
}

export function collectConnectionAliases(definition: unknown): string[] {
  const aliases = new Set<string>();

  const visit = (node: unknown): void => {
    if (node == null || typeof node !== "object") {
      return;
    }

    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item);
      }

      return;
    }

    const record = node as Record<string, unknown>;
    const host = record.host;

    if (
      host != null &&
      typeof host === "object" &&
      typeof (host as Record<string, unknown>).connectionName === "string"
    ) {
      aliases.add((host as Record<string, unknown>).connectionName as string);
    }

    for (const value of Object.values(record)) {
      visit(value);
    }
  };

  visit(definition);

  return [...aliases].sort();
}

export async function sha256Hex(value: string | Uint8Array): Promise<string> {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes as BufferSource);

  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function prettyJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
