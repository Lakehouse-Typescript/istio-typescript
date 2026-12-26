import { type HttpRoute, type Match, type Target } from './manifest.js';
import { check, seconds } from './registry.js';

type Resolve = (destination: Target['destination']) => string;
type Fields = Record<string, unknown>;
function stringMatch(m: NonNullable<Match['queryParams']>[string]) {
  return 'regex' in m ? { safe_regex: { regex: m.regex } } : m;
}
function namedMatch(name: string, value: NonNullable<Match['queryParams']>[string], invert = false) {
  if (
    !('exact' in value || 'prefix' in value || 'regex' in value) ||
    ('regex' in value && value.regex === '*')
  )
    return { name, present_match: true };
  return { name, string_match: stringMatch(value), ...(invert && { treat_missing_header_as_empty: true }) };
}
function routeMatch(m: Match) {
  const uri = m.uri ?? { prefix: '/' };
  const headers: Fields[] = [];
  for (const [name, value] of [
    [':method', m.method],
    [':scheme', m.scheme],
    [':authority', m.authority],
  ] as const) {
    if (value) headers.push({ name, string_match: stringMatch(value) });
  }
  for (const [group, invert] of [
    [m.headers, false],
    [m.withoutHeaders, true],
  ] as const) {
    for (const [name, value] of Object.entries(group ?? {})) {
      headers.push({ ...namedMatch(name, value, invert), invert_match: invert });
    }
  }
  const query_parameters = Object.entries(m.queryParams ?? {}).map(([name, value]) =>
    namedMatch(name, value),
  );
  return {
    ...('exact' in uri ? { path: uri.exact } : stringMatch(uri)),
    case_sensitive: !m.ignoreUriCase,
    ...(headers.length && { headers }),
    ...(query_parameters.length && { query_parameters }),
  };
}
function mutations(...layers: HttpRoute['headers'][]) {
  const fields: Fields = {};
  for (const direction of ['request', 'response'] as const) {
    const add = [],
      remove = [];
    for (const layer of layers) {
      const h = layer?.[direction];
      for (const op of ['set', 'add'] as const) {
        for (const [key, value] of Object.entries(h?.[op] ?? {}))
          add.push({
            header: { key, value },
            append_action: op === 'set' ? 'OVERWRITE_IF_EXISTS_OR_ADD' : 'APPEND_IF_EXISTS_OR_ADD',
            keep_empty_value: true,
          });
      }
      remove.push(...(h?.remove ?? []));
    }
    if (add.length) fields[direction + '_headers_to_add'] = add;
    if (remove.length) fields[direction + '_headers_to_remove'] = remove;
  }
  return fields;
}
export function forward(
  targets: (Target & { headers?: HttpRoute['headers'] })[],
  resolve: Resolve,
  tcp = false,
) {
  if (targets.length === 1) return { cluster: resolve(targets[0].destination) };
  const clusters = targets
    .map((t) => ({ name: resolve(t.destination), weight: t.weight ?? 0, ...mutations(t.headers) }))
    .filter((t) => t.weight > 0);
  const total = clusters.reduce((sum, c) => sum + c.weight, 0);
  check(total <= 4294967295, 'Route weights exceed uint32');
  check(total > 0, 'Multi-destination routes require at least one positive weight');
  return { weighted_clusters: { clusters, ...(!tcp && { total_weight: total }) } };
}
function retryPolicy(r: NonNullable<HttpRoute['retries']>) {
  if (!r.attempts) return undefined;
  const codes: number[] = [],
    tokens: string[] = [];
  for (const value of (r.retryOn ?? 'connect-failure,refused-stream,unavailable,cancelled,503').split(',')) {
    const token = value.trim();
    if (/^[1-5]\d\d$/.test(token)) codes.push(Number(token));
    else {
      check(
        [
          '5xx',
          'gateway-error',
          'connect-failure',
          'retriable-4xx',
          'refused-stream',
          'reset',
          'reset-before-request',
          'cancelled',
          'deadline-exceeded',
          'internal',
          'resource-exhausted',
          'unavailable',
          'retriable-status-codes',
        ].includes(token),
        'Unknown retry condition ' + token,
      );
      tokens.push(token);
    }
  }
  if (codes.length) tokens.push('retriable-status-codes');
  return {
    num_retries: r.attempts,
    retry_on: [...new Set(tokens)].join(','),
    retriable_status_codes: codes,
    ...(r.perTryTimeout && { per_try_timeout: seconds(r.perTryTimeout) }),
  };
}
export function httpRoute(r: HttpRoute, m: Match, resolve: Resolve, hash?: Fields): Fields {
  const name = [r.name, m.name].filter(Boolean).join('.');
  const base = {
    ...(name && { name }),
    match: routeMatch(m),
    ...mutations(r.headers, r.route?.length === 1 ? r.route[0].headers : undefined),
  };
  if (r.directResponse) {
    const { status, body } = r.directResponse;
    return {
      ...base,
      direct_response: {
        status,
        ...(body && {
          body: 'string' in body ? { inline_string: body.string } : { inline_bytes: body.bytes },
        }),
      },
    };
  }
  if (r.redirect) {
    const { scheme, port, authority, uri, redirectCode } = r.redirect;
    return {
      ...base,
      redirect: {
        ...(scheme && { scheme_redirect: scheme }),
        ...(port && { port_redirect: port }),
        ...(authority && { host_redirect: authority }),
        ...(uri && { path_redirect: uri }),
        response_code: {
          301: 'MOVED_PERMANENTLY',
          302: 'FOUND',
          303: 'SEE_OTHER',
          307: 'TEMPORARY_REDIRECT',
          308: 'PERMANENT_REDIRECT',
        }[redirectCode ?? 301],
      },
    };
  }
  const rewrite = r.rewrite;
  const mirrors = [...(r.mirrors ?? [])];
  if (r.mirror) mirrors.unshift({ destination: r.mirror, percentage: r.mirrorPercentage });
  const retry = retryPolicy(r.retries ?? { attempts: 2 });
  return {
    ...base,
    route: {
      ...forward(r.route!, resolve),
      ...(hash && { hash_policy: [hash] }),
      timeout: seconds(r.timeout ?? '0s'),
      ...(retry && { retry_policy: retry }),
      ...(rewrite?.uri && { prefix_rewrite: rewrite.uri }),
      ...(rewrite?.authority && { host_rewrite_literal: rewrite.authority }),
      ...(rewrite?.uriRegexRewrite && {
        regex_rewrite: {
          pattern: { regex: rewrite.uriRegexRewrite.match },
          substitution: rewrite.uriRegexRewrite.rewrite,
        },
      }),
      ...(mirrors.length && {
        request_mirror_policies: mirrors
          .filter((p) => p.percentage?.value !== 0)
          .map((p) => ({
            cluster: resolve(p.destination),
            runtime_fraction: {
              default_value: {
                numerator: Math.round((p.percentage?.value ?? 100) * 10000),
                denominator: 'MILLION',
              },
            },
          })),
      }),
    },
  };
}
