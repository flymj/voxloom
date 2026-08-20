const CJK = /^\p{Script=Han}+$/u;
const TOKEN = /\p{Script=Han}+|[\p{L}\p{N}_]+/gu;
const CAMEL_PART = /[A-Z]+(?=[A-Z][a-z]|\d|$)|[A-Z]?[a-z]+|\d+/g;

function addIdentifierTerms(value: string, terms: Set<string>): void {
  const normalized = value.toLowerCase();
  if (normalized !== "") terms.add(normalized);
  for (const underscorePart of value.split("_")) {
    if (underscorePart === "") continue;
    terms.add(underscorePart.toLowerCase());
    for (const part of underscorePart.match(CAMEL_PART) ?? []) {
      terms.add(part.toLowerCase());
    }
  }
}

export function tokenize(input: string): string[] {
  const terms = new Set<string>();
  const normalized = input.normalize("NFKC");
  for (const match of normalized.matchAll(TOKEN)) {
    const token = match[0];
    if (CJK.test(token)) {
      const characters = [...token];
      for (const character of characters) terms.add(character);
      for (let index = 0; index + 1 < characters.length; index += 1) {
        terms.add(`${characters[index]}${characters[index + 1]}`);
      }
    } else {
      addIdentifierTerms(token, terms);
    }
  }
  return [...terms].filter((term) => term !== "").sort();
}
