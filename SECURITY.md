# Security model

- Remote access is guarded by a long random Bearer API key.
- The process binds to loopback only (systemd) and checks the configured public Host and Origin. Behind a reverse proxy or sandbox port forwarder that rewrites Host to an internal address, the forwarded host (`X-Forwarded-Host`/`Forwarded`) and loopback hosts are also accepted; Bearer authentication and the Origin allowlist still apply unchanged.
- The MCP process runs as an unprivileged service user.
- No generic shell or arbitrary command tool is exposed.
- Privileged systemd actions pass through a root-owned helper with a root-owned service allowlist.
- The fixed read-only `docker ps` diagnostic passes through a separate root-owned helper with a hardcoded command and ignored arguments, so the service user never gets Docker socket (root-equivalent) access. In supervisor/sandbox mode (no root helper installed), it falls back to the same fixed `docker ps` invocation without sudo, as the same user; if Docker is unavailable it reports that explicitly instead of failing obscurely.
- File roots are explicit; common credential filenames and private-key suffixes are denied.
- Every MCP tool call is appended to a local JSON-lines audit log (tool, target summary, outcome, duration). File contents, user confirmations and the API key are never logged. Audit write failures never break a tool call.
- File writes/removals are staged as pending requests and require a separate CLI approval with a visible diff and typed confirmation: root-only with system paths in systemd mode; in supervisor/sandbox mode the same CLI runs from the clone against its `data/` state dir as the same user as the server (single-user sandbox), never silently — the typed confirmation is still required.
- Optional chat approval (`MCP_CHAT_APPROVAL=1`, off by default, supervisor/clone layout only): the operator types `APPLIQUER <id>` in the Claude conversation, Claude relays it verbatim to `approve_pending_change`, and the same local approver revalidates, backs up, applies and audits. This merges proposal and approval into one context, so a prompt injection reaching Claude could induce a self-confirmation; keep it off for sensitive production changes and prefer the terminal. In systemd layout the chat tools refuse explicitly.
- Approved removals are backed up rather than permanently deleted.

This reduces risk but does not make remote administration risk-free. Use a unique API key, rotate it if exposed (procedure in README.md, section « Rotation de la clé API »), keep path/service allowlists narrow, monitor journal and audit logs, and disconnect the connector when not needed.
