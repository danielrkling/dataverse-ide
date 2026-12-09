# Dataverse web resources and schema

Upload files from the workspace straight into a Dataverse organisation as web resources.
The extension creates or updates each resource, optionally adds it to a solution, and
publishes the result. Watch mode keeps the organisation in sync while you edit.

The same extension can provision custom tables and columns from
`dataverse.schema.json`. Provisioning is **additive only**: it creates what is missing and
never updates or deletes existing metadata.

Use it when the workspace contains the source for model-driven app web resources (HTML, JS,
CSS, images, icons) and you want to deploy without the Power Apps CLI or a desktop terminal.

## Before you start

- **Open a local folder.** Uploads use the File System Access API handle; a browser (OPFS)
  workspace has no handle and the extension refuses to activate. Open the folder with
  `Open Local Folder…` first.
- **Be signed in to the organisation.** The IDE is normally served from the Dataverse org,
  so the API call is same-origin and reuses the existing session cookie. If you run the IDE
  locally, set `apiBaseUrl` (and make sure the org allows the cross-origin request).
- **Let Initialize/Pull seed the prefix.** Solution init and pull create
  `web-resources.json` with the publisher prefix (`new` → `new_`). The config is rejected
  when `prefix` is empty or has no underscore after the first two characters.

## Quick start

1. Run `Dataverse: Open dataverse/web-resources.json`. On first use the file is scaffolded
   with the defaults and opened.
2. Set at least a prefix and the files you want to upload:

   ```json
   {
     "prefix": "new_",
     "solution": "DataverseIDE",
     "uploadRoot": "dist",
     "files": ["**/*"],
     "exclude": ["**/*.map"],
     "publishAfterUpload": true
   }
   ```

3. Run `Dataverse: Upload Configured Web Resource Folder`.
4. Watch the progress notification; per-file results are in
   **Output → Dataverse**.

The web resource name is `<prefix>/<path relative to uploadRoot>`. With the config above,
`dist/index.html` becomes `new_/index.html`.

## Commands

| Command                                                 | What it does                                                                                                                |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `Dataverse: Upload Configured Web Resource Folder`      | Uploads every file matched by `files`/`exclude` under `uploadRoot`.                                                         |
| `Dataverse: Upload Selected Files or Folders`           | Explorer context-menu upload for a specific selection.                                                                      |
| `Dataverse: Upload Active File`                         | Uploads only the file in the active editor.                                                                                 |
| `Dataverse: Preview Selected HTML Web Resource`         | Opens the deployed HTML resource in a browser tab. Also available on `.html`/`.htm` files in the explorer and editor title. |
| `Dataverse: Start Watch Upload` / `Stop Watch Upload`   | Watches the configured files and re-uploads the changed ones.                                                               |
| `Dataverse: Load User Identity`                         | Resolves the signed-in user and writes their name/email to IDE and Git settings.                                            |
| `Dataverse: Open Legacy Schema (dataverse.schema.json)` | Opens the legacy schema file. New workspaces use `dataverse/tables/` instead.                                               |
| `Dataverse: Preview Schema Plan`                        | Reads the org's metadata and opens a `+`/`!` diff. Unchanged components are hidden. Makes no changes.                       |
| `Dataverse: Provision Schema (Create Only)`             | Shows the plan, asks for confirmation, then creates the missing tables/columns/lookups and publishes them.                  |
| `Dataverse: Publish Schema Tables`                      | Publishes every table declared in the legacy schema; useful after a failed publish.                                         |
| `Dataverse: Open dataverse/web-resources.json`          | Creates the web resource upload config on first use, then opens it.                                                         |
| `Dataverse: Open dataverse/solution.json`               | Opens the solution config.                                                                                                  |
| `Dataverse: Initialize Solution`                        | Creates the publisher/solution if needed and scaffolds the `dataverse/` source folder.                                      |
| `Dataverse: Move Files into dataverse/ Folder`          | Migrates the old root config/solution files and `solution/` folder into `dataverse/`.                                       |
| `Dataverse: Select Solution…`                           | Shows a QuickPick of visible solutions and writes the selection to `dataverse/solution.json`.                               |
| `Dataverse: Pull Solution`                              | Reads the configured solution's supported components into the solution folder.                                              |
| `Dataverse: Validate Solution`                          | Validates every component file locally, without calling Dataverse. Catches schema, lookup and connection-reference errors.  |
| `Dataverse: Plan Solution`                              | Shows a create/update/skip/blocked plan for the solution source folder.                                                     |
| `Dataverse: Plan Solution Component`                    | Explorer context action: plans only the selected table, role, flow or reference file.                                       |
| `Dataverse: Push Solution`                              | Applies all planned solution component changes.                                                                             |
| `Dataverse: Push Solution Component`                    | Explorer context action: pushes only the selected table, role, flow or reference file.                                      |
| `Dataverse: Add Table`                                  | Explorer context action on `tables/`: creates and opens a starter table file.                                               |
| `Dataverse: Add Security Role`                          | Explorer context action on `roles/`: creates and opens a starter role file.                                                 |
| `Dataverse: Add Cloud Flow`                             | Explorer context action on `flows/`: creates and opens a starter flow file.                                                 |

