# Security Policy

## Reporting a vulnerability

Report security issues privately through the repository's GitHub Security
Advisories ("Report a vulnerability"). Do not open a public issue for a
vulnerability and do not include credentials, tokens, private keys or host
details in issues, pull requests, logs or evidence.

## Scope and security model

- The environment driver runs rootless Podman only and refuses a rootful engine.
- Containers have a read-only root filesystem, all capabilities dropped,
  `no-new-privileges`, no host bind mounts and a fixed tmpfs workspace.
- The Podman socket is never mounted into a sandbox.
- `networkMode: none` is the default and has no route, resolver or proxy path.
  `restricted_egress` is opt-in and provides only an allowlisting proxy for the
  configured review profile; attempt tokens are short-lived and never logged.
- One sandbox exposes only the calling agent's own staged credential/config
  tree, read-only. Per-agent activation binds are fail-closed.
- The runtime image is pulled only by digest and is never pulled at acquire
  time. The adapter refuses a foreign container and any image mismatch.

## Supported versions

Security fixes are provided for the latest 1.x release candidate line.

## Secrets

No secret belongs in this repository. Report accidental exposure immediately.
