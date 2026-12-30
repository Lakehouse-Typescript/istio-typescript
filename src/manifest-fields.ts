import { RE2JS } from 're2js';
import { z } from 'zod';

export class MeshError extends Error {
  override name = 'MeshError';
  constructor(readonly diagnostics: string[]) {
    super(diagnostics.join('\n'));
  }
}

export const text = z.string().min(1);
export const dns = text
  .max(253)
  .refine(
    (value) => value.split('.').every((part) => /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/.test(part)),
    'Expected a DNS name',
  );
export const label = dns.refine((v) => !v.includes('.'), 'Expected one DNS label');
export const host = z.union([
  dns,
  z.literal('*'),
  z
    .string()
    .startsWith('*.')
    .refine((v) => dns.safeParse(v.slice(2)).success),
]);
export const labels = z.record(text, z.string());
export const port = z.int().min(1).max(65535);
export const uint = z.int().min(0).max(4294967295);
export const duration = z
  .string()
  .regex(/^\d+(?:\.\d{1,3})?(?:ms|s|m|h)$/)
  .refine((value) => {
    const ms = milliseconds(value);
    return Number.isSafeInteger(ms) && ms <= 315576000000000;
  }, 'Expected a duration with millisecond precision');
export function milliseconds(value: string) {
  const unit = value.match(/[a-z]+$/)?.[0];
  const [whole, fraction = ''] = value.replace(/[a-z]+$/, '').split('.');
  const scale = unit === 'h' ? 3600000 : unit === 'm' ? 60000 : unit === 's' ? 1000 : 1;
  return Number(whole) * scale + (Number(fraction.padEnd(3, '0')) * scale) / 1000;
}
export const regex = text.refine((v) => {
  try {
    RE2JS.compile(v);
    return true;
  } catch {
    return false;
  }
}, 'Expected an RE2 pattern');
const stringMatch = z.union([
  z.strictObject({ exact: z.string() }),
  z.strictObject({ prefix: text }),
  z.strictObject({ regex }),
]);
export const headerName = z.string().regex(/^[a-z0-9!#$%&'*+.^_`|~-]+$/);
const presenceMatch = z.union([stringMatch, z.strictObject({ regex: z.literal('*') }), z.strictObject({})]);
const headerMatches = z.record(headerName, presenceMatch);
const headerValues = z.record(headerName, z.string().regex(/^[^\r\n\0]*$/));
const operations = z.strictObject({
  add: headerValues.optional(),
  set: headerValues.optional(),
  remove: z.array(headerName).optional(),
});
export const headers = z.strictObject({ request: operations.optional(), response: operations.optional() });
export const destination = z.strictObject({
  host: dns,
  subset: label.optional(),
  port: z.strictObject({ number: port }).optional(),
});
export const target = z.strictObject({ destination, weight: z.int().min(0).max(2147483647).optional() });
export const destinations = z.array(target.extend({ headers: headers.optional() })).nonempty();
export const match = z.strictObject({
  name: text.optional(),
  uri: stringMatch.optional(),
  scheme: stringMatch.optional(),
  method: stringMatch.optional(),
  authority: stringMatch.optional(),
  headers: headerMatches.optional(),
  withoutHeaders: headerMatches.optional(),
  queryParams: z.record(text, presenceMatch).optional(),
  ignoreUriCase: z.boolean().optional(),
  port: port.optional(),
  gateways: z.array(text).optional(),
  sourceLabels: labels.optional(),
  sourceNamespace: label.optional(),
});
export const percent = z.strictObject({ value: z.number().min(0).max(100) });