From the Dataverse shell:

```sh
dataverse                         # upload configured web resources
dataverse upload dist/index.html  # upload specific files or folders
dataverse upload-active
dataverse preview dist/index.html
dataverse watch
dataverse stop
dataverse identity
dataverse config
dataverse schema
dataverse schema preview
dataverse schema provision
dataverse schema publish
dataverse solution open
dataverse solution init
dataverse solution select
dataverse solution list
dataverse solution pull [name] [--force]
dataverse solution plan
dataverse solution push
dataverse readme
```

Uploads print the resource count and exit non-zero when any file fails.

## Configuration

`dataverse/web-resources.json` is the **optional** web resource upload config. It lives in
the Dataverse source folder and is only needed when you upload local files as web resources;
solution pull/plan/push work without it. `Initialize Solution` and `Pull Solution` create it
automatically with `prefix` derived from the publisher prefix (`new` becomes `new_`). Point
elsewhere with `dataverseIde.dataverse.configPath` (workspace-relative). The file is
validated by a JSON Schema in the editor. A legacy root `dataverse.config.json` is still
read when the new path does not exist.

| Key                  | Default     | Notes                                                                                                   |
| -------------------- | ----------- | ------------------------------------------------------------------------------------------------------- |
| `prefix`             | seeded      | Required for uploads. Web resource name prefix, for example `new_`. Seeded from `publisher.prefix`.     |
| `solution`           | —           | Optional unique solution name. Falls back to `solution.json`, then uploads are not added to a solution. |
| `uploadRoot`         | `""`        | Workspace-relative folder that paths are taken from. Empty means the workspace root. `..` is rejected.  |
| `files`              | `["**/*"]`  | Glob list relative to `uploadRoot`.                                                                     |
| `exclude`            | `[]`        | Glob list relative to `uploadRoot`.                                                                     |
| `publishAfterUpload` | `true`      | Publish after a completely successful upload.                                                           |
| `apiBaseUrl`         | same origin | Organisation base URL. Falls back to `solution.json` when omitted.                                      |

`solution` and `apiBaseUrl` default to the values in `dataverse/solution.json`, so you do not
need to repeat them here. `prefix` is seeded from `solution.json`'s `publisher.prefix`
(`new` → `new_`) when the file is first created, then can be edited independently.

Runtime tuning lives in settings, not the config file:

- `dataverseIde.dataverse.watchDebounceMs` (default `300`, minimum `100`) — how long watch
  waits for a burst of saves.
- `dataverseIde.dataverse.configPath` — where the upload config file is read from.
- `dataverseIde.dataverse.schemaPath` (default `dataverse.schema.json`) — where the schema
  provisioning file is read from.
- `dataverseIde.dataverse.solutionPath` (default `dataverse/solution.json`) — where the
  solution provisioning config is read from.
