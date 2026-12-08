import type * as vscodeType from "vscode";

import {
  DATAVERSE_SOLUTION_DEFAULT_CONFIG,
  LEGACY_SOLUTION_CONFIG_FILE_NAME,
  solutionConfigPath,
  solutionFolderUri,
} from "./config.js";
import { prettyJson } from "./pure.js";

import type { SolutionConfig } from "./types.js";

const SOLUTION_README = `# Solution source

This folder is managed by the Dataverse IDE extension. It is designed to be
edited by people and AI agents, then pushed component-by-component.

## Layout

- \`config.json\` — web resource upload settings
- \`solution.json\` — solution name, publisher, defaults and variables
- \`solution.local.example.json\` — optional local overrides (copy to \`solution.local.json\`)
- \`tables/*.json\` — one file per table (columns, choices, lookups)
- \`roles/*.json\` — one file per security role
- \`flows/*.json\` — one file per Power Automate cloud flow
- \`environment-variables.json\` — environment variable definitions/defaults
- \`connection-references.json\` — connector aliases used by flows
- \`.state/manifest.json\` — generated pull state and inventory (do not edit)

Environment-specific values, secrets and bound connection IDs can be supplied
in an optional \`solution.local.json\` next to this file. It is intentionally
not committed; see \`solution.local.example.json\`. The workflow works without
it: variables fall back to \`solution.json\`, connection references stay unbound
until you bind them in Power Automate, and environment variable current values
are left unchanged.

## Commands

- \`Dataverse: Pull Solution\` — read the configured solution into this folder
- \`Dataverse: Plan Solution\` — show a read-only diff
- \`Dataverse: Push Solution\` — apply all components
- \`Dataverse: Push Solution Component\` — push the selected file
- \`dataverse solution pull|plan|push\` — terminal equivalents

## Roles

\`\`\`json
{
  "name": "Project Manager",
  "businessUnit": "Contoso",
  "syncMode": "replace",
  "tables": {
    "new_project": {
      "create": "Global",
      "read": "Global",
      "write": "Global",
      "delete": "Local",
      "append": "Global",
      "appendTo": "Global"
    }
  },
  "extraPrivileges": {
    "prvReadWebResource": "Global",
    "prvReadUser": "Global"
  }
}
\`\`\`

Depth aliases: Basic/User, Local/BU, Deep/ParentChild, Global/Org.
Org-owned tables only accept Global.

## Cloud flows

\`\`\`json
{
  "name": "Project approval",
  "description": "Notify when a project is submitted",
  "activate": false,
  "definition": {
    "$schema": "https://schema.management.azure.com/providers/Microsoft.Logic/schemas/2016-06-01/workflowdefinition.json#",
    "contentVersion": "1.0.0.0",
    "triggers": {},
    "actions": {}
  }
}
\`\`\`

Connection aliases used in \`inputs.host.connectionName\` must exist in
\`connection-references.json\`. Use \`{{VARIABLE}}\` for environment-specific
strings; values come from \`solution.json\` and the optional \`solution.local.json\`.

Leave \`activate\` false until the connection references are bound in Power
Automate. Set \`deactivate\` true to turn an existing flow off.

### Common flow rules

- Dataverse triggers use singular entity names; actions use plural entity set names.
- Dataverse trigger messages: 1 Added, 2 Deleted, 3 Modified, 4 Added or Modified.
- Use \`GetEntityFileImageFieldContent\` for file columns, not \`GetFileContent\`.
- Publish tables/columns before pushing a flow that references them.

## Connection references

\`\`\`json
{
  "shared_commondataserviceforapps": {
    "logicalName": "new_sharedcommondataserviceforapps",
    "displayName": "Project - Dataverse",
    "apiName": "shared_commondataserviceforapps"
  }
}
\`\`\`

Bind a connection in \`solution.local.json\`:

\`\`\`json
{
  "connections": {
    "new_sharedcommondataserviceforapps": "<connection id>"
  }
}
\`\`\`

## Tables

Each table file has this shape:

\`\`\`json
{
  "name": "project",
  "displayName": "Project",
  "primaryName": { "name": "name", "displayName": "Project Name" },
  "columns": [
    { "name": "description", "type": "memo" },
    { "name": "status", "type": "choice", "options": [{ "label": "Active" }, { "label": "Closed" }] },
    { "name": "account", "type": "lookup", "target": "account" }
  ]
}
\`\`\`

Table keys: \`name\`, \`displayName\`, \`displayCollectionName\`, \`description\`,
\`ownership\` (\`UserOwned\` or \`OrganizationOwned\`), \`sync\`, \`primaryName\` and
\`columns\`.

\`primaryName\` keys: \`name\`, \`displayName\`, \`description\`, \`maxLength\` (1–4000),
\`autoNumberFormat\`.

Column keys: \`name\`, \`type\`, \`sync\`, \`displayName\`, \`description\`, \`required\`,
\`maxLength\`, \`format\`, \`minValue\`, \`maxValue\`, \`precision\`, \`trueLabel\`,
\`falseLabel\`, \`defaultValue\`, \`options\`, \`optionSetBase\`, \`target\`,
\`relationshipName\`, \`autoNumberFormat\`.

Column types: \`string\`, \`memo\`, \`integer\`, \`bigint\`, \`decimal\`, \`money\`,
\`boolean\`, \`datetime\`, \`choice\`, \`multichoice\`, \`lookup\`.

- \`string\`: \`maxLength\` 1–4000 (default 200), \`format\` (default \`Text\`), optional
  \`autoNumberFormat\`.
- \`memo\`: \`maxLength\` 1–1048576 (default 2000), \`format\` (default \`TextArea\`).
- \`integer\`/\`decimal\`: optional \`minValue\`, \`maxValue\`; decimal \`precision\` 0–10.
- \`money\`: \`precision\` optional; otherwise follows the transaction currency.
- \`boolean\`: optional \`trueLabel\`, \`falseLabel\`, \`defaultValue\`.
- \`datetime\`: \`format\` is \`DateOnly\` or \`DateAndTime\`.
- \`choice\`/\`multichoice\`: \`options\` is required; each item is
  \`{ "label": "...", "value"?: 100000000 }\`; \`optionSetBase\` defaults to
  \`100000000\`.
- \`lookup\`: \`target\` is required; \`relationshipName\` is optional and must start with
  the publisher prefix.

Column updates are opt-in per table or column with \`"sync"\`:

- \`create-only\` — never update an existing column
- \`additive\` — update labels/required, add options, never delete options
- \`replace\` — exact-sync options, including deletes and ordering

For choice columns, keep the existing option \`value\` when renaming a label.
`;

