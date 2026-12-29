import { isIP } from 'node:net';
import { RE2JS } from 're2js';
import { isScalar, parseAllDocuments } from 'yaml';
import { z } from 'zod';

export class MeshError extends Error {
  override name = 'MeshError';
  constructor(readonly diagnostics: string[]) {
    super(diagnostics.join('\n'));
  }
}

const text = z.string().min(1);
const dns = text
  .max(253)
  .refine(
    (value) => value.split('.').every((part) => /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/.test(part)),
    'Expected a DNS name',
  );
const label = dns.refine((v) => !v.includes('.'), 'Expected one DNS label');
const host = z.union([
  dns,
  z.literal('*'),
  z
    .string()
    .startsWith('*.')
    .refine((v) => dns.safeParse(v.slice(2)).success),
]);
const labels = z.record(text, z.string());
const port = z.int().min(1).max(65535);
const uint = z.int().min(0).max(4294967295);
const duration = z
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
const regex = text.refine((v) => {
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
const headerName = z.string().regex(/^[a-z0-9!#$%&'*+.^_`|~-]+$/);
const presenceMatch = z.union([stringMatch, z.strictObject({ regex: z.literal('*') }), z.strictObject({})]);
const headerMatches = z.record(headerName, presenceMatch);
const headerValues = z.record(headerName, z.string().regex(/^[^\r\n\0]*$/));
const operations = z.strictObject({
  add: headerValues.optional(),
  set: headerValues.optional(),
  remove: z.array(headerName).optional(),
});
const headers = z.strictObject({ request: operations.optional(), response: operations.optional() });
const destination = z.strictObject({
  host: dns,
  subset: label.optional(),
  port: z.strictObject({ number: port }).optional(),
});
const target = z.strictObject({ destination, weight: z.int().min(0).max(2147483647).optional() });
const destinations = z.array(target.extend({ headers: headers.optional() })).nonempty();
const match = z.strictObject({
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
const percent = z.strictObject({ value: z.number().min(0).max(100) });
const http = z
  .strictObject({
    name: text.optional(),
    match: z.array(match).optional(),
    route: destinations.optional(),
    headers: headers.optional(),
    timeout: duration.optional(),
    retries: z
      .strictObject({ attempts: uint, perTryTimeout: duration.optional(), retryOn: text.optional() })
      .optional(),
    rewrite: z
      .strictObject({
        uri: text.optional(),
        authority: text.optional(),
        uriRegexRewrite: z.strictObject({ match: regex, rewrite: z.string() }).optional(),
      })
      .optional(),
    redirect: z
      .strictObject({
        uri: text.optional(),
        authority: text.optional(),
        port: port.optional(),
        scheme: z.enum(['http', 'https']).optional(),
        redirectCode: z
          .union([z.literal(301), z.literal(302), z.literal(303), z.literal(307), z.literal(308)])
          .optional(),
      })
      .optional(),
    directResponse: z
      .strictObject({
        status: z.int().min(200).max(599),
        body: z
          .union([
            z.strictObject({ string: z.string().refine((s) => Buffer.byteLength(s) <= 1048576) }),
            z.strictObject({ bytes: z.base64().refine((s) => Buffer.from(s, 'base64').length <= 1048576) }),
          ])
          .optional(),
      })
      .optional(),
    mirror: destination.optional(),
    mirrorPercentage: percent.optional(),
    mirrors: z.array(z.strictObject({ destination, percentage: percent.optional() })).optional(),
  })
  .superRefine((r, ctx) => {
    const error = (message: string) => ctx.addIssue({ code: 'custom', message });
    if ([r.route, r.redirect, r.directResponse].filter(Boolean).length !== 1)
      error('Choose exactly one of route, redirect or directResponse');
    if (!r.route && (r.rewrite || r.retries || r.timeout || r.mirror || r.mirrors))
      error('Forwarding options require route');
    if (r.rewrite?.uri && r.rewrite.uriRegexRewrite) error('Choose one URI rewrite');
    if (r.mirrorPercentage && !r.mirror) error('mirrorPercentage requires mirror');
    if (
      r.retries?.perTryTimeout &&
      r.timeout &&
      milliseconds(r.timeout) &&
      milliseconds(r.retries.perTryTimeout) > milliseconds(r.timeout)
    )
      error('perTryTimeout exceeds timeout');
  });
const filename = text.regex(/^[^\0\r\n]+$/);
const peer = { caCertificates: filename.optional(), subjectAltNames: z.array(text).nonempty().optional() };
const upstreamTls = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('DISABLE') }),
  z.strictObject({ mode: z.literal('SIMPLE'), ...peer, sni: dns.optional() }),
  z.strictObject({
    mode: z.literal('MUTUAL'),
    ...peer,
    sni: dns.optional(),
    clientCertificate: filename,
    privateKey: filename,
  }),
]);
const certificate = { serverCertificate: filename, privateKey: filename };
const downstreamTls = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('SIMPLE'), ...certificate }),
  z.strictObject({ mode: z.literal('MUTUAL'), ...certificate, ...peer, caCertificates: filename }),
]);
export type DownstreamTls = z.infer<typeof downstreamTls>;
const consistentHash = z
  .strictObject({
    httpHeaderName: headerName.optional(),
    httpQueryParameterName: text.optional(),
    useSourceIp: z.literal(true).optional(),
    ringHash: z.strictObject({ minimumRingSize: z.int().min(1).max(8388608).optional() }).optional(),
  })
  .refine(
    (h) => [h.httpHeaderName, h.httpQueryParameterName, h.useSourceIp].filter(Boolean).length === 1,
    'Choose exactly one consistent hash key',
  );
