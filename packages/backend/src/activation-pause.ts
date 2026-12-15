export const temporaryProviderPause = "The provider is temporarily unavailable (503). Try Resume later.";

/** Only raised after a native role reports a confirmed, terminal provider 503. */
export class TemporaryProviderUnavailable extends Error {
  constructor() {
    super(temporaryProviderPause);
  }
}

/** A viable generation cannot fit in the exchange's remaining tokens. */
export class ExchangeTokenBudgetExhausted extends Error {}
