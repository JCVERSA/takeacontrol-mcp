# Security model

- Remote access is guarded by a long random Bearer API key.
- The process binds to loopback only and checks the configured public Host and Origin.
- The MCP process runs as an unprivileged service user.
- No generic shell or arbitrary command tool is exposed.
- Privileged systemd actions pass through a root-owned helper with a root-owned service allowlist.
- The fixed read-only `docker ps` diagnostic passes through a separate root-owned helper with a hardcoded command and ignored arguments, so the service user never gets Docker socket (root-equivalent) access.
- File roots are explicit; common credential filenames and private-key suffixes are denied.
- File writes/removals are staged as pending requests and require a separate root CLI approval with a visible diff and typed confirmation.
- Approved removals are backed up rather than permanently deleted.

This reduces risk but does not make remote administration risk-free. Use a unique API key, narrow path/service allowlists, monitor journal logs, and disconnect the connector when not needed.
