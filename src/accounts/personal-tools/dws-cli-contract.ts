/** Native selector baseline. Business commands still require their own schema and grants. */
export function dwsCliContract(version: string | null | undefined): "organization" | "account" | undefined {
  const release=/^(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:\.\d{1,6})?$/.exec(version ?? "");
  if(!release || release[0]!==version)return undefined;
  const [,major,minor,patch]=release.map(Number);
  if(major!>1 || major===1 && (minor!>0 || patch!>=58))return "account";
  if(major===1 && patch!>=52)return "organization";
  return undefined;
}
