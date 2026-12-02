# App actions (`openbot.app_action_search`, `openbot.app_action_call`)

Two agent tools give an agent the same surface as the app interface: every request endpoint of
`IPC_ENDPOINTS` (`packages/contracts/src/ipc-endpoints.ts`, 886 today).

## Parts

| Part | File |
| --- | --- |
| Registry, risk classes, tool schemas, tool handler, audit log | `src/backend/agent/app-actions.ts` |
| Payload and result type names per channel (generated) | `src/backend/agent/app-action-signatures.generated.ts`, from `bun scripts/app-action-signatures.ts` |
| In-process handler path | `src/main/ipc/define-ipc-group.ts` (`hasInProcessIpcHandler`, `invokeIpcInProcess`) |
| Wiring | `src/main/application-services.ts` → `AgentService` → `OpenBotToolRouter` |

## Risk classes

- `read`: hand-listed in `READ_ACTIONS`. Returns state and changes nothing. Only these run.
- `person-only`: whole groups with secrets, money, sign-in, or native windows (`PERSON_ONLY_GROUPS`),
  joined-server reads (`JOINED_SERVER_ACTIONS`), and keys that name keys, tokens, secrets, pickers,
  windows, checkouts or MCP server configuration.
- `destructive`: delete, remove, clear, reset, revoke, disconnect, uninstall, discard, rotate, restart, stop.
- `write`: all others.

A new endpoint is `write` or stricter until a person adds it to `READ_ACTIONS`.

## How a read runs

`handler(fn)` and `payloadHandler(decode, fn)` (and so `scopedHandler` and `scopedQueryHandler`) also
record an in-process path when `registerIpcGroups` binds them. `app_action_call` uses that path: the
same decoder and the same implementation as the renderer call. Scoped actions get
`{ serverId: "local" }`, so a call never reaches a joined server. Handlers that take the IPC event
or check the sender have no in-process path; the tool reports them as not callable. Renderer IPC and
its sender checks do not change.

## Audit

Every call of either tool appends one JSON line to `<userData>/app-actions-audit.jsonl`
(`~/.config/OpenBot/` on Linux): time, agent, thread, turn, call, action id, risk, a redacted
argument summary, the outcome (`ok`, `refused`, `error`, `not-found`, `not-callable`, `invalid`) and
the duration.

## Write and destructive actions

`app_action_call` runs them only when all of these hold, and logs each step
(`approval-requested`, `approval-granted`, `approval-denied`, `approval-cancelled`):

1. The turn is a person's own request (`requestedByPerson`, as `delete_agent`): not a routine,
   channel, teammate, messaging-app or remote-member turn.
2. Each person behind the turn can administer the server (`personCanAdminister`) and has `manage`
   access to the agent (`personAgentLevel`, from `agent-access-store.ts`).
3. The owner accepts an owner-only card (`attention.awaitToolApproval(..., { ownerOnly: true })`,
   which also turns off approval automation). The card names the action and its redacted payload.

`person-only` actions are always refused. They include answering approval cards, changing access,
joined servers, sharing this computer, updates, and whole-data export or import.
