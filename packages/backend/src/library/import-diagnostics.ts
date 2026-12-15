import { ProviderFailure, providerFailureDetails } from "../agents/provider-diagnostics";
import { LaunchError } from "../launcher/config";
import { ProviderSetupError } from "../launcher/opencode-service";
import { LegacyTooLarge } from "./legacy";

type Stage = "admission" | "sources" | "provider" | "budget" | "migration" | "provider_cleanup" | "publication" | "complete";
type Field = string | number | boolean;

const defaultReason = {
  admission: "invalid_import_options",
  sources: "source_collection_failed",
  provider: "provider_unavailable",
  budget: "opening_budget_failed",
  migration: "provider_failure",
  provider_cleanup: "provider_cleanup_failed",
  publication: "persistence_failed",
  complete: "completion_failed",
} as const satisfies Record<Stage, string>;

const canonicalUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const storageCodes = new Set(["EACCES", "EPERM", "EROFS", "ENOSPC", "EDQUOT", "EIO", "ENOENT", "ENOTDIR", "EEXIST"]);

export class InvalidMigrationOutput extends ProviderFailure {
  constructor(providerCategory: "invalid_tool_output" | "missing_tool_output") {
    super("Missing or invalid migration briefing", { providerCategory });
  }
}

export function importDiagnostics(
  candidate: string | null, signal: AbortSignal, shutdown: AbortSignal, request: AbortSignal, deadline: AbortSignal,
) {
  // The listener accepts commands on a private socket. The web proxy generates
  // this value rather than forwarding browser input; direct callers may omit it.
  const importId = candidate?.length === 36 && canonicalUUID.test(candidate) ? candidate : crypto.randomUUID();
  const started = performance.now();
  let stage: Stage = "admission";
  let reason: string | undefined;
  let pass = 0;
  let originalFailure: { error: unknown } | undefined;
  let cleanupFailed = false;
  let published = false;

  function record(event: string, fields: Record<string, Field> = {}, level: "log" | "warn" = "log") {
    console[level](`[table-daemon] ${JSON.stringify({
      event: `library.import.${event}`, importId, stage, elapsedMs: Math.round(performance.now() - started), ...fields,
    })}`);
  }

  record("started", { trigger: "library-command" });
  return {
    advance(next: Stage, detail?: string) {
      stage = next;
      reason = detail;
    },
    record,
    beginPass(inputBytes: number, fragmentCount: number) {
      pass++;
      const thisPass = pass;
      const start = performance.now();
      return (outcome: "completed" | "failed" | "cancelled") => {
        record("migration_pass", {
          pass: thisPass, inputBytes, fragmentCount, passElapsedMs: Math.round(performance.now() - start), outcome,
        });
      };
    },
    beforeCleanup(error: unknown) {
      originalFailure = { error };
    },
    onCleanupFailure() {
      cleanupFailed = true;
      if (!originalFailure) {
        stage = "provider_cleanup";
        reason = undefined;
      }
    },
    publish(durabilityConfirmed = true) {
      published = true;
      record("published", { durabilityConfirmed });
    },
    complete() {
      stage = "complete";
      record("completed", { passes: pass });
    },
    fail(caught: unknown) {
      const error = originalFailure ? originalFailure.error : caught;
      const progress = { ...(pass ? { pass } : {}), published, ...(cleanupFailed ? { cleanupFailed } : {}) };
      const tookAbort = signal.aborted && (
        Object.is(error, signal.reason) || (stage === "provider" && error instanceof LaunchError)
      );
      if (tookAbort) {
        const from = (source: AbortSignal) => source.aborted && Object.is(source.reason, signal.reason);
        const cause = from(shutdown) ? "daemon_shutdown" : from(request) ? "request_aborted" :
          from(deadline) ? "daemon_deadline" : "import_aborted";
        record("cancelled", { reason: cause, ...progress }, "warn");
        return;
      }
      const fields: Record<string, Field> = { reason: reason ?? defaultReason[stage], ...progress };
      if (error instanceof LegacyTooLarge) {
        fields.reason = stage === "sources" ? "source_too_large" : "migration_budget_exceeded";
      } else if (stage === "provider" && error instanceof ProviderSetupError) {
        fields.providerCategory = error.providerCategory;
      } else if (stage === "migration" || stage === "provider") {
        const { providerCategory, providerStatus } = providerFailureDetails(error);
        fields.providerCategory = stage === "provider" && !(error instanceof ProviderFailure) && providerCategory === "generation_failed"
          ? "provider_unavailable" : providerCategory;
        if (providerStatus !== undefined) fields.providerStatus = providerStatus;
        if (error instanceof InvalidMigrationOutput) {
          fields.reason = "invalid_model_output";
        } else if (error instanceof DOMException && error.name === "TimeoutError") {
          fields.reason = "provider_timeout";
        } else if (error instanceof ProviderFailure) {
          fields.reason = "provider_failure";
        }
      } else if (stage === "publication" && error instanceof Error && "code" in error &&
        typeof error.code === "string" && storageCodes.has(error.code)) {
        fields.storageCode = error.code;
      }
      record("failed", fields, "warn");
    },
  };
}

export type ImportDiagnostics = ReturnType<typeof importDiagnostics>;