const policy = z.strictObject({
  tls: upstreamTls.optional(),
  loadBalancer: z
    .union([
      z.strictObject({ simple: z.enum(['ROUND_ROBIN', 'LEAST_CONN', 'LEAST_REQUEST', 'RANDOM']) }),
      z.strictObject({ consistentHash }),
    ])
    .optional(),
  connectionPool: z
    .strictObject({
      tcp: z
        .strictObject({ connectTimeout: duration.optional(), maxConnections: uint.optional() })
        .optional(),
      http: z
        .strictObject({
          http1MaxPendingRequests: uint.optional(),
          http2MaxRequests: uint.optional(),
          maxRetries: uint.optional(),
        })
        .optional(),
    })
    .optional(),
  outlierDetection: z
    .strictObject({
      consecutive5xxErrors: uint.optional(),
      interval: duration.optional(),
      baseEjectionTime: duration.optional(),
      maxEjectionPercent: uint.max(100).optional(),
    })
    .optional(),
});
const trafficPolicy = policy.extend({
  portLevelSettings: z.array(policy.extend({ port: z.strictObject({ number: port }) })).optional(),
});
const workload = z.strictObject({
  address: text.refine((s) => !!isIP(s) || dns.safeParse(s).success),
  ports: z.record(text, port).optional(),
  labels: labels.optional(),
  weight: uint.optional(),
  serviceAccount: text.optional(),
  locality: text.optional(),
});
const servicePort = z.strictObject({
  number: port,
  name: label,
  protocol: z.enum(['HTTP', 'HTTP2', 'GRPC', 'TCP']),
  targetPort: port.optional(),
});
const meta = z.object({
  name: dns,
  namespace: label.default('default'),
  labels: labels.default({}),
  deletionTimestamp: text.nullish(),
});
const istio = z.object({
  apiVersion: z.enum([
    'networking.istio.io/v1',
    'networking.istio.io/v1beta1',
    'networking.istio.io/v1alpha3',
  ]),
  metadata: meta,
});
const transport = z.enum(['TCP', 'UDP', 'SCTP']).optional();
const core = z.object({ apiVersion: z.literal('v1'), metadata: meta });
const authPattern = text.refine(
  (s) => /^(?:\*[^*]*|[^*]+\*?)$/.test(s) && !/[{}]/.test(s),
  'Expected an exact, prefix, suffix or presence match',
);
const patterns = z.array(authPattern).nonempty().optional();
const portList = z
  .array(text.regex(/^\d+$/).refine((v) => port.safeParse(Number(v)).success))
  .nonempty()
  .optional();
