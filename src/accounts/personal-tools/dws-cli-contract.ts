/** Native selector baseline. Business commands and login still require their own capability probes, schema and grants. */
const DWS_VERSION_RE = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:\.\d{1,6})?(?:-[0-9A-Za-z.-]{1,64})?(?:\+[0-9A-Za-z.-]{1,64})?$/;

export function dwsCliContract(version: string | null | undefined): "organization" | "account" | undefined {
  const release = DWS_VERSION_RE.exec(version ?? "");
  if (!release || release[0] !== version) return undefined;
  const major = Number(release[1]);
  const minor = Number(release[2]);
  const patch = Number(release[3]);
  if (major > 1 || (major === 1 && (minor > 0 || patch >= 58))) return "account";
  return "organization";
}