- `dataverseIde.dataverse.solutionLocalPath` (default `dataverse/solution.local.json`) —
  optional local connection bindings, secrets and environment overrides.

## How upload behaves

- Files are uploaded one by one. Existing resources with the same name are updated; new
  ones are created.
- Publishing is all-or-nothing: if any file fails, **nothing is published**, so a partial
  deploy never goes live. Fix the failing file and run the same command again.
- Watch only uploads files that still match the configured patterns. Deletions are not
  propagated — removing a file locally does not delete the web resource.
- Watch batches rapid saves (for example an esbuild rebuild touching several files) into one
  upload pass. Changes made while an upload is running are queued for the next pass.
- Publishing is much slower than uploading (often 20s or more) and is shown by the
  `dataverse: Publishing…` status bar item; hover it for the resource count and result.
  Watch mode coalesces resource IDs for about 1.5s and then publishes them once in the
  background, so a burst of saves does not trigger a publish per file.
- A publish request has a longer timeout than normal API calls. A timed-out publish is not
  retried automatically because Dataverse may still be completing it server-side.

## Provision tables and columns

Tables are declared in `dataverse/tables/<table>.json`, one table per file, and get JSON
Schema validation in the editor. The solution workflow reads the org's metadata, shows a
plan, and creates or updates only what changed.

### Quick start

1. Run `Dataverse: Initialize Solution` or `Dataverse: Pull Solution` to create the
   `dataverse/` folder. Add a table file such as `dataverse/tables/project.json`.
2. Add tables and columns:

   ```json
   {
     "name": "project",
     "displayName": "Project",
     "displayCollectionName": "Projects",
     "primaryName": { "name": "name", "displayName": "Project Name", "maxLength": 200 },
     "columns": [
       { "name": "description", "type": "memo", "maxLength": 4000 },
       {
         "name": "status",
         "type": "choice",
         "options": [{ "label": "Active" }, { "label": "Closed" }]
       },
       { "name": "budget", "type": "money", "precision": 2 },
       { "name": "dueDate", "type": "datetime", "format": "DateOnly" },
       {
         "name": "serialNumber",
         "type": "string",
         "autoNumberFormat": "PRJ-{SEQNUM:5}"
       },
       { "name": "account", "type": "lookup", "target": "account" }
     ]
   }
   ```

3. Run `Dataverse: Plan Solution`. A markdown diff opens with `+` create, `~` update and
   `!` conflict. Unchanged components are counted in the summary but hidden from the diff.
   The same text is written to the output channel.
4. Run `Dataverse: Push Solution`, review the plan, and confirm. The extension creates or
   updates the tables, columns and lookups, then publishes the changed tables.

The legacy `dataverse.schema.json` file (a `{ "tables": [...] }` document) can still be
used with `Dataverse: Preview Schema Plan` and `Dataverse: Provision Schema (Create Only)`.

### Naming and the publisher prefix

`name` is the part **after** the publisher prefix. With `"name": "project"` and
`"prefix": "new_"`, the logical name is `new_project` (schema name `new_Project`) and the
primary name column is `new_name` (`new_Name`).

The prefix is taken from `dataverse/solution.json` (`publisher.prefix`) for the per-table
files. For the legacy `dataverse.schema.json`, it comes from the file's own `prefix` or from
`dataverse/web-resources.json`. This matters when the web resource prefix (`new_`) and the
Dataverse publisher prefix (`new`) are different.

The prefix should match the publisher of the solution in `dataverse/solution.json`. Dataverse
only checks that a customization prefix is present, not that it matches the publisher, so a
wrong prefix creates inconsistent metadata. The caller needs System Customizer or System
Administrator.

### Table options

Each file in `dataverse/tables/` uses this shape.

