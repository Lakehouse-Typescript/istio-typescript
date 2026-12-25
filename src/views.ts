import { X509Certificate } from 'node:crypto';
import { isIP } from 'node:net';
import { z } from 'zod';
import type { CompileOptions } from './compiler.js';
import { check } from './registry.js';

const viewSchema = z.strictObject({
  namespace: z.string().min(1).optional(),
  clusterDomain: z.string().min(1).optional(),
  bind: z
    .string()
    .refine((ip) => !!isIP(ip))
    .optional(),
  gateway: z.string().min(1).optional(),
  labels: z.record(z.string(), z.string()).optional(),
  clientDnsName: z
    .string()
    .regex(/^[a-zA-Z0-9.-]+$/)
    .optional(),
});
export type WorkloadView = z.infer<typeof viewSchema>;
export interface AdsServerTls {
  cert: Buffer;
  key: Buffer;
  /** A trust bundle enables mandatory client certificate verification. */
  clientCa?: Buffer;
}
export interface AdsClientTls {
  caCertificates: string;
  serverName?: string;
  clientCertificate?: string;
  privateKey?: string;
}

export function viewOptions(
  options: CompileOptions & { views?: Record<string, WorkloadView>; adsTls?: AdsServerTls },
) {
  const { namespace, clusterDomain, bind, gateway, labels } = options;
  const shared = { namespace, clusterDomain, bind, gateway, labels };
  const views = new Map<string, WorkloadView>();
  if (options.views === undefined) views.set('', structuredClone(shared));
  else {
    const parsed = z.record(z.string().min(1), viewSchema).parse(options.views);
    for (const [name, config] of Object.entries(parsed).sort(([a], [b]) => a.localeCompare(b))) {
      check(!config.clientDnsName || !!options.adsTls?.clientCa, 'clientDnsName requires ADS mutual TLS');
      views.set(name, structuredClone({ ...shared, ...config }));
    }
  }
  check(views.size, 'Configure at least one workload view');
  return views;
}
export function verifyClient(name: string, raw: Buffer | undefined) {
  return (
    !!raw && new X509Certificate(raw).checkHost(name, { subject: 'never', wildcards: false }) !== undefined
  );
}
