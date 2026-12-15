import assert from "node:assert/strict";
import { test } from "bun:test";
import { providerSessionFailure } from "../../src/agents/provider-diagnostics";

test("OpenCode quota and subscription tags distinguish upstream 429s from throttling", () => {
  for (const [tag, providerCategory] of [
    ["provider.rate-limit", "rate_limit"],
    ["provider.quota", "quota"],
    ["provider.chatgpt-limit", "subscription_limit"],
    ["provider.chatgpt-workspace-limit", "subscription_limit"],
    ["provider.unknown", "rate_limit"],
  ]) {
    assert.deepEqual(providerSessionFailure(tag, 429), { providerCategory, providerStatus: 429 }, tag);
  }
});

test("OpenCode classifies statusless stream errors without inventing an HTTP status", () => {
  for (const [tag, providerCategory] of [
    ["provider.content-filter", "content_filter"],
    ["provider.invalid-request", "invalid_request"],
    ["provider.invalid-output", "stream_error"],
  ]) {
    assert.deepEqual(providerSessionFailure(tag), { providerCategory }, tag);
  }
});
