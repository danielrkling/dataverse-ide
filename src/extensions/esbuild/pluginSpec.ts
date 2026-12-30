/*
 * Declarative plugin references supported in esbuild.config.json.
 *
 * A string is shorthand for `{ from: "..." }`. `from` resolves through the
 * workspace package resolver or as a workspace-relative path (relative to the
 * config file's directory). `options` is passed to an exported plugin factory
 * or unplugin `.esbuild(options)` adapter.
 */
export type EsbuildPluginSpec =
  | string
  | {
      from: string;
      options?: unknown;
    };

export function pluginSpecFrom(spec: EsbuildPluginSpec): string {
  return typeof spec === "string" ? spec : spec.from;
}

export function pluginSpecOptions(spec: EsbuildPluginSpec): unknown {
  return typeof spec === "string" ? undefined : spec.options;
}
