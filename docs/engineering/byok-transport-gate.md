# BYOK transport gate

**Keep BYOK disabled until a transport passes this gate.** The [profile parser](../../apps/worker/src/byok-profile.ts) and [text codec](../../apps/worker/src/byok-text-protocol.ts) have [offline profile tests](../../test/byok-profile.test.ts) and [synthetic text tests](../../test/byok-text-protocol.test.ts). They are dormant. They verify syntax and a small non-streamed text subset, not public reachability, live provider compatibility, or safe credential delivery. See [PLAN.md](../../PLAN.md) for consent, age, provider eligibility and the local-first architecture.

## Offline protocol check

From a source checkout, run `node scripts/byok-offline-check.mjs` with Node 24 or later. It takes no arguments, reads no API keys, and will not contact a provider. It runs the actual profile parser, request encoder, and bounded response decoder against bundled in-memory fixtures for OpenAI Chat Completions and Anthropic Messages. The report contains fixed outcomes for supported text, unsupported tool replies, output limits, rejected response headers, and synthetic HTTP status codes. It prints no fixture endpoints, models, messages, or raw failures.

A passing report covers the narrow non-streamed text subset only. It does not check a real model, live endpoint, connection or billing, free-tier eligibility, or the transport gate below.

## Free preset review

Checked provider documents on 8 December 2026. No preset is approved for
Symind's general audience, which can include high-school students.

- **GroqCloud:** The [Services Agreement](https://console.groq.com/docs/legal/services-agreement)
  requires people accessing or using its cloud service to be 18 or older.
  Its customer-app provisions put compliance for minor-facing apps on the
  customer; they do not establish eligibility for a student-owned key.
  [Groq's data guide](https://console.groq.com/docs/your-data) describes
  retention exceptions for reliability and abuse investigations even for inference.
- **OpenRouter:** The [Terms of Service](https://openrouter.ai/terms) require
  users to be 18 or older. Its [privacy policy](https://openrouter.ai/privacy)
  distinguishes OpenRouter's own no-training policy from upstream model
  providers' separate retention and training practices.

A free quota is not clearance to use a provider. Before approving any preset,
verify the intended audience, the exact model and route in the intended region,
processing and retention terms, and the free limits. Do not send learner data,
enable either preset, or fall back to paid inference. Keep the no-AI path
usable; the custom OpenAI- and Anthropic-compatible wire checks are synthetic only.

## Required before sending anything

1. **Bind the credential to one approved operation.** A server-controlled profile revision names the exact canonical HTTPS origin (including effective port), base path and final operation path, protocol, and authentication/version contract. Bind a server-only secret reference to that revision, not to a browser-supplied URL, bare hostname or display name. The caller selects only an authorized profile. Require reapproval and a binding check when the destination, path, protocol, or authentication contract changes; a pending or revoked revision cannot use an old key. Use [Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/) for any eventual Worker-held provider key. Keep the key out of the browser, D1, URLs and exported config.
2. **Enforce the destination at the connection.** Before the client sends credentials or content, the transport must ensure the actual peer is an allowed public destination and authenticate the original approved hostname with normal TLS verification. Reject private, loopback, link-local, reserved and otherwise non-public destinations, including disallowed IPv4 addresses represented as IPv6. The [IANA IPv4](https://www.iana.org/assignments/iana-ipv4-special-registry) and [IPv6](https://www.iana.org/assignments/iana-ipv6-special-registry) registries are references, not proof of the actual route. A valid HTTPS name, a separate DNS lookup, or a TLS certificate alone does not establish this check. If re-resolution, reconnection or address selection can reach an unchecked peer, fail closed.
3. **Reject all redirects and build a fresh request.** Do not follow same-origin or cross-origin redirects; do not retry the request at a new URL, reuse inbound cookies/authorization, or forward arbitrary caller headers. Cloudflare's [Request documentation](https://developers.cloudflare.com/workers/runtime-apis/request/) warns that following a redirect can forward sensitive headers. Require zero onward sends in the selected compatibility mode.
4. **Bound the first interactive attempt.** Use one explicit request, no automatic retries or fallback. Set and review hard limits for encoded request bytes, tokens, and end-to-end wall time covering connection, headers and body. Count decoded response bytes before JSON parsing; cap or cancel the read even if the response length is absent, misleading or compressed. Stop on cancellation or overrun, release the connection and return a fixed outcome. The codec's string limits do not bound network bytes, provider charges or Worker CPU.
5. **Keep diagnostic data separate.** Use fixed outcome categories and coarse counters only. Do not log prompts, replies, keys, provider request/response bodies or headers, full destination URLs, or raw exceptions. Verify the boundary includes platform [invocation and error logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/), not just app logs. Consent to send specific content, intended-user eligibility, school or household requirements and billing are separate gates. Do not enable a preset or automatically switch to a paid model because the transport works.

## Worker Free and optional owner-operated egress

Prefer Worker Free if the chosen transport demonstrably enforces those conditions within the [current platform limits](https://developers.cloudflare.com/workers/platform/limits/). The documented [Worker Fetch API](https://developers.cloudflare.com/workers/runtime-apis/fetch/) does not establish a checked socket peer for arbitrary provider hosts, and `resolveOverride` has zone restrictions. The separate [TCP API](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/) restricts destinations, including Cloudflare IP ranges; it is not proof that a general compatible HTTPS transport is available. No Worker Free transport or hosted budget has been verified. Do not weaken the gate to fit Free, assume a paid upgrade, or change the rules-only experience.

A separately approved owner-operated egress service could be evaluated later. It would need an authenticated private boundary, the same connection and redaction requirements, locally held provider credentials, and fixed approved profiles. It must not offer an arbitrary destination forwarder, a public listener by default, or a way to reach the owner's private network. If that host is off, AI is unavailable; local study and calendar rules continue. This is optional, not a provisioned component.

## Evidence required for review

First require synthetic fixtures proving: a mismatched or revoked profile never sends; an unchecked peer or TLS mismatch receives no credentials or content; every redirect causes zero onward requests; time, bytes and attempts stay within enforced limits; and diagnostics contain no synthetic sensitive markers on either success or failure. Review the exact runtime and configuration separately. Offline fixtures alone do not prove managed egress or billing behavior. A live synthetic rehearsal, any provider use, or owner self-hosting is a separate approved step. No endpoint has been tested by this document.