| Key                     | Type                                     | Default                                | Notes                                                                                   |
| ----------------------- | ---------------------------------------- | -------------------------------------- | --------------------------------------------------------------------------------------- |
| `name`                  | string                                   | required                               | Short name after the publisher prefix. Starts with a letter; letters, digits, `_` only. |
| `displayName`           | string                                   | humanized `name`                       |                                                                                         |
| `displayCollectionName` | string                                   | `${displayName}s`                      |                                                                                         |
| `description`           | string                                   | —                                      |                                                                                         |
| `ownership`             | `UserOwned` \| `OrganizationOwned`       | `UserOwned`                            | Organization-owned tables only accept `Global` role depth.                              |
| `sync`                  | `create-only` \| `additive` \| `replace` | solution default                       | Inherited by columns. Defaults to `defaults.tableSync` in `solution.json` (`additive`). |
| `primaryName`           | object                                   | `{ "name": "name", "maxLength": 200 }` | Primary name column. See below.                                                         |
| `columns`               | array                                    | `[]`                                   | Column definitions.                                                                     |

`primaryName` keys:

| Key                | Type    | Default        | Notes                                            |
| ------------------ | ------- | -------------- | ------------------------------------------------ |
| `name`             | string  | `name`         | Short name after the publisher prefix.           |
| `displayName`      | string  | humanized name |                                                  |
| `description`      | string  | —              |                                                  |
| `maxLength`        | integer | `200`          | 1–4000.                                          |
| `autoNumberFormat` | string  | —              | String primary names support autonumber formats. |

### Column options

| Key                | Applies to                   | Default                             | Notes                                                                                                                     |
| ------------------ | ---------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `name`             | all                          | required                            | Short name after the publisher prefix. Starts with a letter; letters, digits, `_` only.                                   |
| `type`             | all                          | required                            | See the type table below.                                                                                                 |
| `sync`             | all                          | table `sync`                        | `create-only`, `additive` or `replace`.                                                                                   |
| `displayName`      | all                          | humanized name                      |                                                                                                                           |
| `description`      | all                          | —                                   |                                                                                                                           |
| `required`         | all                          | `false`                             | Creates `ApplicationRequired`; existing `SystemRequired` is treated as required.                                          |
| `maxLength`        | `string`, `memo`             | `200` / `2000`                      | `string` 1–4000; `memo` 1–1048576.                                                                                        |
| `format`           | `string`, `memo`, `datetime` | `Text` / `TextArea` / `DateOnly`    | Dataverse format name. Common values: `Text`, `Email`, `Url`, `Phone`, `TextArea`, `RichText`, `DateOnly`, `DateAndTime`. |
| `minValue`         | `integer`, `decimal`         | —                                   | Not currently applied to `bigint` or `money`.                                                                             |
| `maxValue`         | `integer`, `decimal`         | —                                   | Not currently applied to `bigint` or `money`.                                                                             |
| `precision`        | `decimal`, `money`           | decimal `2`; money follows currency | 0–10 for `decimal`. For `money`, setting it uses fixed precision instead of the transaction currency.                     |
| `trueLabel`        | `boolean`                    | `True`                              |                                                                                                                           |
| `falseLabel`       | `boolean`                    | `False`                             |                                                                                                                           |
| `defaultValue`     | `boolean`                    | `false`                             |                                                                                                                           |
| `options`          | `choice`, `multichoice`      | `[]`                                | Required for choices. Each item is `{ "label": string, "value"?: non-negative integer }`.                                 |
| `optionSetBase`    | `choice`, `multichoice`      | `100000000`                         | Non-negative starting value for a **new** choice column. Existing columns use the next free value.                        |
| `target`           | `lookup`                     | required                            | Short name of a table in the solution, or an existing logical name such as `account`.                                     |
| `relationshipName` | `lookup`                     | `<table>_<column>`                  | Must start with the publisher prefix and be at most 100 characters.                                                       |
| `autoNumberFormat` | `string`                     | —                                   | Requires the `string` format to be `Text`. See the autonumber section.                                                    |

### Column type notes

