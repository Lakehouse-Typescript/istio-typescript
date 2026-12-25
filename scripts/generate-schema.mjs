// Extract only the fields we emit or consume. Field numbers and enum values come from Envoy.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import pb from 'protobufjs';

const directory = process.argv[2] ?? '../envoy-typescript/upstream/envoy-v1.40.2/api';
const root = new pb.Root();
const seen = new Set();
function load(path) {
  if (seen.has(path)) return;
  seen.add(path);
  if (pb.common[path]) root.addJSON(pb.common[path].nested);
  if (!path.startsWith('envoy/')) return;
  const { imports } = pb.parse(readFileSync(join(directory, path), 'utf8'), root, { keepCase: true });
  imports?.forEach(load);
}
for (const file of [
  'extensions/transport_sockets/tls/v3/tls',
  'service/discovery/v3/discovery',
  'config/cluster/v3/cluster',
  'config/listener/v3/listener',
  'config/route/v3/route',
  'extensions/filters/network/http_connection_manager/v3/http_connection_manager',
  'extensions/filters/http/router/v3/router',
  'extensions/filters/http/rbac/v3/rbac',
  'extensions/filters/network/rbac/v3/rbac',
  'extensions/rbac/principals/mtls_authenticated/v3/mtls_authenticated',
  'extensions/filters/network/tcp_proxy/v3/tcp_proxy',
]) {
  load('envoy/' + file + '.proto');
}
pb.parse('syntax="proto3"; package google.rpc; message Status { int32 code = 1; string message = 2; }', root);
const fields = {
  DiscoveryRequest: 'version_info node resource_names type_url response_nonce error_detail',
  DiscoveryResponse: 'version_info resources type_url nonce',
  DeltaDiscoveryRequest:
    'node type_url resource_names_subscribe resource_names_unsubscribe initial_resource_versions response_nonce error_detail',
  DeltaDiscoveryResponse: 'system_version_info resources type_url removed_resources nonce',
  Resource: 'name version resource',
  Node: 'id cluster',
  Cluster:
    'name type connect_timeout lb_policy ring_hash_lb_config transport_socket load_assignment eds_cluster_config http2_protocol_options dns_lookup_family circuit_breakers outlier_detection',
  CircuitBreakers: 'thresholds',
  Thresholds: 'max_connections max_pending_requests max_requests max_retries',
  OutlierDetection:
    'consecutive_5xx interval base_ejection_time max_ejection_percent enforcing_consecutive_5xx',
  Http2ProtocolOptions: '',
  EdsClusterConfig: 'eds_config service_name',
  ConfigSource: 'ads resource_api_version',
  AggregatedConfigSource: '',
  ClusterLoadAssignment: 'cluster_name endpoints',
  LocalityLbEndpoints: 'lb_endpoints',
  LbEndpoint: 'endpoint load_balancing_weight',
  Endpoint: 'address',
  Address: 'socket_address',
  SocketAddress: 'address port_value',
  Listener: 'name address filter_chains',
  FilterChain: 'filters transport_socket',
  Filter: 'name typed_config',
  HttpConnectionManager: 'stat_prefix rds http_filters',
  Rds: 'config_source route_config_name',
  HttpFilter: 'name typed_config',
  Router: '',
  RBAC: 'action policies',
  Policy: 'permissions principals',
  Permission: 'and_rules or_rules any header url_path destination_port not_rule',
  Principal: 'and_ids or_ids any custom not_id',
  TypedExtensionConfig: 'name typed_config',
  Config: 'san_matcher',
  PathMatcher: 'path',
  HashPolicy: 'header query_parameter connection_properties',
  Header: 'header_name',
  QueryParameter: 'name',
  ConnectionProperties: 'source_ip',
  RingHashLbConfig: 'minimum_ring_size',
  TcpProxy: 'stat_prefix cluster weighted_clusters',
  RouteConfiguration: 'name virtual_hosts ignore_port_in_host_matching max_direct_response_body_size_bytes',
  VirtualHost: 'name domains routes',
  Route:
    'name match route redirect direct_response request_headers_to_add response_headers_to_add request_headers_to_remove response_headers_to_remove',
  RouteMatch: 'prefix path safe_regex case_sensitive headers query_parameters',
  HeaderMatcher: 'name string_match present_match invert_match treat_missing_header_as_empty',
  QueryParameterMatcher: 'name string_match present_match',
  StringMatcher: 'exact prefix suffix safe_regex ignore_case',
  RegexMatcher: 'regex',
  HeaderValueOption: 'header append_action keep_empty_value',
  HeaderValue: 'key value',
  RouteAction:
    'cluster weighted_clusters prefix_rewrite host_rewrite_literal timeout retry_policy hash_policy request_mirror_policies regex_rewrite',
  RegexMatchAndSubstitute: 'pattern substitution',
  RetryPolicy: 'retry_on num_retries per_try_timeout retriable_status_codes',
  RequestMirrorPolicy: 'cluster runtime_fraction',
  RuntimeFractionalPercent: 'default_value',
  FractionalPercent: 'numerator denominator',
  WeightedCluster: 'clusters total_weight',
  ClusterWeight:
    'name weight request_headers_to_add response_headers_to_add request_headers_to_remove response_headers_to_remove',
  RedirectAction: 'scheme_redirect host_redirect port_redirect path_redirect response_code',
  DirectResponseAction: 'status body',
  DataSource: 'inline_string inline_bytes filename',
  TransportSocket: 'name typed_config',
  UpstreamTlsContext: 'common_tls_context sni',
  DownstreamTlsContext: 'common_tls_context require_client_certificate',
  CommonTlsContext: 'tls_certificates validation_context alpn_protocols',
  TlsCertificate: 'certificate_chain private_key',
  CertificateValidationContext: 'trusted_ca system_root_certs match_typed_subject_alt_names',
  SystemRootCerts: '',
  SubjectAltNameMatcher: 'san_type matcher',
};
const output = new pb.Root();
function extract(type) {
  if (output.lookup(type.fullName)) return;
  const parent = output.define(type.parent.fullName.slice(1));
  if (type instanceof pb.Enum) {
    parent.add(new pb.Enum(type.name, type.values));
    return;
  }
  const target = new pb.Type(type.name);
  parent.add(target);
  let select = fields[type.name];
  if (type.fullName === '.envoy.extensions.filters.http.rbac.v3.RBAC') select = 'rules shadow_rules';
  if (type.fullName === '.envoy.extensions.filters.network.rbac.v3.RBAC')
    select = 'rules shadow_rules stat_prefix';
  if (type.fullName.endsWith('.Permission.Set')) select = 'rules';
  if (type.fullName.endsWith('.Principal.Set')) select = 'ids';
  if (type.fullName.startsWith('.google.')) select = Object.keys(type.fields).join(' ');
  if (type.fullName.includes('.tcp_proxy.') && type.name === 'WeightedCluster') select = 'clusters';
  if (type.fullName.includes('.tcp_proxy.') && type.name === 'ClusterWeight') select = 'name weight';
  if (select === undefined) throw Error(type.fullName);
  for (const key of select.split(' ').filter(Boolean)) {
    const field = type.fields[key];
    if (!field) throw Error(type.fullName + '.' + key);
    const ref = field.resolve().resolvedType;
    if (ref) extract(ref);
    const name = ref?.fullName ?? field.type;
    target.add(
      field.map
        ? new pb.MapField(key, field.id, field.keyType, name)
        : new pb.Field(key, field.id, name, field.repeated ? 'repeated' : undefined),
    );
  }
}
for (const name of [
  'extensions.transport_sockets.tls.v3.DownstreamTlsContext',
  'extensions.transport_sockets.tls.v3.UpstreamTlsContext',
  'service.discovery.v3.DiscoveryRequest',
  'service.discovery.v3.DiscoveryResponse',
  'service.discovery.v3.DeltaDiscoveryRequest',
  'service.discovery.v3.DeltaDiscoveryResponse',
  'config.cluster.v3.Cluster',
  'config.listener.v3.Listener',
  'config.route.v3.RouteConfiguration',
  'extensions.filters.network.http_connection_manager.v3.HttpConnectionManager',
  'extensions.filters.http.router.v3.Router',
  'extensions.filters.http.rbac.v3.RBAC',
  'extensions.filters.network.rbac.v3.RBAC',
  'extensions.rbac.principals.mtls_authenticated.v3.Config',
  'extensions.filters.network.tcp_proxy.v3.TcpProxy',
]) {
  extract(root.lookupType('envoy.' + name));
}
writeFileSync('src/envoy.json', JSON.stringify(output.resolveAll().toJSON()) + '\n');
