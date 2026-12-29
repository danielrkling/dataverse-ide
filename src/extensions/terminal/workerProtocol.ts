export type TerminalWorkerInit = {
  type: "init";
  mirrorRoot: FileSystemDirectoryHandle;
  writable: boolean;
  commandNames: string[];
};

export type TerminalWorkerExec = {
  type: "exec";
  requestId: number;
  command: string;
};

export type TerminalWorkerCancel = {
  type: "cancel";
  requestId: number;
};

export type TerminalWorkerNestedExec = {
  type: "nestedExec";
  requestId: number;
  command: string;
  options?: { cwd?: string; env?: Record<string, string> };
};

export type TerminalWorkerSetDimensions = {
  type: "setDimensions";
  columns: number;
  rows: number;
};

export type TerminalWorkerPathChanges = {
  type: "pathChanges";
  added: string[];
  deleted: string[];
};

export type TerminalWorkerFsCall = {
  type: "fsCall";
  requestId: number;
  method: string;
  args: unknown[];
};

export type TerminalWorkerCommandResult = {
  type: "commandResult";
  requestId: number;
  result?: unknown;
  error?: SerializedError;
};

export type SerializedError = {
  name?: string;
  message: string;
  code?: string;
  errno?: number;
  syscall?: string;
  path?: string;
};

export type TerminalWorkerIncoming =
  | TerminalWorkerInit
  | TerminalWorkerExec
  | TerminalWorkerCancel
  | TerminalWorkerNestedExec
  | TerminalWorkerSetDimensions
  | TerminalWorkerPathChanges
  | TerminalWorkerFsCall
  | TerminalWorkerCommandResult;

export type TerminalWorkerOutgoing =
  | { type: "ready" }
  | {
      type: "execResult";
      requestId: number;
      result: {
        stdout: string;
        stderr: string;
        exitCode?: number;
        cwd: string;
        env: Record<string, string>;
      };
    }
  | { type: "nestedExecResult"; requestId: number; result?: unknown; error?: SerializedError }
  | {
      type: "runCommand";
      requestId: number;
      name: string;
      args: string[];
      cwd: string;
      env: Record<string, string>;
    }
  | { type: "fsResult"; requestId: number; result?: unknown; error?: SerializedError }
  | { type: "execError"; requestId: number; error: SerializedError };

export function serializeError(error: unknown): SerializedError {
  if (error instanceof Error) {
    const extra = error as Error & {
      code?: string;
      errno?: number;
      syscall?: string;
      path?: string;
    };

    return {
      name: error.name,
      message: error.message,
      code: extra.code,
      errno: extra.errno,
      syscall: extra.syscall,
      path: extra.path,
    };
  }

  return { message: String(error) };
}

export function deserializeError(input: SerializedError): Error {
  const error = new Error(input.message) as Error & {
    code?: string;
    errno?: number;
    syscall?: string;
    path?: string;
  };

  if (input.name != null) {
    error.name = input.name;
  }

  if (input.code != null) error.code = input.code;
  if (input.errno != null) error.errno = input.errno;
  if (input.syscall != null) error.syscall = input.syscall;
  if (input.path != null) error.path = input.path;

  return error;
}
