import { z } from "zod";
import { TemporaryProviderUnavailable } from "../activation-pause";

const httpFailureStatus = z.number().int().min(400).max(599);
export const providerDiagnostic = z.strictObject({
  providerCategory: z.enum([
    "auth", "content_filter", "generation_failed", "http_error", "invalid_request", "invalid_tool_output",
    "missing_tool_output", "output_limit", "provider_unavailable", "quota", "rate_limit", "stream_error",
    "subscription_limit", "timeout", "transport",
  ]),
  providerStatus: httpFailureStatus.optional(),
});
type ProviderDiagnostic = z.infer<typeof providerDiagnostic>;

/** A fixed local error message plus allowlisted diagnostic metadata, never a provider cause. */
export class ProviderFailure extends Error {
  constructor(message: string, readonly diagnostic: ProviderDiagnostic) {
    super(message);
  }
}

export function providerHttpFailure(status: unknown): ProviderDiagnostic | undefined {
  const parsed = httpFailureStatus.safeParse(status);
  if (!parsed.success) return undefined;
  const providerStatus = parsed.data;
  const providerCategory = providerStatus === 429 ? "rate_limit"
    : providerStatus === 401 || providerStatus === 403 ? "auth"
    : providerStatus === 408 || providerStatus === 504 ? "timeout"
    : providerStatus === 503 ? "provider_unavailable" : "http_error";
  return { providerCategory, providerStatus };
}

// OpenCode 2.5.1 session error tags. Never use the SDK message or response body.
const sessionCategories = new Map<string, ProviderDiagnostic["providerCategory"]>([
  ["provider.auth", "auth"],
  ["provider.budget-limit", "quota"],
  ["provider.chatgpt-limit", "subscription_limit"],
  ["provider.chatgpt-workspace-limit", "subscription_limit"],
  ["provider.content-filter", "content_filter"],
  ["provider.free-limit", "quota"],
  ["provider.go-limit", "quota"],
  ["provider.invalid-output", "stream_error"],
  ["provider.invalid-request", "invalid_request"],
  ["provider.model-budget-limit", "quota"],
  ["provider.quota", "quota"],
  ["provider.rate-limit", "rate_limit"],
  ["provider.timeout", "timeout"],
  ["provider.transport", "transport"],
  ["output-limit", "output_limit"],
]);

export function providerSessionFailure(type: string, status?: number): ProviderDiagnostic | undefined {
  const http = providerHttpFailure(status);
  const category = sessionCategories.get(type);
  if (category) return { ...http, providerCategory: category };
  // `provider.internal` also describes ordinary HTTP errors. Keep that status
  // classification where available, and distinguish statusless stream failures.
  if (type === "provider.internal" && !http) return { providerCategory: "stream_error" };
  return http;
}

export function providerFailureDetails(error: unknown): { providerCategory: string; providerStatus?: number } {
  if (error instanceof ProviderFailure) {
    const parsed = providerDiagnostic.safeParse(error.diagnostic);
    if (parsed.success) return parsed.data;
  }
  if (error instanceof TemporaryProviderUnavailable) {
    return { providerCategory: "provider_unavailable", providerStatus: 503 };
  }
  if (error instanceof DOMException && error.name === "TimeoutError") {
    return { providerCategory: "timeout" };
  }
  return { providerCategory: "generation_failed" };
}
