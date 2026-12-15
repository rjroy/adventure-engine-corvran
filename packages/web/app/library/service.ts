import { LibraryCommandSchema, LibraryIndexSchema, libraryWriteTimeoutMs, type LibraryCommand } from "@corvran/shared";

type Schema<T> = { parse(value: unknown): T };

export class LibraryRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function read<T>(response: Response, schema: Schema<T>, fallback: string): Promise<T> {
  if (!response.ok) {
    const value: unknown = await response.json().catch(() => undefined);
    const message = value && typeof value === "object" && "error" in value && typeof value.error === "string"
      ? value.error
      : fallback;
    throw new LibraryRequestError(message, response.status);
  }
  return schema.parse(await response.json());
}

export async function readLibrary(signal: AbortSignal) {
  const response = await fetch("/api/library", { signal, cache: "no-store" });
  return read(response, LibraryIndexSchema, "The library could not be loaded.");
}

export async function changeLibrary<T>(command: LibraryCommand, schema: Schema<T>, signal: AbortSignal) {
  const deadlines = command.kind === "import" ? libraryWriteTimeoutMs.import : libraryWriteTimeoutMs.ordinary;
  const timeout = AbortSignal.timeout(deadlines.browser);
  // Parse before sending so a malformed form never starts a mutation.
  const body = JSON.stringify(LibraryCommandSchema.parse(command));
  try {
    const response = await fetch("/api/library", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      signal: AbortSignal.any([signal, timeout]),
    });
    return await read(response, schema, "The library could not confirm that request.");
  } catch (error) {
    if (timeout.aborted) {
      throw new LibraryRequestError("The library took too long to confirm. Check the library before trying again.", 408);
    }
    throw error;
  }
}

export function artUrl(id: string, version: string) {
  return `/api/library?${new URLSearchParams({ art: id, version })}`;
}
