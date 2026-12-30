# ADR 0024: Capability contracts and private adapters

- **Date**: 2026-12-30
- **Status**: Proposed
- **Scope**: Design and implementation plan. All new interfaces, settings and examples below are proposals. No runtime change or migration is required to review this ADR.

## Context

A team may run an open-source wiki behind its firewall, keep operational records in a local CLI and track work in a proprietary service. Another team may use only a Markdown folder and Git. Both should be able to use the same orc workflow. A connector's license tells us nothing about which data a session may send to it.

[ADR 0021](0021-knowledge-abstraction-and-post-completion-workflows.md) introduced knowledge adapters and optional closeout. [ADR 0022](0022-unified-permission-policy-engine-and-audit.md) governs permissions. [ADR 0023](0023-protocol-driven-extension-and-skill-architecture.md) proposes transports, credentials, tool exposure, hooks and Skill activation. A transport can deliver a request but cannot determine whether a timed-out append took effect, which system owns a task, or whether an accepted ingestion job produced a document.

At the time of writing, [KnowledgeService](../../src/app/knowledge-service.ts), [retrieval](../../src/app/knowledge-retrieval-service.ts), [closeout](../../src/app/post-completion-service.ts) and [credential resolution](../../src/adapters/secrets/secret-store.ts) exist. The external MCP proxy, lifecycle hooks and profile activation in ADR 0023 remain dependencies for their respective integrations. The stages below can start with local fixtures.

## Decision

Define a small, versioned contract for each operation that requires a workflow guarantee. Keep service-specific API calls and data conversion in adapters. A provider may support only a subset of operations. A missing operation is an explicit result. Core must never silently select another destination.

| Owner | Responsibilities | Distribution |
| --- | --- | --- |
| orc core | Resolve bindings, validate input and output, enforce permissions, persist evidence and reconcile receipts | Public repository |
| Transport | Deliver bounded requests using the trusted configuration and credential resolver from ADR 0023 | Public, reusable infrastructure |
| Adapter | Translate provider IDs, revisions, pagination, errors and receipts into contract values | Built-in, separately published, or entirely private |
| Skill | Suggest when to look up an entity, how to compare evidence and what to propose for closeout | Public or private instructions, no authority to grant permissions |
| Operator | Select profiles, destinations, data boundaries, secrets and required records | User-global configuration, outside the repository |

An open-source self-hosted service can ship a public adapter with a private deployment profile. A proprietary service can implement the same contract in an out-of-process MCP server. Its name, executable, schema, credentials and business rules can stay outside orc. No provider package or executable JavaScript is loaded from a checkout.

### Ownership and minimum operations

| Contract | Authoritative data and operation semantics | Unconfigured behavior |
| --- | --- | --- |
| Knowledge | Reuse [KnowledgeAdapter](../../src/domain/knowledge.ts) and advertised search, read and write modes. Preserve source, space, document ID and revision where available. | Local session history remains usable. Local Markdown is available when configured. |
| Ledger v1 | One selected ledger owns an entity and its append-only history. Read an entity, page through events and optionally append a verified event or a correction referencing an earlier receipt. | No external lookup. Offer an explicitly selected local SQLite ledger in the first implementation. |
| TaskTracker v1 | The tracker owns external work items. Resolve an opaque reference, create a follow-up or update it against an expected revision. orc owns execution attempts and evidence. | WorkSession and SessionTask continue locally. No implied external task creation. |

Use existing secret resolution internally. Never expose secret values as a capability result. Keep artifact references in evidence and use hooks for optional notifications. Introduce separate artifact or notification contracts only when a workflow needs stronger guarantees than a reference or a best-effort signal.

### Proposed call and result semantics

The following types illustrate the application boundary. Existing knowledge adapters keep their current signatures. Core supplies trusted context separately from model-provided arguments.

```ts
type LedgerCall =
  | { op: 'ledger.get', entity: string }
  | { op: 'ledger.history', entity: string, cursor?: string, limit: number }
  | { op: 'ledger.append', entity: string, eventId: string, occurredAt: string,
      summary: string, evidenceRef: string, corrects?: string }

type TrackerCall =
  | { op: 'tracker.get', ref: string }
  | { op: 'tracker.create', title: string, evidenceRef: string }
  | { op: 'tracker.update', ref: string, expectedRevision: string, note: string }

type WriteResult =
  | { state: 'applied', receipt: string, revision?: string }
  | { state: 'pending', jobRef: string }
  | { state: 'conflict', currentRevision?: string }
  | { state: 'unknown', correlationId: string }
  | { state: 'rejected', reason: 'denied' | 'unsupported' | 'invalid' }
```

