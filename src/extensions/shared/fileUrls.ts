type RegisterFileUrl = (path: string, url: string, mimeType?: string) => { dispose(): void };

/*
 * `registerFileUrl` throws when the same extension-relative path is
 * registered twice. Extension manifests are registered twice by design:
 * placeholder manifests before the workbench starts (so the Extensions view
 * can list them), then the real manifest when the extension activates. The
 * icon and README paths are identical in both, so the second registration
 * must be a no-op rather than an activation failure.
 */
const registered = new Set<string>();

export function registerFileUrlOnce(
  registerFileUrl: RegisterFileUrl,
  path: string,
  url: string,
  mimeType?: string,
): void {
  const key = `${path}\u0000${url}\u0000${mimeType ?? ""}`;

  if (registered.has(key)) {
    return;
  }

  registered.add(key);

  try {
    registerFileUrl(path, url, mimeType);
  } catch (error) {
    /*
     * The registry is global even though each `registerFileUrl` belongs to
     * one manifest registration. If another registration already claimed the
     * path, keep that entry; the path resolves to the same asset.
     */
    if (!(error instanceof Error) || !/already exists/i.test(error.message)) {
      registered.delete(key);
      throw error;
    }
  }
}
