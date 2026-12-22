export class LanesError extends Error {
  readonly code: string;
  readonly details?: unknown;
  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.name = "LanesError";
    this.code = code;
    this.details = details;
  }
}
export type Options = {
  cwd: string;
  actor?: string;
  dryRun?: boolean;
  signal?: AbortSignal;
  // How long opening a track waits for the newest base.
  fetchLimitMs?: number;
  onProgress?: (event: { step: string; laneId?: string }) => void;
};
export function checkCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new LanesError("CANCELLED", "Operation cancelled");
}