export async function scaffoldSolution(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
  config: SolutionConfig,
): Promise<void> {
  const configUri = solutionConfigPath(vscode, rootUri);
  let configExists = true;

  try {
    await vscode.workspace.fs.stat(configUri);
  } catch {
    configExists = false;
  }

  if (!configExists) {
    const legacyConfig = vscode.Uri.joinPath(rootUri, LEGACY_SOLUTION_CONFIG_FILE_NAME);
    let legacyExists = true;

    try {
      await vscode.workspace.fs.stat(legacyConfig);
    } catch {
      legacyExists = false;
    }

    if (!legacyExists) {
      await vscode.workspace.fs.writeFile(configUri, new TextEncoder().encode(prettyJson(config)));
    }
  }

  const folder = solutionFolderUri(vscode, rootUri, config);

  for (const directory of ["", "tables", "roles", "flows", ".state"]) {
    await vscode.workspace.fs.createDirectory(
      directory.length === 0 ? folder : vscode.Uri.joinPath(folder, directory),
    );
  }

  const readmeUri = vscode.Uri.joinPath(folder, "README.md");

  try {
    await vscode.workspace.fs.stat(readmeUri);
  } catch {
    await vscode.workspace.fs.writeFile(readmeUri, new TextEncoder().encode(SOLUTION_README));
  }

  for (const [name, content] of [
    ["environment-variables.json", "[]\n"],
    ["connection-references.json", "{}\n"],
  ] as const) {
    const uri = vscode.Uri.joinPath(folder, name);

    try {
      await vscode.workspace.fs.stat(uri);
    } catch {
      await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(content));
    }
  }

  const exampleUri = vscode.Uri.joinPath(folder, "solution.local.example.json");

  try {
    await vscode.workspace.fs.stat(exampleUri);
  } catch {
    await vscode.workspace.fs.writeFile(
      exampleUri,
      new TextEncoder().encode(
        prettyJson({
          variables: {
            SHAREPOINT_SITE_URL: "https://contoso.sharepoint.com/sites/ops",
          },
          connections: {
            new_sharedoffice365: "<connection-id>",
          },
          environmentVariables: {
            new_ApiKey: "<secret>",
          },
        }),
      ),
    );
  }

  const gitignoreUri = vscode.Uri.joinPath(folder, ".gitignore");

  try {
    await vscode.workspace.fs.stat(gitignoreUri);
  } catch {
    await vscode.workspace.fs.writeFile(
      gitignoreUri,
      new TextEncoder().encode("solution.local.json\n.state/\n"),
    );
  }
}

export function defaultSolutionConfig(solution: string): SolutionConfig {
  return {
    ...DATAVERSE_SOLUTION_DEFAULT_CONFIG,
    solution,
    publisher: { ...DATAVERSE_SOLUTION_DEFAULT_CONFIG.publisher },
    defaults: { ...DATAVERSE_SOLUTION_DEFAULT_CONFIG.defaults },
    variables: {},
  };
}
