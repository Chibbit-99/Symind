type Protocol = 'openai-chat-completions' | 'anthropic-messages';

type ProviderProfile = Readonly<{
  protocol: Protocol;
  baseUrl: string;
  modelId: string;
  operationUrl: string;
}>;

type ProfileResult =
  | { ok: true; profile: ProviderProfile }
  | { ok: false; code: 'invalid-profile' | 'invalid-protocol' | 'invalid-base-url' | 'invalid-model-id' };

const operations: Record<Protocol, string> = {
  'openai-chat-completions': '/chat/completions',
  'anthropic-messages': '/messages',
};
const hostnameSyntax = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const nonPublicSyntax = /(?:^|\.)(?:localhost|local|internal|home\.arpa|onion)$/i;
// Accept literal, unescaped route prefixes. Do not guess how a gateway decodes paths.
const baseSyntax = /^https:\/\/([a-z0-9.-]+)(?::([1-9][0-9]{0,4}))?(\/[A-Za-z0-9._~/-]*)?$/i;

function canonicalBase(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 1024 || raw !== raw.trim()) return null;
  const match = baseSyntax.exec(raw);
  if (!match) return null;
  const [, host, port, path = ''] = match;
  if (!host || host.length > 253 || !hostnameSyntax.test(host) || nonPublicSyntax.test(host)) return null;
  if (port && Number(port) > 65535) return null;
  if (path.includes('//') || path.split('/').some(part => part === '.' || part === '..')) return null;
  try {
    const url = new URL(raw);
    // Do not accept inputs the URL parser rewrites as an IP or a different hostname.
    if (url.hostname !== host.toLowerCase()) return null;
    return url.origin + path.replace(/\/$/, '');
  } catch { return null; }
}

function ownData(input: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(input, key);
  return descriptor && 'value' in descriptor ? descriptor.value : undefined;
}

/**
 * Validate the shape of credential-free provider metadata without any I/O.
 * This is not public-destination verification. A syntactically valid name can
 * resolve privately, and no redirect policy or owner/key binding is enforced.
 * Do not use this result alone to send a request or attach credentials.
 */
export function parseByokProfile(input: unknown): ProfileResult {
  if (!input || typeof input !== 'object') return { ok: false, code: 'invalid-profile' };
  let protocol: unknown;
  let rawBase: unknown;
  let modelId: unknown;
  try {
    const prototype: unknown = Object.getPrototypeOf(input);
    const names = Reflect.ownKeys(input);
    if ((prototype !== Object.prototype && prototype !== null) || names.length !== 3 ||
        !names.every(name => name === 'protocol' || name === 'baseUrl' || name === 'modelId')) {
      return { ok: false, code: 'invalid-profile' };
    }
    protocol = ownData(input, 'protocol');
    rawBase = ownData(input, 'baseUrl');
    modelId = ownData(input, 'modelId');
  } catch { return { ok: false, code: 'invalid-profile' }; }

  if (protocol !== 'openai-chat-completions' && protocol !== 'anthropic-messages') {
    return { ok: false, code: 'invalid-protocol' };
  }
  const baseUrl = canonicalBase(rawBase);
  if (!baseUrl) return { ok: false, code: 'invalid-base-url' };

  // Model identifiers are opaque and case-sensitive; do not rewrite or default them.
  if (typeof modelId !== 'string' || modelId.length < 1 || modelId.length > 200 || /[\s\p{Cc}\p{Cf}]/u.test(modelId)) {
    return { ok: false, code: 'invalid-model-id' };
  }
  return { ok: true, profile: { protocol, baseUrl, modelId, operationUrl: baseUrl + operations[protocol] } };
}
