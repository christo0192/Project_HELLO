/**
 * A tiny, dependency-free JSON Schema subset validator for contract fixtures:
 * type (object, array, string, integer, number, boolean), properties, required,
 * enum, format uuid, items, allOf, oneOf (as "at least one", see the fixture's
 * note), and local `$ref` (`#/components/<Name>`). Unknown properties are allowed,
 * as in Ashby's schemas. Returns a list of problems; empty means valid.
 */

export type Schema = Record<string, unknown> | null;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function typeOk(type: string, value: unknown): boolean {
  switch (type) {
    case 'object': return typeof value === 'object' && value !== null && !Array.isArray(value);
    case 'array': return Array.isArray(value);
    case 'string': return typeof value === 'string';
    case 'integer': return typeof value === 'number' && Number.isInteger(value);
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'boolean': return typeof value === 'boolean';
    default: return false;
  }
}

export function validateSchema(root: Record<string, unknown>, schema: Schema, value: unknown, path = '$'): string[] {
  if (schema === null) return [];
  if (typeof schema.$ref === 'string') {
    const name = schema.$ref.replace(/^#\/components\//, '');
    const target = (root.components as Record<string, Schema>)[name];
    if (!target) return [`${path}: unknown $ref ${schema.$ref}`];
    return validateSchema(root, target, value, path);
  }
  const problems: string[] = [];
  if (Array.isArray(schema.allOf)) {
    for (const part of schema.allOf as Schema[]) problems.push(...validateSchema(root, part, value, path));
  }
  if (Array.isArray(schema.oneOf)) {
    const branches = (schema.oneOf as Schema[]).map((s) => validateSchema(root, s, value, path));
    if (!branches.some((b) => b.length === 0)) problems.push(`${path}: matches no oneOf branch (${branches.map((b) => b[0]).join(' | ')})`);
  }
  if (typeof schema.type === 'string' && !typeOk(schema.type, value)) {
    return [...problems, `${path}: expected ${schema.type}`];
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) problems.push(`${path}: not in enum`);
  if (schema.format === 'uuid' && (typeof value !== 'string' || !UUID_RE.test(value))) problems.push(`${path}: not a uuid`);
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    for (const key of (schema.required as string[] | undefined) ?? []) {
      if (!(key in obj)) problems.push(`${path}.${key}: required`);
    }
    const props = (schema.properties as Record<string, Schema> | undefined) ?? {};
    for (const [key, sub] of Object.entries(props)) {
      if (key in obj) problems.push(...validateSchema(root, sub, obj[key], `${path}.${key}`));
    }
  }
  if (Array.isArray(value) && schema.items) {
    value.forEach((item, i) => problems.push(...validateSchema(root, schema.items as Schema, item, `${path}[${i}]`)));
  }
  return problems;
}