- Core derives domain, session, role, binding version, deadline and request ID from the active run. Pin these for each attempt. Writes also carry a stable operation ID across retries. A caller cannot supply its own permission or change the destination.
- Resolve an exact contract major and operation from a locally approved descriptor. Intersect supported operations with the profile allowlist. Reject incompatible majors, unknown operations and malformed payloads before use. A backend without conditional update support cannot advertise `tracker.update`.
- Reads distinguish a valid empty result from missing, denied, unsupported and unavailable. Return scoped references, observation time and bounded fields. History uses an opaque cursor scoped to the entity and binding. Discard results outside the requested scope. Treat returned text as untrusted data.
- For asynchronous writes, require a status lookup by job reference. For uncertain delivery, advertise lookup by operation ID or native idempotency when supported. A successful transport response alone cannot establish `applied`.

## Example: one workflow, two installations

This illustrative **user-global** binding document is not accepted by today's CLI. The named sources and MCP profiles must already exist in trusted configuration. The example intentionally contains no endpoints or secret references.

```json
{
  "version": 1,
  "domains": {
    "sandbox": {
      "ledger": {
        "contract": "ledger/v1",
        "provider": "local-sqlite",
        "entities": ["service.catalog"],
        "operations": ["ledger.get", "ledger.history", "ledger.append"]
      }
    },
    "team": {
      "knowledge": {
        "sourceId": "team-docs",
        "readSpaces": ["guides"],
        "writeSpaces": []
      },
      "ledger": {
        "contract": "ledger/v1",
        "profileId": "operations",
        "entities": ["service.catalog"],
        "tools": {
          "ledger.get": "get_entity",
          "ledger.history": "list_events",
          "ledger.append": "append_event"
        }
      },
      "tracker": {
        "contract": "tracker/v1",
        "profileId": "issues",
        "projects": ["catalog"],
        "tools": { "tracker.get": "lookup_issue", "tracker.create": "open_issue" }
      }
    }
  }
}
```

1. A Skill suggests checking `service.catalog` after a release. In `sandbox`, orc reads only the local ledger. In `team`, orc can also search `guides` and consult the approved operations profile. An absent entity does not authorize creating it.
2. The operator separately authorizes a change. After verification, orc proposes the following event. The adapter receives only the approved fields. The evidence reference is opaque and grants no access to the transcript.

```json
{
  "op": "ledger.append",
  "entity": "service.catalog",
  "eventId": "release-42-verified",
  "occurredAt": "2026-12-30T05:00:00Z",
  "summary": "Verified release 42 with a successful catalog lookup",
  "evidenceRef": "evidence-42"
}
```

3. A confirmed append returns `{"state":"applied","receipt":"event-742"}`. If a later correction is needed, append a new event with `corrects: "event-742"`. Keep the original event.
4. A reusable lesson stays in the local closeout draft because this profile has no writable knowledge space. A separate approval can create a follow-up in the single allowed project. Store its reference against the session. Resolving that issue later cannot automatically complete the session.

## Enforcement and lifecycle

### Before a call

Resolve bindings from trusted global settings. A workspace may request an approved profile ID within its scope. It cannot add commands, destinations, grants, credentials or tier overrides. Require an unambiguous destination. If several projects are allowed, resolve one explicitly before approval. Never infer a project from arbitrary issue text.

Apply the intersection of domain, resource, role, session phase and provider permissions to every path, including explicit space overrides, listings, cached results and direct tool calls. The existing `domainSpaces` mapping supplies a default. New restricted bindings require explicit allowlists. Where a provider cannot enforce resource isolation, use separately scoped credentials or disable that operation.

Use the same policy evaluation for native, pi and ACP. Preserve ADR 0023's deny-by-default exposure, sensitive-read denylist, 24-tool cap and conservative tier mapping. A semantic write is always at least `side_effect`. A declared read cannot demote a transport's stricter tier. Keep workers read-only for these capabilities. Do not expose raw aliases that bypass a bound operation's resource checks. Redact outbound arguments and audit records. Route secrets only to the transport.