| `type`        | Notes                                                                                                                                                          |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `string`      | `maxLength` 1–4000 (default 200), `format` (default `Text`), optional `autoNumberFormat`.                                                                      |
| `memo`        | `maxLength` 1–1048576 (default 2000), `format` (default `TextArea`).                                                                                           |
| `integer`     | Optional `minValue` / `maxValue`.                                                                                                                              |
| `bigint`      | 64-bit integer. No other type-specific options are applied.                                                                                                    |
| `decimal`     | `precision` 0–10 (default 2), optional `minValue` / `maxValue`.                                                                                                |
| `money`       | Currency column. By default precision follows the transaction currency; set `precision` to use a fixed value. `minValue`/`maxValue` are not currently applied. |
| `boolean`     | Optional `trueLabel`, `falseLabel`, `defaultValue`.                                                                                                            |
| `datetime`    | `format` is `DateOnly` (default) or `DateAndTime`.                                                                                                             |
| `choice`      | Local choice; `options` is required. Values auto-start at `optionSetBase` (`100000000`).                                                                       |
| `multichoice` | Multi-select local choice; same `options` rules.                                                                                                               |
| `lookup`      | Requires `target`; creates a one-to-many relationship and its lookup column.                                                                                   |

### Sync modes

- `create-only` — create missing tables/columns/options, never update an existing column.
- `additive` — update display name/description/required, increase max length, add missing
  options and update existing option labels. Extra remote options are left alone.
- `replace` — exact-sync choice options, including deleting extras and reordering. Also
  applies destructive metadata changes that Dataverse allows.

New columns are always created regardless of `sync`. Existing columns are updated only when
their table or column `sync` is not `create-only`. A table-level `sync` applies to every
column unless the column has its own `sync`.

### Choice options

```json
{
  "name": "status",
  "type": "choice",
  "sync": "replace",
  "options": [
    { "label": "Active", "value": 100000000 },
    { "label": "Closed", "value": 100000001 },
    { "label": "Pending" }
  ]
}
```

- `label` is required and must be non-empty.
- `value` is optional and must be a non-negative integer. Values must be unique within the
  column.
- For a new column, omitted values start at `optionSetBase`.
- For an existing column, `value` is the stable identity. Keep the value when renaming a
  label. If a value is omitted, the planner matches by label and allocates the next free
  value for a genuinely new option.
- `replace` deletes options that are not in the file. `additive` leaves them alone.
- Global choice columns are not provisioned by this workflow; convert them to local choices
  or manage the global choice separately.

### Lookups

```json
{
  "name": "account",
  "type": "lookup",
  "target": "account",
  "relationshipName": "new_project_account"
}
```

`target` may be a table declared in the solution (short name, for example `project`) or an
existing table logical name (for example `account`). Lookup columns assume the target's
primary key is `<logicalname>id`. `relationshipName` overrides the generated relationship
schema name. Existing lookups are skipped; delete and recreate the lookup to change its
target.

### Full table example

```json
{
  "name": "project",
  "displayName": "Project",
  "displayCollectionName": "Projects",
  "description": "Project records",
  "ownership": "UserOwned",
  "sync": "additive",
  "primaryName": {
    "name": "name",
    "displayName": "Project Name",
    "description": "Primary name",
    "maxLength": 200
  },
  "columns": [
    {
      "name": "code",
      "type": "string",
      "displayName": "Code",
      "maxLength": 100,
      "format": "Text",
      "autoNumberFormat": "PRJ-{SEQNUM:5}"
    },
    {
      "name": "description",
      "type": "memo",
      "maxLength": 4000,
      "format": "TextArea"
    },
    {
      "name": "status",
      "type": "choice",
      "required": true,
      "sync": "replace",
      "options": [
        { "label": "Active", "value": 100000000 },
        { "label": "Closed", "value": 100000001 }
      ]
    },
    {
      "name": "tags",
      "type": "multichoice",
      "options": [{ "label": "Urgent" }, { "label": "Billable" }]
    },
    {
      "name": "budget",
      "type": "money",
      "precision": 2
    },
    {
      "name": "score",
      "type": "decimal",
      "precision": 2,
      "minValue": 0,
      "maxValue": 100
    },
    {
      "name": "count",
      "type": "integer",
      "minValue": 0,
      "maxValue": 1000
    },
    {
      "name": "active",
      "type": "boolean",
      "trueLabel": "Active",
      "falseLabel": "Inactive",
      "defaultValue": false
    },
    {
      "name": "dueDate",
      "type": "datetime",
      "format": "DateOnly"
    },
    {
      "name": "account",
      "type": "lookup",
      "target": "account",
      "relationshipName": "new_project_account"
    }
  ]
}
```