const authOperation = z.strictObject({
  methods: patterns,
  notMethods: patterns,
  hosts: patterns,
  notHosts: patterns,
  paths: patterns,
  notPaths: patterns,
  ports: portList,
  notPorts: portList,
});
const principal = text.refine(
  (s) => s === '*' || /^[^/*:]+\/ns\/[^/*]+\/sa\/[^/*]+$/.test(s),
  'Expected trust-domain/ns/namespace/sa/name or *',
);
const authSource = z.strictObject({
  principals: z.array(principal).nonempty().optional(),
  notPrincipals: z.array(principal).nonempty().optional(),
  namespaces: z.array(label).nonempty().optional(),
  notNamespaces: z.array(label).nonempty().optional(),
});
const authRule = z.strictObject({
  from: z.array(z.strictObject({ source: authSource })).optional(),
  to: z.array(z.strictObject({ operation: authOperation })).optional(),
  when: z
    .array(
      z
        .strictObject({
          key: text.regex(/^request\.headers\[[a-zA-Z0-9_-]+\]$/),
          values: patterns,
          notValues: patterns,
        })
        .refine((c) => !!(c.values || c.notValues), 'Supply values or notValues'),
    )
    .optional(),
});
export type AuthorizationRule = z.infer<typeof authRule>;
const resource = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('AuthorizationPolicy'),
    apiVersion: z.enum(['security.istio.io/v1', 'security.istio.io/v1beta1']),
    metadata: meta.extend({
      annotations: z.object({ 'istio.io/dry-run': z.enum(['true', 'false']).optional() }).optional(),
    }),
    spec: z.strictObject({
      selector: z.strictObject({ matchLabels: labels }).optional(),
      action: z.enum(['DENY', 'ALLOW']).default('ALLOW'),
      rules: z.array(authRule).optional(),
    }),
  }),
  istio.extend({
    kind: z.literal('ServiceEntry'),
    spec: z
      .strictObject({
        hosts: z.array(dns).nonempty(),
        ports: z.array(servicePort).nonempty(),
        resolution: z.enum(['STATIC', 'DNS']),
        location: z.enum(['MESH_INTERNAL', 'MESH_EXTERNAL']).optional(),
        endpoints: z.array(workload).optional(),
        workloadSelector: z.strictObject({ labels }).optional(),
      })
      .refine((s) => !(s.endpoints && s.workloadSelector), 'Choose endpoints or workloadSelector'),
  }),
  istio.extend({ kind: z.literal('WorkloadEntry'), spec: workload }),
  istio.extend({
    kind: z.literal('DestinationRule'),
    spec: z.strictObject({
      host: dns,
      trafficPolicy: trafficPolicy.optional(),
      subsets: z
        .array(
          z.strictObject({ name: label, labels: labels.optional(), trafficPolicy: trafficPolicy.optional() }),
        )
        .optional(),
    }),
  }),
  istio.extend({
    kind: z.literal('VirtualService'),
    spec: z
      .strictObject({
        hosts: z.array(host).nonempty(),
        gateways: z.array(text).optional(),
        http: z.array(http).optional(),
        tcp: z
          .array(
            z.strictObject({
              match: z
                .array(z.strictObject({ port: port.optional(), gateways: z.array(text).optional() }))
                .optional(),
              route: z.array(target).nonempty(),
            }),
          )
          .optional(),
      })
      .refine((s) => !!(s.http?.length || s.tcp?.length), 'Provide HTTP or TCP routes'),
  }),
  istio.extend({
    kind: z.literal('Gateway'),
    spec: z.strictObject({
      selector: labels.optional(),
      servers: z
        .array(
          z
            .strictObject({
              port: servicePort
                .omit({ targetPort: true })
                .extend({ protocol: z.enum(['HTTP', 'HTTP2', 'GRPC', 'TCP', 'HTTPS', 'TLS']) }),
              tls: downstreamTls.optional(),
              hosts: z
                .array(
                  text.refine((v) => {
                    const parts = v.split('/');
                    return (
                      parts.length <= 2 &&
                      (parts.length === 1 ||
                        ['*', '.'].includes(parts[0]) ||
                        label.safeParse(parts[0]).success) &&
                      host.safeParse(parts.at(-1)).success
                    );
                  }, 'Expected a gateway host'),
                )
                .nonempty(),
              bind: text.refine((s) => !!isIP(s)).optional(),
              name: text.optional(),
            })
            .refine(
              (s) => ['HTTPS', 'TLS'].includes(s.port.protocol) === !!s.tls,
              'HTTPS and TLS servers require TLS settings, plaintext servers use HTTP or TCP',
            ),
        )
        .nonempty(),
    }),
  }),
  core.extend({
    kind: z.literal('Service'),
    spec: z.object({
      selector: labels.optional(),
      clusterIP: text.optional(),
      publishNotReadyAddresses: z.boolean().optional(),
      ports: z
        .array(
          z.object({
            name: text.optional(),
            port,
            targetPort: z.union([port, text]).optional(),
            protocol: transport,
            appProtocol: text.optional(),
          }),
        )
        .nonempty(),
    }),
  }),
  core.extend({
    kind: z.literal('Pod'),
    spec: z.object({
      containers: z
        .array(
          z.object({
            ports: z
              .array(
                z.object({
                  name: text.optional(),
                  containerPort: port,
                  protocol: transport,
                }),
              )
              .optional(),
          }),
        )
        .optional(),
    }),
    status: z
      .object({
        podIP: text.refine((s) => !!isIP(s)).optional(),
        phase: text.optional(),
        conditions: z.array(z.object({ type: text, status: text })).optional(),
      })
      .optional(),
  }),
  z
    .object({
      kind: z.literal('EndpointSlice'),
      apiVersion: z.literal('discovery.k8s.io/v1'),
      metadata: meta,
      addressType: z.enum(['IPv4', 'IPv6']),
      ports: z
        .array(
          z.object({
            name: z.string().nullish(),
            port: port.nullish(),
            protocol: transport,
          }),
        )
        .optional(),
      endpoints: z.array(
        z.object({
          addresses: z.array(text.refine((s) => !!isIP(s))).nonempty(),
          conditions: z.object({ ready: z.boolean().nullable().optional() }).optional(),
          targetRef: z.object({ kind: text.optional(), name: text, namespace: text.optional() }).optional(),
        }),
      ),
    })
    .refine(
      (slice) =>
        slice.endpoints.every((e) =>
          e.addresses.every((ip) => isIP(ip) === (slice.addressType === 'IPv4' ? 4 : 6)),
        ),
      'EndpointSlice address family mismatch',
    ),
]);
export type Resource = z.infer<typeof resource>;
export type OfKind<K extends Resource['kind']> = Extract<Resource, { kind: K }>;
export type HttpRoute = z.infer<typeof http>;
export type Match = z.infer<typeof match>;
export type TrafficPolicy = z.infer<typeof trafficPolicy>;
export type Target = z.infer<typeof target>;
export type Labels = Record<string, string>;
export function key(r: Resource) {
  return r.metadata.namespace + '/' + r.metadata.name;
}

// Kubernetes may omit kind and apiVersion on members of a typed collection.
const listKinds = new Map(resource.options.map(({ shape }) => [shape.kind.value + 'List', shape] as const));

export function parseManifests(input: string | readonly unknown[]): Resource[] {
  const errors: string[] = [];
  const resources: Resource[] = [];
  const seen = new Set<string>();
  function add(value: unknown, where: string, depth = 0) {
    if (depth > 32) {
      errors.push(where + ': nested List depth exceeds 32');
      return;
    }
    if (
      value &&
      typeof value === 'object' &&
      'kind' in value &&
      typeof value.kind === 'string' &&
      'items' in value &&
      Array.isArray(value.items)
    ) {
      if (value.kind === 'List') {
        value.items.forEach((item, i) => add(item, where + '.items[' + i + ']', depth + 1));
        return;
      }
      const shape = listKinds.get(value.kind);
      if (shape) {
        const kind = shape.kind.value;
        const apiVersion = 'apiVersion' in value ? value.apiVersion : undefined;
        if (!shape.apiVersion.safeParse(apiVersion).success) {
          errors.push(where + ': invalid apiVersion for ' + value.kind);
          return;
        }
        value.items.forEach((item, i) => {
          const path = where + '.items[' + i + ']';
          if (
            !item ||
            typeof item !== 'object' ||
            Array.isArray(item) ||
            (item.kind !== undefined && item.kind !== kind) ||
            (item.apiVersion !== undefined && item.apiVersion !== apiVersion)
          ) {
            errors.push(path + ': expected ' + apiVersion + ' ' + kind);
            return;
          }
          const member = item.kind && item.apiVersion ? item : { ...item, kind, apiVersion };
          add(member, path, depth + 1);
        });
        return;
      }
    }
    const result = resource.safeParse(value);
    if (!result.success) {
      for (const issue of result.error.issues)
        errors.push(where + ' ' + issue.path.join('.') + ': ' + issue.message);
      return;
    }
    const id = result.data.kind + ' ' + key(result.data);
    if (seen.has(id)) errors.push(where + ': duplicate ' + id);
    seen.add(id);
    resources.push(result.data);
  }
  if (typeof input === 'string') {
    parseAllDocuments(input).forEach((doc, i) => {
      const where = 'document ' + (i + 1);
      if (doc.errors.length || doc.warnings.length) {
        errors.push(...[...doc.errors, ...doc.warnings].map((e) => where + ': ' + e.message));
      } else if (doc.contents !== null) {
        // YAML represents an explicit empty document as a zero-width null scalar.
        const node = doc.contents;
        if (isScalar(node) && node.value === null && node.source === '' && !node.tag && !node.anchor) return;
        try {
          add(doc.toJS({ maxAliasCount: 50 }), where);
        } catch (e) {
          errors.push(where + ': ' + String(e));
        }
      }
    });
  } else input.forEach((item, i) => add(item, 'resource ' + (i + 1)));
  if (errors.length) throw new MeshError(errors);
  return resources;
}

export function isMeshError(error: unknown): error is MeshError {
  return error instanceof MeshError;
}
