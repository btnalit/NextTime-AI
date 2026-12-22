# @nexttime/egress-proxy

Forward proxy on the `control`/`workers` docker networks (design doc §7.9, §5.4 I10): plain HTTP
request forwarding and `CONNECT` tunnelling for HTTPS, no TLS interception, no content filtering.

## Env vars

| Var | Default | Meaning |
|---|---|---|
| `PROXY_PORT` | `3128` | Proxy listener, all interfaces. |
| `ADMIN_PORT` | `3129` | `GET /healthz`, loopback (`127.0.0.1`) only. |
| `KERNEL_URL` | — | Base URL for `POST ${KERNEL_URL}/internal/egress`; unset disables reporting. |
| `DENY_HOSTS` | `kernel,postgres,llm-proxy,egress-proxy,worker-supervisor,agent-host,caddy` | Comma-separated internal service names, always denied. Overriding it replaces only this list. |
| (built-in) | `localhost,local,lan,home.arpa,internal` | Private-network name suffixes (RFC 6761/6762/8375, ICANN `.internal`, de-facto `.lan`), always denied by name — needed because on a fake-IP host (below) a LAN name resolves into the trusted range too. |
| `EGRESS_DENY_HOST_SUFFIXES` | — | Comma-separated extra suffixes appended to the deny list (your site's own LAN domain, e.g. `corp.example`). A bare name denies the name and every subdomain; a leading `.` / `*.` is accepted as the same. An entry that can never match a host (a URL, a port, a CIDR, a wildcard elsewhere) is logged at startup as an `error` line. |
| `NEXTTIME_SUBNET_CONTROL` / `NEXTTIME_SUBNET_WORKERS` | — | Platform subnets (CIDR), always denied. |
| `EGRESS_TRUSTED_RESOLVED_CIDRS` | — | Comma-separated CIDRs owned by a transparent ("fake-IP") proxy on the host network: a **hostname** resolving into one of them is treated as public (the range is the transparent proxy, not a real internal host). Literal-IP targets in the range and the platform subnets are still denied. Unset on a normal network. |
| `SOURCE_MAP_FILE` | — | Path to `{"<clientIp>": {"sourceId","allow"?,"deny"?,"denyAll"?}}`, hot-reloaded. Written by `packages/worker-supervisor` on every container spawn/reuse (`egress-map.ts`'s `EgressMapStore`) — as of feat/egress-definition-lists, a source's own `deny` entry is the spawned/invoked WorkerDefinition's own `egressDeny` (`packages/shared/src/worker-definition.ts`), narrowing that one source's egress on top of this proxy's own fixed `DENY_HOSTS`/private-range denial. An entry with no `deny` (definition declared none, or a container predating this field) behaves exactly as before. `denyAll: true` (S10 E3-2-0) marks a container that may reach nothing outside the platform (an evaluation, a goal planner or reviewer, any run a scheduled task started — legacy 1050): every request from it is denied (`403 source-deny-all`); such an entry also carries the reserved `allow` name `nexttime-deny-all.invalid`, so a proxy that predates `denyAll` still denies everything from it. |
| `MAX_TUNNELS_PER_SOURCE` | `32` | Concurrent tunnels per source. |
| `IDLE_TIMEOUT_MS` / `CONNECT_TIMEOUT_MS` | `120000` / `10000` | Per-tunnel idle and connect timeouts. |
| `ALLOW_LOOPBACK_FOR_TESTS` | unset | `1` treats loopback as allowed. **Test-only — never set in production.** |
| `EGRESS_DENY_UNKNOWN_SOURCE` | `true` (fail-closed) | A client IP `SOURCE_MAP_FILE` has no entry for gets `403 unknown-source`, before any hostname/DNS check. Set to `0` only as a temporary escape hatch if `SOURCE_MAP_FILE` registration is unreliable on a given host (e.g. the EACCES class of failure `packages/worker-supervisor/src/resident-service.ts` treats as best-effort) — flipping this off restores the pre-fix fail-*open* behavior for every unregistered source, not just the affected one. |

## Policy (`src/policy.ts`)

Deny, in order (deny always beats allow): **an unregistered source** (no `SOURCE_MAP_FILE` entry
for the client IP at all — `EGRESS_DENY_UNKNOWN_SOURCE`, default fail-closed) → **a deny-all
source** (`denyAll`, whatever the hostname) → a source's own `deny` list (suffix match) → global `DENY_HOSTS` + the built-in private suffixes +
`EGRESS_DENY_HOST_SUFFIXES` (suffix match, before any DNS lookup) → a bare hostname (no dot)
unless explicitly on the source's `allow` list → a source's `allow` list, when present, restricts
to it. Otherwise: DNS is resolved *inside the proxy*, every resolved address is classified, and
only a public address (not RFC1918, loopback, link-local, CGNAT, IPv6 unique-local, or a platform
subnet) is connected to — always the address just checked, never a re-resolved hostname, which
defeats rebinding. A *registered* source with no `allow`/`deny` of its own still gets public-allow
— only a genuinely unregistered client IP is denied by the first check.

Pattern syntax (fix/egress-suffix-match): every list holds host names matched as a suffix — `x`
matches `x` and every subdomain of it; there is no wildcard syntax. On the **deny** side (a
source's `deny`, `DENY_HOSTS`, `EGRESS_DENY_HOST_SUFFIXES`) a leading `.` or `*.` is accepted and
means the bare name, since that can only deny more. On the **allow** side matching stays strict: an
`allow` entry written `.x` / `*.x` never matches (it only narrows, fail-closed) and the source-map
loader logs it as an `error` line together with any other entry that can never match; it is not
rewritten into a match, which would widen egress. Before this rule, a `.x` deny entry — the form
`worker-definition.ts` documented for `egressDeny` — silently denied nothing.

## Agent containers / logging

Agent containers set `HTTP_PROXY`/`HTTPS_PROXY=http://egress-proxy:3128` and
`NO_PROXY=kernel,llm-proxy` (those reach `control` directly); `workers` stays `internal: true`, so
this proxy is the only route out. Every decision is a stdout JSON line — `sourceId`, `clientIp`,
`domain`, `port`, `protocol`, `allowed`, `reason`, `bytesUp`/`bytesDown`, `observedAt` — plus,
when `KERNEL_URL` is set, a best-effort batched `/internal/egress` POST (queued, retried with
backoff, never blocking a tunnel). `SOURCE_MAP_FILE` reloads via `fs.watch` on an in-place edit;
an atomic replace-by-rename may be missed — edit in place, or restart the container.