### Autonumber columns

Dataverse autonumber columns are string columns with an `AutoNumberFormat`. Set
`autoNumberFormat` on a `type: "string"` column, or on the table's `primaryName`:

```json
{
  "name": "serialNumber",
  "type": "string",
  "maxLength": 100,
  "autoNumberFormat": "PRJ-{SEQNUM:5}-{RANDSTRING:4}"
}
```

Supported placeholders:

| Placeholder            | Notes                                                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------ |
| `{SEQNUM:n}`           | Required. Zero-padded sequential number; it keeps growing past `n` rather than truncating. |
| `{RANDSTRING:n}`       | Optional. `n` must be between 1 and 6.                                                     |
| `{DATETIMEUTC:format}` | Optional. Uses a .NET date/time format string, for example `yyyyMMddhhmmss`.               |

Examples: `PRJ-{SEQNUM:5}`, `TKT-{SEQNUM:6}-{DATETIMEUTC:yyyyMM}`, `INV-{SEQNUM:4}-{RANDSTRING:3}`.

Notes:

- The column format must be `Text`. The provisioner rejects other formats when
  `autoNumberFormat` is set.
- Leave enough room in `maxLength` for the literal text plus realistic sequential values. The
  default is 200.
- Sequential values start at 1000 by default. The provisioner does not call
  `SetAutoNumberSeed`; that setting is environment-specific and is not stored in a solution.
  Set it separately if you need a different starting number.
- An existing plain string column is **not** converted to an autonumber column. Delete it and
  provision again if you want the autonumber behavior.
- An autonumber primary name column is supported.

### What the plan shows

The preview only shows changes:

```diff
+ table new_project — Project (create — table does not exist)
+   column new_name — Project Name (create — primary name column, created with the table)
+   column new_description — Description (create — column does not exist)
!   column new_account — Account (conflict — existing StringType, expected LookupType)
```

- `+` is created by the provision command.
- `!` is a conflict: the existing column has a different type. Conflicts block the whole
  run, so a partial schema is never applied.
- Unchanged components are counted in the summary and hidden from the diff. A note tells
  you how many were hidden.

### Additive-only behavior

- Existing tables are never altered. Existing columns with the same type are skipped; their
  options, labels and required level are not updated. A different type is reported as a
  conflict.
- Missing columns can be added to an existing table.
- A missing primary name column on an existing table is a conflict because Dataverse
  cannot add one after the fact.
- To rename, retype or delete a table or column, delete it first in the maker portal (or
  with the Web API) and provision again. Deleting a table removes its columns too. Only
  unmanaged custom components can be deleted this way.
- A failure does not roll back earlier creates. Re-running is safe and idempotent: the
  plan sees what already exists and skips it.
- Publishing happens once at the end for every changed table. If publishing fails, the
  metadata exists but is not yet active in model-driven apps; run
  `Dataverse: Publish Schema Tables` after fixing the cause.

### Deleting a component to edit it

Use the maker portal, or these Web API calls from the same org session:

```http
DELETE /api/data/v9.2/EntityDefinitions(LogicalName='new_project')
DELETE /api/data/v9.2/EntityDefinitions(LogicalName='new_project')/Attributes(LogicalName='new_description')
DELETE /api/data/v9.2/RelationshipDefinitions(<relationshipid>)
```

Publish the affected table afterwards. This is intentionally not exposed as an IDE command;
deletion is a separate, deliberate action.

### Limitations

