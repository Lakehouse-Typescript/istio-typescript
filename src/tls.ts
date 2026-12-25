import { isIP } from 'node:net';
import type { DownstreamTls, TrafficPolicy } from './manifest.js';

const prefix = 'type.googleapis.com/envoy.extensions.transport_sockets.tls.v3.';
function certificate(cert: string, key: string) {
  return { tls_certificates: [{ certificate_chain: { filename: cert }, private_key: { filename: key } }] };
}
function validation(ca?: string, names?: string[]) {
  return {
    validation_context: {
      ...(ca ? { trusted_ca: { filename: ca } } : { system_root_certs: {} }),
      ...(names && {
        match_typed_subject_alt_names: names.map((exact) => ({
          san_type: isIP(exact)
            ? 'IP_ADDRESS'
            : exact.includes('://')
              ? 'URI'
              : exact.includes('@')
                ? 'EMAIL'
                : 'DNS',
          matcher: { exact },
        })),
      }),
    },
  };
}
export function upstreamSocket(tls: TrafficPolicy['tls'], host: string, protocol: string) {
  if (!tls || tls.mode === 'DISABLE') return {};
  const sni = tls.sni ?? host;
  return {
    transport_socket: {
      name: 'envoy.transport_sockets.tls',
      typed_config: {
        '@type': prefix + 'UpstreamTlsContext',
        ...(!isIP(sni) && { sni }),
        common_tls_context: {
          ...validation(tls.caCertificates, tls.subjectAltNames ?? [sni]),
          ...(tls.mode === 'MUTUAL' && certificate(tls.clientCertificate, tls.privateKey)),
          ...(['GRPC', 'HTTP2'].includes(protocol) && { alpn_protocols: ['h2'] }),
        },
      },
    },
  };
}
export function downstreamSocket(tls: DownstreamTls | undefined, tcp: boolean) {
  if (!tls) return {};
  return {
    transport_socket: {
      name: 'envoy.transport_sockets.tls',
      typed_config: {
        '@type': prefix + 'DownstreamTlsContext',
        require_client_certificate: tls.mode === 'MUTUAL',
        common_tls_context: {
          ...certificate(tls.serverCertificate, tls.privateKey),
          ...(tls.mode === 'MUTUAL' && validation(tls.caCertificates, tls.subjectAltNames)),
          ...(!tcp && { alpn_protocols: ['h2', 'http/1.1'] }),
        },
      },
    },
  };
}