### During work and closeout

- **Discover.** Reuse first-turn retrieval. Record whether a source was disabled, skipped, queried, unavailable or empty. Refresh relevant references on target changes or stale revisions. Optional lookup failure permits local work. Unverified identity blocks a target-specific mutation.
- **Prepare.** Bind an authorized change to a durable operation ID before dispatch. Record observed outcomes even if the session is later cancelled. Keep the business action and its ledger append separate. A crash with an unverified outcome requires reconciliation before recording success.
- **Review.** Deduplicate knowledge and follow-ups against their selected destinations. A failed search leaves review pending. Show destination, redacted delta and required permission. A Skill or lifecycle hook cannot approve a write. Record optional lessons through the existing closeout flow.
- **Deliver.** Persist a local intent before sending each approved write. Store the binding version, operation ID, payload digest, protected payload reference, authorization reference, status and receipt. Scope uniqueness to domain, binding and operation ID. Reject reuse with a different digest. Claim pending work atomically across processes.
- **Recover.** Poll a pending job. On timeout after dispatch, reconcile by operation ID. Retry only when the provider guarantees deduplication or proves non-application, and only while authorization and target remain valid. Otherwise surface an unresolved item. Never repeat the business action to repair a missing record. Re-read conflicts and obtain approval for a changed delta.

Show verification, required record delivery and optional knowledge publication separately. A required record without a receipt keeps closeout pending. Optional publishing failures remain visible and do not undo successful verification. Hooks may notify about state changes. Durable work must survive a missed hook or process restart.

## Implementation plan and release checks

Each stage is independently opt-in. The checks below describe future implementation acceptance criteria.

| Stage | Scope and prerequisites | Release checks |
| --- | --- | --- |
| 1. Local ledger | Add versioned domain types, validation, a resolver and an application service. Use an isolated local SQLite store with additive schema for event uniqueness and write receipts. Start with contract tests and a fake adapter. | Zero configuration triggers no external calls. A local append survives restart. Concurrent duplicate IDs yield one event. A changed payload is rejected. Corrections preserve history. |
| 2. Read-only profiles | Bind existing knowledge sources and one external ledger via ADR 0023 M3. Route through the registry and permission policy. Add Skill discovery when M5 is ready. | Run the same read suite against local and fake MCP providers. Test native, pi and ACP parity, explicit foreign spaces, cross-domain cache reuse, missing annotations, forged workspace profiles and timeouts. Denied calls produce zero outbound requests. |
| 3. Verified writes | Extend closeout with scoped previews, durable delivery and reconciliation. Use M4 only for optional notices. Integrate knowledge job status where supported. | Inject crashes before and after dispatch, lost acknowledgements, cancelled sessions, duplicate workers, pending jobs that fail, revoked access and changed bindings. No duplicate append or false success. |
| 4. External follow-ups | Add tracker bindings and local links from many execution attempts to one external reference. Start with lookup and creation. Enable conditional updates only for capable providers. | Resume from another machine using a scoped reference. Verify stale revision rejection, duplicate prevention, private field filtering and independent local completion. |

Keep profile definitions in additive global settings as in ADR 0023. A separate local event store needs an explicit schema and retention review before stage 1 ships. Do not put an unbounded event log in a settings value. Preserve existing knowledge registrations, unknown provider data and secret references. Existing users opt in per domain. Run the current knowledge, permission and closeout suites alongside new contract tests and the repository's typecheck, test and build commands.

**Rollback.** Disable bindings and stop new dispatches. Preserve pending intents and receipts for reconciliation. Keep existing local sessions and knowledge sources usable. Never reroute in-flight writes to a replacement backend. Disabling a profile cannot undo an external mutation.

## Alternatives and costs

- **Provider-specific workflow branches** simplify one integration but force private API changes into public releases.
- **Raw tools plus prompts** are useful for exploration. They leave retry safety, revision checks and proof of delivery to each caller.
- **A universal record API** would conflate page edits, immutable events and issue transitions. Separate contracts preserve those distinctions at the cost of adapter conformance tests and version maintenance.

The first implementation should demonstrate local ledger semantics and one replaceable read-only adapter before adding further contracts. A deployment that needs only the existing knowledge tools can ignore the entire extension.