- Tables, columns and lookups only. Forms, views, charts, sitemaps, security roles, global
  choice sets and many-to-many relationships are not provisioned.
- No update or delete path, by design.
- Autonumber formats are created, but seed values (`SetAutoNumberSeed`) are not provisioned
  because they are environment-specific.
- Lookup creation assumes the target primary key is `<logicalname>id`.
- The schema file uses short names plus one publisher prefix; multi-publisher schemas are
  not supported.
- Metadata changes are environment-wide; use a development environment first.

## Solution source provisioning

`dataverse/solution.json` turns a Dataverse solution into a folder of small,
AI-friendly source files. The folder is the source of truth for pull/plan/push.

### Quick start

1. Run `Dataverse: Initialize Solution` and enter a solution unique name and
   publisher prefix. The extension creates the publisher/solution if needed and
   writes:

   ```
   dataverse/
     solution.json
     web-resources.json   # created with the publisher prefix (new -> new_)
     README.md
     tables/
     roles/
     flows/
     environment-variables.json
     connection-references.json
     .state/manifest.json
   ```

2. Run `Dataverse: Pull Solution` or `Dataverse: Select Solution…` to read an
   existing solution.
3. Edit the component files. Right-click `dataverse/tables`, `dataverse/roles` or
   `dataverse/flows` and choose the matching **Add** action to create a starter
   file.
4. Run `Dataverse: Validate Solution` for fast local feedback, then
   `Dataverse: Plan Solution` to preview and `Dataverse: Push Solution` to
   apply.
5. To plan or push a single file, right-click it in Explorer and choose
   `Dataverse: Plan Solution Component` or `Dataverse: Push Solution Component`,
   or run `dataverse solution push` from the shell.

`dataverse/solution.json` controls the solution name, folder, publisher,
version, default sync mode and template variables. There is no separate
`schema.json`: the table source lives in `dataverse/tables/`.

`dataverse/solution.local.json` is optional. It holds environment-specific
template variable overrides, connection IDs and secret/current environment
variable values. Do not commit it; add `solution.local.json` and `.state/` to
your own `.gitignore`.

```json
{
  "variables": {
    "SHAREPOINT_SITE_URL": "https://contoso-dev.sharepoint.com/sites/ops"
  },
  "connections": {
    "new_sharedoffice365": "<connection-id>"
  },
  "environmentVariables": {
    "new_ApiKey": "<secret>"
  }
}
```

Without it, variables fall back to `solution.json`, connection references stay
unbound until you bind them in Power Automate, and environment variable current
values are left alone.

`Pull Solution` reports written, unchanged, skipped and unsupported counts. Choose
**Show Output** to see exactly which forms, views, apps or other components were
not pulled.

`Dataverse: Validate Solution` performs an offline pass over all component files.
It checks JSON shapes, table/column/choice/lookup resolution, security role specs,
flow connection aliases and environment variable definitions without calling the
organisation. Run it after editing for fast feedback before `Plan` or `Push`.

### Supported components

- Tables, columns and lookups (one file per table under `dataverse/tables/`)
- Security roles (`dataverse/roles/*.json`)
- Power Automate cloud flows (`dataverse/flows/*.json`)
- Connection references (`dataverse/connection-references.json`)
- Environment variables (`dataverse/environment-variables.json`)

Forms, views, apps, ribbons, plugins, custom APIs and canvas apps are not
managed by this workflow. A pull records their counts in the manifest so it is
clear what was left alone.

### Column and choice updates

Table provisioning is no longer purely create-only when `sync` is enabled:

- `create-only` — never update an existing column.
- `additive` — update labels/descriptions/required, widen max length, add
  choice options and update existing option labels. Extra options are left
  alone.
- `replace` — exact-sync choice options: add, update, delete and reorder.

Set `sync` on a table or an individual column. Choice options keep their
`value` as the stable identity; renaming a label should keep the same value.
Pulled choice columns always include explicit values.

### Roles and flows

