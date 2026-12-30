/*
 * npm tarball integrity helpers.
 *
 * Supports Subresource Integrity strings from registry dist.integrity
 * (`sha512-...`, `sha256-...`, `sha1-...`) and falls back to the legacy hex
 * `dist.shasum` SHA-1 digest.
 */

export type TarballIntegrity = {
  integrity?: string;
  shasum?: string;
};

const SUBTLE_ALGORITHMS: Record<string, string> = {
  sha512: "SHA-512",
  sha384: "SHA-384",
  sha256: "SHA-256",
  sha1: "SHA-1",
};

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";

  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }

  return btoa(binary);
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";

  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }

  return hex;
}

async function digestBytes(bytes: Uint8Array, algorithm: string): Promise<Uint8Array> {
  const subtle = globalThis.crypto?.subtle;

  if (subtle == null) {
    throw new Error("Tarball integrity verification requires Web Crypto.");
  }

  const copy = bytes.slice().buffer;
  const digest = await subtle.digest(algorithm, copy);

  return new Uint8Array(digest);
}

export async function verifyTarballIntegrity(
  bytes: Uint8Array,
  expected: TarballIntegrity,
): Promise<void> {
  if (expected.integrity != null && expected.integrity.trim().length > 0) {
    const tokens = expected.integrity.trim().split(/\s+/);
    let checked = 0;
    let lastMismatch = false;

    for (const token of tokens) {
      const dash = token.indexOf("-");

      if (dash <= 0) {
        continue;
      }

      const algorithmName = token.slice(0, dash).toLowerCase();
      const algorithm = SUBTLE_ALGORITHMS[algorithmName];

      if (algorithm == null) {
        continue;
      }

      const expectedDigest = token.slice(dash + 1);
      const actual = bytesToBase64(await digestBytes(bytes, algorithm));
      checked += 1;

      if (actual === expectedDigest) {
        return;
      }

      lastMismatch = true;
    }

    if (checked > 0 && lastMismatch) {
      throw new Error(`Tarball integrity check failed (expected ${expected.integrity}).`);
    }
  }

  if (expected.shasum != null && expected.shasum.trim().length > 0) {
    const actual = bytesToHex(await digestBytes(bytes, "SHA-1"));
    const expectedHex = expected.shasum.trim().toLowerCase();

    if (actual !== expectedHex) {
      throw new Error(`Tarball shasum mismatch (expected ${expectedHex}, got ${actual}).`);
    }
  }
}

export function isTarballIntegrityError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message.startsWith("Tarball integrity check failed") ||
      error.message.startsWith("Tarball shasum mismatch"))
  );
}
