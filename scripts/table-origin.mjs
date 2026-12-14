// Accept only the canonical origin a browser will send, not a full URL.
/** @param {string} value */
export function parsePublicOrigin(value) {
  try {
    const url = new URL(value);
    if (url.origin === value && url.protocol === "https:" && url.port !== "0" &&
      url.hostname.length <= 253 &&
      /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net$/.test(url.hostname)
    ) return url;
  } catch {
    // The launcher and web server report configuration errors at their boundaries.
  }
}