Role files use the compact table/action/depth shape. Flow files contain the
Logic Apps definition; connector aliases are resolved from
`connection-references.json`. Set `activate` only after the connections are
bound in Power Automate, or set `deactivate` to turn an existing flow off.

The scaffolded `dataverse/README.md` contains examples and the common flow
authoring rules (singular entity names on triggers, plural on actions,
Dataverse message codes, file-column operations, and so on).

## Recipes

### Deploy the output of the esbuild extension

```json
{
  "prefix": "new_",
  "uploadRoot": "dist",
  "files": ["**/*.js", "**/*.css", "**/*.html", "**/*.svg", "**/*.png"],
  "exclude": ["**/*.map"],
  "publishAfterUpload": true
}
```

Build first (`esbuild: Build Workspace…`), then upload, or start watch and let each build
flow through.

### Deploy only one web resource

Right-click the file in the explorer and choose
`Dataverse: Upload Selected Files or Folders`, or open it and run
`Dataverse: Upload Active File`. The file must sit inside `uploadRoot`.

### Commit with the Dataverse identity

The IDE loads the signed-in Dataverse user automatically at startup and writes
`dataverseIde.git.authorName`, `dataverseIde.git.authorEmail`, `dataverseIde.user.name` and
`dataverseIde.user.email`, so Git stops prompting for an author and commits carry the Dataverse
user. Run `Dataverse: Load User Identity` to refresh those values after your name or email
changes in Dataverse.

## Troubleshooting

| Symptom                                                                           | Cause and fix                                                                                                                                                                                                 |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `The dataverse extension currently requires a local workspace directory handle.`  | You are in a browser/OPFS workspace. Open a local folder.                                                                                                                                                     |
| `Set "prefix" in dataverse/web-resources.json before uploading.`                  | `prefix` is empty. Run Initialize/Pull, or set a prefix such as `new_`.                                                                                                                                       |
| `"prefix" … must contain an underscore somewhere after its first two characters.` | Use the publisher prefix format (`new_`), not a plain folder name.                                                                                                                                            |
| `No dataverse.schema.json found`                                                  | Run `Dataverse: Open dataverse.schema.json` to scaffold it, or set `dataverseIde.dataverse.schemaPath`.                                                                                                       |
| `dataverse.schema.json is invalid`                                                | Open the file: the error lists the failing key path. Fix it and run the plan again.                                                                                                                           |
| `… is not a valid Dataverse publisher prefix`                                     | Use the publisher's customization prefix (`new`), not the web resource prefix from `dataverse/web-resources.json`. Set `"publisher": { "prefix": "new" }` in `dataverse/solution.json`.                       |
| `Dataverse schema has N conflict(s)`                                              | An existing table/column does not match the declared type. Delete it in Dataverse, or change the schema, then run the plan again.                                                                             |
| `403` while planning or provisioning                                              | The signed-in user needs System Customizer or System Administrator in that environment.                                                                                                                       |
| Provisioning created some components but reported failures                        | Some creates failed after earlier ones succeeded. Open the output channel, fix the reported item, and rerun; already-created items are skipped. For a failed publish, run `Dataverse: Publish Schema Tables`. |
| A schema change did not take effect                                               | Check the table/column `sync` mode. `create-only` never updates; `additive` updates labels/required and adds options; `replace` also deletes/reorders options.                                                |
| 401 / 403 from the Web API                                                        | The browser session is not signed in to that org, or the org blocks the cross-origin request when the IDE is served elsewhere. Open the IDE from the org or set `apiBaseUrl`.                                 |

## Limits

- Local folder workspace only (the File System Access API handle is required).
- The extension does not delete remote resources when a local file disappears. Deleting a
  table, role or flow file does not delete the remote component.
- The solution workflow manages custom tables and their custom columns. Standard entities in
  a solution are inventoried but only their custom columns are candidates for pull.
- Global choice columns are read-only in the solution workflow; manage the global choice as a
  separate component.
- Managed solutions and managed components cannot be pushed component-by-component.
- Every request goes through the browser's Web API session; there is no service principal or
  token configuration in the IDE.
