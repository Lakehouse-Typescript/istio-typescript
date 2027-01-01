import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { check } from './registry.js';

const collections = {
  Service: ['api/v1', 'services'],
  Pod: ['api/v1', 'pods'],
  EndpointSlice: ['apis/discovery.k8s.io/v1', 'endpointslices'],
  ServiceEntry: ['apis/networking.istio.io/v1', 'serviceentries'],
  WorkloadEntry: ['apis/networking.istio.io/v1', 'workloadentries'],
  VirtualService: ['apis/networking.istio.io/v1', 'virtualservices'],
  Gateway: ['apis/networking.istio.io/v1', 'gateways'],
  AuthorizationPolicy: ['apis/security.istio.io/v1', 'authorizationpolicies'],
  DestinationRule: ['apis/networking.istio.io/v1', 'destinationrules'],
} as const;
type Kind = keyof typeof collections;
export interface KubernetesOptions {
  url: string;
  namespace?: string;
  kinds?: readonly Kind[];
  fetch?: typeof fetch;
  signal?: AbortSignal;
  /** Maximum time to collect related watch events. Set zero for synchronous delivery. */
  batchMs?: number;
  onError?: (error: unknown) => void;
}
interface Item {
  metadata: { name: string; resourceVersion: string; namespace?: string };
}
interface List {
  metadata: { resourceVersion: string; continue?: string };
  items: Item[];
}
interface State {
  kind: Kind;
  url: URL;
  items: Map<string, Item>;
  revision: string;
}

function equivalent(a: Item | undefined, b: Item) {
  if (!a) return false;
  // API bookkeeping advances the watch cursor but has no effect on proxy resources.
  function projection(item: Item) {
    const { metadata, ...value } = item;
    const {
      resourceVersion: _revision,
      managedFields: _managed,
      ...metadataFields
    } = metadata as Item['metadata'] & { managedFields?: unknown };
    return { ...value, metadata: metadataFields };
  }
  return isDeepStrictEqual(projection(a), projection(b));
}
function normalize(kind: Kind, item: Item) {
  check(item?.metadata?.name, 'Missing ' + kind + ' metadata.name');
  const [group] = collections[kind];
  return { ...item, kind, apiVersion: group.slice(group.indexOf('/') + 1) };
}

async function* lines(stream: ReadableStream<Uint8Array>, signal: AbortSignal) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const cancel = () => {
    void reader.cancel(signal.reason).catch(() => {});
  };
  signal.addEventListener('abort', cancel, { once: true });
  let pending = '';
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      // Scan each chunk once, even for events split across many reads.
      const text = decoder.decode(value, { stream: !done });
      let start = 0;
      for (let end = text.indexOf('\n'); end !== -1; end = text.indexOf('\n', start)) {
        check(pending.length + end - start < 16777216, 'Watch event exceeds 16 MiB');
        const line = pending + text.slice(start, end);
        pending = '';
        start = end + 1;
        if (line.trim()) yield line;
      }
      pending += text.slice(start);
      check(pending.length < 16777216, 'Watch event exceeds 16 MiB');
      if (done) break;
    }
    if (pending.trim()) yield pending;
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

