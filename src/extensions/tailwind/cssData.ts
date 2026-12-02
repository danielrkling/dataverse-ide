import { ExtensionHostKind, registerExtension } from "@codingame/monaco-vscode-api/extensions";

/*
 * CSS custom data for Tailwind v4 at-rules.
 *
 * The built-in CSS language service validates at-rules and defaults
 * "css.lint.unknownAtRules" to "warning". Tailwind's directives are not part
 * of the CSS specification, so @plugin, @theme, @apply, ... would otherwise be
 * reported as unknown at-rules in tailwind.css.
 *
 * Contributions are exposed as a tiny virtual extension (the same pattern as
 * registerConfigJsonSchemas), and the data file is served through
 * registerFileUrl(), so nothing is written to the workspace.
 */

type AtDirectiveData = {
  name: string;
  description: string;
  references?: { name: string; url: string }[];
};

export const TAILWIND_CSS_AT_DIRECTIVES: AtDirectiveData[] = [
  {
    name: "@plugin",
    description:
      "Load a Tailwind plugin. The plugin package is resolved from the workspace node_modules.",
    references: [{ name: "Tailwind CSS", url: "https://tailwindcss.com/docs/plugins" }],
  },
  {
    name: "@config",
    description: "Load a legacy JavaScript-based Tailwind configuration file.",
    references: [
      {
        name: "Tailwind CSS",
        url: "https://tailwindcss.com/docs/functions-and-directives#config-directive",
      },
    ],
  },
  {
    name: "@theme",
    description:
      "Define design tokens such as colors, spacing and fonts. Generates matching utility classes.",
    references: [{ name: "Tailwind CSS", url: "https://tailwindcss.com/docs/theme" }],
  },
  {
    name: "@source",
    description:
      "Add or exclude source files that Tailwind scans for class names, in addition to automatic detection.",
    references: [
      {
        name: "Tailwind CSS",
        url: "https://tailwindcss.com/docs/detecting-classes-in-source-files",
      },
    ],
  },
  {
    name: "@utility",
    description: "Define a custom static or functional utility.",
    references: [
      {
        name: "Tailwind CSS",
        url: "https://tailwindcss.com/docs/adding-custom-styles#adding-custom-utilities",
      },
    ],
  },
  {
    name: "@variant",
    description: "Apply a variant to the current rule, or define a custom variant with a body.",
    references: [
      {
        name: "Tailwind CSS",
        url: "https://tailwindcss.com/docs/adding-custom-styles#using-variants",
      },
    ],
  },
  {
    name: "@custom-variant",
    description: "Define a custom variant with a selector or a body.",
    references: [
      {
        name: "Tailwind CSS",
        url: "https://tailwindcss.com/docs/adding-custom-styles#adding-custom-variants",
      },
    ],
  },
  {
    name: "@apply",
    description: "Inline existing Tailwind utilities into the current rule.",
    references: [
      {
        name: "Tailwind CSS",
        url: "https://tailwindcss.com/docs/functions-and-directives#apply-directive",
      },
    ],
  },
  {
    name: "@reference",
    description:
      "Reference another stylesheet so its theme and utilities are available without emitting its CSS.",
    references: [
      {
        name: "Tailwind CSS",
        url: "https://tailwindcss.com/docs/functions-and-directives#reference-directive",
      },
    ],
  },
];

export const TAILWIND_CSS_CUSTOM_DATA = {
  version: 1.1,
  atDirectives: TAILWIND_CSS_AT_DIRECTIVES,
};

const CUSTOM_DATA_PATH = "tailwind-css-data.json";

function toDataUrl(value: unknown): string {
  return `data:application/json,${encodeURIComponent(JSON.stringify(value))}`;
}

export function registerTailwindCssData(): { dispose(): void } {
  const { registerFileUrl } = registerExtension(
    {
      name: "dataverse-ide-tailwind-css-data",
      publisher: "dataverse-ide",
      version: "0.1.0",
      engines: { vscode: "*" },
      displayName: "Dataverse IDE Tailwind CSS Data",
      description: "Tailwind at-rule metadata for the built-in CSS language features.",
      contributes: {
        css: {
          customData: [`./${CUSTOM_DATA_PATH}`],
        },
      },
    } as never,
    /*
     * The CSS language features extension runs in the web worker extension
     * host and only sees extensions assigned to that host via
     * `vscode.extensions.all`. A LocalProcess extension would be invisible
     * there, so its `contributes.css.customData` would never be read.
     */
    ExtensionHostKind.LocalWebWorker,
  );

  const fileDisposable = registerFileUrl(
    CUSTOM_DATA_PATH,
    toDataUrl(TAILWIND_CSS_CUSTOM_DATA),
    "application/json",
  );

  return {
    dispose() {
      fileDisposable.dispose();
    },
  };
}
