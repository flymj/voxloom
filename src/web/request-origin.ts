/** Check the listener origin, falling back to the request host for non-loopback listeners. */
export function originAllowed(request: Request, origin: string, loopback: boolean): boolean {
  const requestOrigin = request.headers.get("origin");
  if (requestOrigin === null) return false;
  if (requestOrigin === origin) return true;
  if (loopback) return false;
  const host = request.headers.get("host");
  if (host === null || host === "") return false;
  try {
    return new URL(requestOrigin).host === host;
  } catch {
    return false;
  }
}
