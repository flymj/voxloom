/** Operator-supplied proxy endpoint, with no credentials or URL suffix. */
export function validateHttpProxy(value: string, errorCode: string): string {
  try {
    const url = new URL(value);
    if (/[\s\x00-\x1f\x7f]/.test(value) || !["http:", "https:"].includes(url.protocol)
      || !url.hostname || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
      throw new Error();
    }
    return value;
  } catch {
    throw new Error(errorCode);
  }
}
