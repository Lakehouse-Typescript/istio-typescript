import { key, type OfKind, type Labels, type AuthorizationRule } from './manifest.js';
import { check, matches } from './registry.js';

type Policy = OfKind<'AuthorizationPolicy'>;
type Expression = Record<string, unknown>;
type Operation = NonNullable<AuthorizationRule['to']>[number]['operation'];
type Source = NonNullable<AuthorizationRule['from']>[number]['source'];

function pattern(value: string) {
  if (value === '*') return { safe_regex: { regex: '.+' } };
  if (value.startsWith('*')) return { suffix: value.slice(1) };
  if (value.endsWith('*')) return { prefix: value.slice(0, -1) };
  return { exact: value };
}
function header(name: string, value: string) {
  return {
    header: {
      name,
      ...(value === '*'
        ? { present_match: true }
        : {
            string_match: {
              ...pattern(value),
              ...((name === ':authority' || name === ':method') && { ignore_case: true }),
            },
          }),
    },
  };
}
function combine(rules: Expression[], mode: 'and_rules' | 'or_rules'): Expression {
  if (!rules.length) return { any: true };
  return rules.length === 1 ? rules[0] : { [mode]: { rules } };
}
function constraint(
  rules: Expression[],
  values: string[] | undefined,
  negative: string[] | undefined,
  make: (s: string) => Expression,
) {
  if (values) rules.push(combine(values.map(make), 'or_rules'));
  if (negative) rules.push({ not_rule: combine(negative.map(make), 'or_rules') });
}
function permission(operation: Operation, rule: AuthorizationRule, tcp: boolean, deny: boolean) {
  const parts: Expression[] = [];
  constraint(parts, operation.ports, operation.notPorts, (v) => ({ destination_port: Number(v) }));
  if (tcp) {
    // Istio treats missing HTTP attributes as matches in DENY rules on TCP ports.
    const http = rule.when?.length || Object.keys(operation).some((k) => k !== 'ports' && k !== 'notPorts');
    if (http && !deny) return;
  } else {
    constraint(parts, operation.methods, operation.notMethods, (v) => header(':method', v));
    constraint(parts, operation.hosts, operation.notHosts, (v) => header(':authority', v));
    constraint(parts, operation.paths, operation.notPaths, (v) => ({ url_path: { path: pattern(v) } }));
    for (const condition of rule.when ?? []) {
      const name = condition.key.slice('request.headers['.length, -1).toLowerCase();
      constraint(parts, condition.values, condition.notValues, (v) => header(name, v));
    }
  }
  return combine(parts, 'and_rules');
}
function identity(matcher: Expression) {
  return {
    custom: {
      name: 'envoy.rbac.principals.mtls_authenticated',
      typed_config: {
        '@type': 'type.googleapis.com/envoy.extensions.rbac.principals.mtls_authenticated.v3.Config',
        san_matcher: { san_type: 'URI', matcher },
      },
    },
  };
}
function principal(source: Source, mutual: boolean) {
  const ids: Expression[] = [];
  const id = (v: string) => identity(v === '*' ? { prefix: 'spiffe://' } : { exact: 'spiffe://' + v });
  const namespace = (v: string) =>
    identity({ safe_regex: { regex: 'spiffe://[^/]+/ns/' + v + '/sa/[^/]+' } });
  for (const [values, negative, make] of [
    [source.principals, source.notPrincipals, id],
    [source.namespaces, source.notNamespaces, namespace],
  ] as const) {
    if (values) ids.push({ or_ids: { ids: values.map(make) } });
    if (negative) ids.push({ not_id: { or_ids: { ids: negative.map(make) } } });
  }
  check(mutual || !ids.length, 'Gateway principal and namespace authorization requires MUTUAL TLS');
  return ids.length ? { and_ids: { ids } } : { any: true };
}
export function authorizationFilters(
  policies: Policy[],
  gateway: OfKind<'Gateway'> | undefined,
  labels: Labels | undefined,
  tcp: boolean,
  mutual: boolean,
) {
  if (!gateway) return [];
  const selected = policies.filter(
    (p) =>
      (p.metadata.namespace === gateway.metadata.namespace || p.metadata.namespace === 'istio-system') &&
      matches(labels ?? gateway.spec.selector ?? {}, p.spec.selector?.matchLabels),
  );
  const filters = [];
  for (const action of ['DENY', 'ALLOW'] as const) {
    const group = selected.filter((p) => p.spec.action === action);
    if (!group.length) continue;
    const enforced: Expression = {},
      shadow: Expression = {};
    const dryRun = (p: Policy) => p.metadata.annotations?.['istio.io/dry-run'] === 'true';
    for (const policy of group) {
      const rules = dryRun(policy) ? shadow : enforced;
      for (const [index, rule] of (policy.spec.rules ?? []).entries()) {
        const destinations = rule.to?.length ? rule.to : [{ operation: {} }];
        const permissions = destinations
          .map(({ operation }) => permission(operation, rule, tcp, action === 'DENY'))
          .filter(Boolean);
        if (!permissions.length) continue;
        const sources = rule.from?.length ? rule.from : [{ source: {} }];
        const principals = sources.map(({ source }) => principal(source, mutual));
        rules[key(policy) + '/' + index] = { permissions, principals };
      }
    }
    const kind = tcp ? 'network' : 'http';
    filters.push({
      name: 'envoy.filters.' + kind + '.rbac',
      typed_config: {
        '@type': 'type.googleapis.com/envoy.extensions.filters.' + kind + '.rbac.v3.RBAC',
        ...(tcp && { stat_prefix: 'istio_' + action.toLowerCase() }),
        // An empty enforced ALLOW set denies all traffic. Omit it for shadow-only policies.
        ...(group.some((p) => !dryRun(p)) && { rules: { action, policies: enforced } }),
        ...(group.some(dryRun) && { shadow_rules: { action, policies: shadow } }),
      },
    });
  }
  return filters;
}