/** List each collection before starting its watch. Relist only the expired collection. */
export async function watchKubernetes(options: KubernetesOptions, apply: (items: unknown[]) => void) {
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  const request = options.fetch ?? fetch;
  const batchMs = options.batchMs ?? 20;
  check(Number.isInteger(batchMs) && batchMs >= 0 && batchMs <= 60000, 'Invalid watch batchMs');
  let timer: NodeJS.Timeout | undefined;
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  function schedule() {
    if (signal.aborted || timer) return;
    if (!batchMs) return publish();
    timer = setTimeout(() => {
      timer = undefined;
      publish();
    }, batchMs);
  }
  const namespace = options.namespace ?? 'default';
  check(/^[a-z0-9][-a-z0-9]*$/.test(namespace), 'Expected a namespace name');
  const kinds = options.kinds ?? (Object.keys(collections) as Kind[]);
  check(kinds.length && new Set(kinds).size === kinds.length, 'Choose distinct Kubernetes collections');
  const states: State[] = kinds.map((kind) => {
    const [group, plural] = collections[kind];
    const url = new URL(options.url);
    url.pathname = url.pathname.replace(/\/$/, '') + '/' + group + '/namespaces/' + namespace + '/' + plural;
    return { kind, url, items: new Map(), revision: '' };
  });
  const snapshot = () => states.flatMap((s) => [...s.items.values()]);
  const report = (err: unknown) => {
    if (!signal.aborted) options.onError?.(err);
  };
  async function list(s: State) {
    const url = new URL(s.url);
    url.searchParams.set('limit', '500');
    const items = new Map<string, Item>();
    let revision = '';
    do {
      const response = await request(url, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
        redirect: 'error',
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw Error('List ' + s.kind + ': HTTP ' + response.status);
      }
      const page = (await response.json()) as List;
      check(page.metadata?.resourceVersion && Array.isArray(page.items), 'Invalid ' + s.kind + ' list');
      check(
        !revision || revision === page.metadata.resourceVersion,
        'Inconsistent list revision for ' + s.kind,
      );
      revision = page.metadata.resourceVersion;
      for (const item of page.items) {
        const value = normalize(s.kind, item);
        items.set(value.metadata.name, value);
      }
      if (!page.metadata.continue) break;
      url.searchParams.set('continue', page.metadata.continue);
    } while (true);
    const changed =
      items.size !== s.items.size || [...items].some(([name, item]) => !equivalent(s.items.get(name), item));
    s.items = items;
    s.revision = revision;
    return changed;
  }
  async function watch(s: State) {
    const url = new URL(s.url);
    url.searchParams.set('watch', 'true');
    url.searchParams.set('resourceVersion', s.revision);
    url.searchParams.set('allowWatchBookmarks', 'true');
    url.searchParams.set('timeoutSeconds', '300');
    const watchSignal = AbortSignal.any([signal, AbortSignal.timeout(330000)]);
    const response = await request(url, {
      signal: watchSignal,
      redirect: 'error',
    });
    if (!response.ok || !response.body) {
      void response.body?.cancel().catch(() => {});
      if (response.status === 410) return 'expired';
      throw Error('Watch ' + s.kind + ': HTTP ' + response.status);
    }
    for await (const line of lines(response.body, watchSignal)) {
      watchSignal.throwIfAborted();
      const { type, object } = JSON.parse(line);
      if (type === 'ERROR' && object?.code === 410) return 'expired';
      check(
        ['ADDED', 'MODIFIED', 'DELETED', 'BOOKMARK'].includes(type) && object?.metadata?.resourceVersion,
        'Invalid ' + s.kind + ' watch event: ' + type,
      );
      if (type !== 'BOOKMARK') {
        const item = normalize(s.kind, object);
        const name = item.metadata.name;
        if (type === 'DELETED') {
          if (s.items.delete(name)) schedule();
        } else {
          const changed = !equivalent(s.items.get(name), item);
          s.items.set(name, item);
          if (changed) schedule();
        }
      }
      s.revision = object.metadata.resourceVersion;
    }
    return 'ended';
  }
  function publish() {
    if (signal.aborted) return;
    try {
      apply(snapshot());
    } catch (error) {
      report(error);
    }
  }
  async function observe(s: State) {
    let backoff = 100,
      expired = false;
    while (!signal.aborted) {
      try {
        if (expired) {
          if (await list(s)) {
            clearTimeout(timer);
            timer = undefined;
            publish();
          }
          expired = false;
        }
        expired = (await watch(s)) === 'expired';
        backoff = 100;
      } catch (error) {
        report(error);
        backoff = Math.min(backoff * 2, 10000);
      }
      await delay(backoff, undefined, { signal }).catch(() => {});
    }
  }
  try {
    await Promise.all(states.map(list));
    signal.throwIfAborted();
    apply(snapshot());
  } catch (error) {
    controller.abort();
    throw error;
  }
  const done = Promise.all(states.map(observe));
  return {
    async close() {
      controller.abort();
      await done;
    },
  };
}

export type { Kind as ResourceKind };
