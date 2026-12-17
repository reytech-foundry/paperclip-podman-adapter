# Networking

## Default: `networkMode: none`

The container runs with `--network none`. There is no route, resolver or proxy
path, and no proxy token or env-file is created.

## Opt-in: `networkMode: restricted_egress`

The operator selects a reviewed egress profile. For each attempt the driver:

1. runs the reviewed policy gate (fail-closed on refusal or missing policy),
2. verifies a per-attempt bridge/network namespace on the reviewed subnet and
   confirms the allowlisting proxy is healthy,
3. registers a short-lived per-attempt proxy token (never logged or placed in
   process argv) and passes it through a private env-file,
4. injects proxy environment variables and starts the container on the
   per-attempt path only.

Attempts serialize on the single reviewed subnet/gateway; a second concurrent
restricted-egress acquire fails with the typed
`restricted_egress_egress_busy` error naming the gateway/subnet.

Workload access is limited to the allowlisting proxy: direct internet, metadata,
management, loopback, cross-environment, redirect and DNS-rebinding paths must
fail in acceptance testing. On success, failure, cancellation and worker
restart, the driver revokes the token and removes exactly the attempt's bridge
and namespace (idempotent cleanup by the container's
`io.paperclip.podman.attempt` label).
