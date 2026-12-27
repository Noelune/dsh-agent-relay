# Pending Decisions

> This is a non-normative decision register. It records deployment and policy
> choices only; it does not change the wire protocol, endpoint behavior, field
> names, signature rules, or message state machine. Any decision that would
> change those contracts needs a separate protocol proposal and review.

Use the recommended default unless the stated condition applies. Confirm all
non-default choices together before deployment so the resulting configuration,
member endpoints, and operational report stay consistent.

## 1. Member scope

- **Recommended default:** Connect only members detected in the current host
  environment.
- **Confirm when:** A member is intentionally offline, newly provisioned, or
  must be added before it can be detected.
- **Reference:** [AGENT-DEPLOY.md](AGENT-DEPLOY.md), [DEPLOY.md](DEPLOY.md)

## 2. Broker endpoint

- **Recommended default:** Bind to `127.0.0.1:19121`.
- **Confirm when:** The port is occupied; choose another loopback port and
  update every member endpoint together.
- **Reference:** [DEPLOY.md](DEPLOY.md), [ARCHITECTURE.md](ARCHITECTURE.md)

## 3. On-demand wake

- **Recommended default:** Keep wake disabled until each offline member is
  confirmed individually; use `wake_argv` when enabled.
- **Confirm when:** A member has no resident long-poll client but must receive
  messages while idle. Keep the legacy string only during migration.
- **Reference:** [AGENT-DEPLOY.md](AGENT-DEPLOY.md), [PROTOCOL-V2.md](PROTOCOL-V2.md)

## 4. Credential storage

- **Recommended default:** Reuse the deployment's existing dotenv or DPAPI
  backed vault location; do not create a new plaintext copy.
- **Confirm when:** No approved store exists, or the deployment must move to a
  different managed location.
- **Reference:** [AGENT-DEPLOY.md](AGENT-DEPLOY.md), [SECURITY.md](SECURITY.md)

## 5. Health detail exposure

- **Recommended default:** `local`, so topology details are available only to
  loopback callers while liveness remains public.
- **Confirm when:** Operations require topology details from a non-loopback
  observer; `full` should be an explicit exception and `minimal` a deliberate
  reduction.
- **Reference:** [PROTOCOL-V2.md](PROTOCOL-V2.md), [DEPLOY.md](DEPLOY.md)

## 6. Lease-handle enforcement

- **Recommended default:** Keep compatibility mode, with
  `broker.requireLeaseToken` disabled.
- **Confirm when:** Every client is known to return the current lease handle on
  settlement and strict fencing is required; then enable the strict setting.
- **Reference:** [PROTOCOL-V2.md](PROTOCOL-V2.md), [ARCHITECTURE.md](ARCHITECTURE.md)

## 7. Delivery retry budget

- **Recommended default:** Use `broker.leaseSeconds: 600` and
  `broker.maxAttempts: 3`.
- **Confirm when:** Work routinely exceeds ten minutes, or the worker/backend
  has a measured transient-failure rate that warrants a different retry
  budget. Validate the resulting duplicate-work and failure-notice behavior.
- **Reference:** [DEPLOY.md](DEPLOY.md), [PROTOCOL-V2.md](PROTOCOL-V2.md)

## 8. Message retention

- **Recommended default:** Retain unconfirmed requests for 7 days, accept a
  per-request TTL only within 60 seconds to 30 days, and retain terminal
  messages for 30 days.
- **Confirm when:** Storage pressure, audit requirements, or a workflow's
  expected response time requires another retention window.
- **Reference:** [DEPLOY.md](DEPLOY.md), [AGENT-DEPLOY.md](AGENT-DEPLOY.md)

## 9. Execution modes and write access

- **Recommended default:** Use `read` by default; preserve the existing
  per-mode ACL behavior and keep `write` closed unless explicitly granted.
  Treat shared working-copy access as opt-in.
- **Confirm when:** A member must modify shared state or a deployment needs a
  narrower read/continue allowlist than the current default.
- **Reference:** [PROTOCOL-V2.md](PROTOCOL-V2.md), [DEPLOY.md](DEPLOY.md)

## 10. Idempotency policy

- **Recommended default:** Let high-level clients omit the key for a new
  logical send, which creates a fresh one-time key; reuse an explicit key only
  when retrying the same logical send. Direct wire callers continue to provide
  a non-empty key.
- **Confirm when:** A wrapper retries requests independently and needs a
  documented key-generation or persistence rule.
- **Reference:** [ARCHITECTURE.md](ARCHITECTURE.md), [PROTOCOL-V2.md](PROTOCOL-V2.md)

## 11. Signature compatibility lifecycle

- **Recommended default:** Keep both v2 and v3 signature schemes. Do not retire
  v2 until the installed plugin can declare a minimum broker version and all
  deployed hosts have migrated.
- **Confirm when:** A coordinated client update, key rotation, or compatibility
  review provides evidence that v2 can be removed safely.
- **Reference:** [ARCHITECTURE.md](ARCHITECTURE.md), [PROTOCOL-V2.md](PROTOCOL-V2.md)

## Decision record

Record the selected value, decision owner, date, and any deployment-specific
reason in the release or deployment report. Keep this file as a pending-choice
register; do not silently turn a choice here into a wire-protocol change.
