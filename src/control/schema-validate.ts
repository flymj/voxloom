/**
 * A validator for the JSON-schema subset the control catalog's `inputSchema`s use (type incl. type unions with null, enum, const-free,
 * min/maxLength, pattern, minimum/maximum, min/maxItems, items, properties, required, additionalProperties). It is what `invoke` runs
 * a model's arguments through before they reach the same port path as a first-class call. The first error is returned, bounded, and
 * never contains a value: only a path and a rule.
 */
type Schema = Record<string, unknown>;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (Number.isInteger(value)) return "integer";
  return typeof value;
}
const matchesType = (value: unknown, expected: string): boolean =>
  expected === "number" ? typeof value === "number" && Number.isFinite(value) : typeOf(value) === expected;

function check(value: unknown, schema: Schema, path: string, depth: number): string | null {
  if (depth > 12) return `${path}: nested too deeply`;
  const type = schema.type;
  if (typeof type === "string" || Array.isArray(type)) {
    const allowed = (Array.isArray(type) ? type : [type]).filter((item): item is string => typeof item === "string");
    if (!allowed.some(item => matchesType(value, item))) return `${path}: must be ${allowed.join(" or ")}`;
  }
  if (Array.isArray(schema.enum) && !schema.enum.some(item => item === value)) return `${path}: must be one of ${schema.enum.map(item => JSON.stringify(item)).join(", ").slice(0, 200)}`;
  if (typeof value === "string") {
    const chars = Array.from(value).length;
    if (typeof schema.minLength === "number" && chars < schema.minLength) return `${path}: must be at least ${schema.minLength} characters`;
    if (typeof schema.maxLength === "number" && chars > schema.maxLength) return `${path}: must be at most ${schema.maxLength} characters`;
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern, "u").test(value)) return `${path}: has the wrong format`;
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) return `${path}: must be at least ${schema.minimum}`;
    if (typeof schema.maximum === "number" && value > schema.maximum) return `${path}: must be at most ${schema.maximum}`;
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) return `${path}: must have at least ${schema.minItems} items`;
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) return `${path}: must have at most ${schema.maxItems} items`;
    if (isRecord(schema.items)) {
      for (let index = 0; index < value.length; index += 1) {
        const failed = check(value[index], schema.items, `${path}[${index}]`, depth + 1);
        if (failed !== null) return failed;
      }
    }
  }
  if (isRecord(value)) {
    const properties = isRecord(schema.properties) ? schema.properties : {};
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) if (typeof key === "string" && !Object.hasOwn(value, key)) return `${path === "args" ? "" : `${path}.`}${key}: is required`;
    }
    for (const [key, inner] of Object.entries(value)) {
      const rule = Object.hasOwn(properties, key) ? properties[key] : undefined;
      if (rule === undefined) {
        if (schema.additionalProperties === false) return `${path}.${key.slice(0, 64)}: is not a known argument`;
        continue;
      }
      if (isRecord(rule)) {
        const failed = check(inner, rule, `${path}.${key}`, depth + 1);
        if (failed !== null) return failed;
      }
    }
  }
  return null;
}

/** The first problem with `args` against a catalog input schema, or null when it conforms. */
export function validateAgainstSchema(args: unknown, schema: Schema): string | null {
  const failed = check(args, schema, "args", 0);
  return failed === null ? null : failed.slice(0, 300);
}
