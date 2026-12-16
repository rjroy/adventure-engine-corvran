export const temporaryProviderPause = "The provider is temporarily unavailable (503). Try Resume later.";

/** A confirmed terminal provider HTTP 503, not the Table's own time limit. */
export class TemporaryProviderUnavailable extends Error {
  constructor() {
    super(temporaryProviderPause);
  }
}
