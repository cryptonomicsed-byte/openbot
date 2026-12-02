import {
  IPC_ENDPOINTS,
  type IpcEndpointGroup,
  type IpcEndpoints,
  type RequestEndpoint,
  type Untyped,
} from "@openbot/contracts/ipc";
import type { IpcMainInvokeEvent } from "electron";
import {
  type AuthorizeSender,
  handleTrusted,
  handleTrustedWithEvent,
  type PayloadDecoder,
  type TakesEventOnly,
  type TakesNoArguments,
} from "../trusted-ipc";

declare const boundPayload: unique symbol;
declare const boundResult: unique symbol;

export interface BoundHandler<in out Payload, out Result> {
  (channel: string): void;
  readonly [boundPayload]?: (payload: Payload) => Payload;
  readonly [boundResult]?: Result;
}

type UntypedHandler = (channel: string) => void;

// In-process path for app_action_call (src/backend/agent/app-actions.ts). Only handlers that
// need nothing from the renderer event (`handler`, `payloadHandler`, and so the scoped ones)
// get one; the payload still goes through the same decoder. Handlers that take the event or
// authorize the sender have no in-process path. Renderer IPC is unchanged.
type InProcessInvoke = (payload: unknown) => unknown;

const inProcessOf = new WeakMap<UntypedHandler, InProcessInvoke>();

const inProcessHandlers = new Map<string, InProcessInvoke>();

function withInProcess<Bound extends UntypedHandler>(bind: Bound, invoke: InProcessInvoke): Bound {
  inProcessOf.set(bind, invoke);
  return bind;
}

export function hasInProcessIpcHandler(channel: string): boolean {
  return inProcessHandlers.has(channel);
}

/** Runs the handler of a request channel in process and returns its result as JSON text. */
export async function invokeIpcInProcess(channel: string, payload: unknown): Promise<string> {
  const invoke = inProcessHandlers.get(channel);
  if (!invoke) throw new Error(`The IPC endpoint ${channel} has no in-process handler.`);
  const result = await invoke(payload);
  return JSON.stringify(result ?? null) ?? "null";
}

export function handler<Handler extends () => unknown>(
  implementation: Handler & TakesNoArguments<Handler>,
): BoundHandler<undefined, Awaited<ReturnType<Handler>>> {
  return withInProcess(
    (channel: string) => handleTrusted(channel, implementation),
    () => implementation(),
  );
}

export function payloadHandler<Payload, Result>(
  decode: PayloadDecoder<Payload>,
  implementation: (payload: Payload) => Result,
): BoundHandler<Payload, Awaited<Result>> {
  return withInProcess(
    (channel: string) => handleTrusted(channel, decode, implementation),
    (payload) => implementation(decode(payload)),
  );
}

export function eventHandler<Handler extends (event: IpcMainInvokeEvent) => unknown>(
  implementation: Handler & TakesEventOnly<Handler>,
): BoundHandler<undefined, Awaited<ReturnType<Handler>>> {
  return (channel) => handleTrustedWithEvent(channel, implementation);
}

export function eventPayloadHandler<Payload, Result>(
  decode: PayloadDecoder<Payload>,
  implementation: (event: IpcMainInvokeEvent, payload: Payload) => Result,
): BoundHandler<Payload, Awaited<Result>> {
  return (channel) => handleTrustedWithEvent(channel, decode, implementation);
}

export function authorizedHandler<Payload, Result>(
  authorize: AuthorizeSender,
  decode: PayloadDecoder<Payload>,
  implementation: (event: IpcMainInvokeEvent, payload: Payload) => Result,
): BoundHandler<Payload, Awaited<Result>> {
  return (channel) => handleTrustedWithEvent(channel, authorize, decode, implementation);
}

type RequestKeys<Group extends IpcEndpointGroup> = {
  [Key in keyof Group]: Group[Key] extends RequestEndpoint ? Key : never;
}[keyof Group];

type HandlerFor<Endpoint> =
  Endpoint extends RequestEndpoint<string, infer Payload, infer Result>
    ? [Payload] extends [Untyped]
      ? UntypedHandler
      : BoundHandler<Payload, Result>
    : never;

export type GroupHandlers<Group extends IpcEndpointGroup> = {
  readonly [Key in RequestKeys<Group>]: HandlerFor<Group[Key]>;
};

export type IpcGroupHandlers = { readonly [Group in keyof IpcEndpoints]: GroupHandlers<IpcEndpoints[Group]> };

function bindGroup(group: IpcEndpointGroup, handlers: Readonly<Record<string, UntypedHandler>>): void {
  for (const [name, endpoint] of Object.entries(group)) {
    if (endpoint.kind !== "request") continue;
    const handler = handlers[name];
    if (!handler) throw new Error(`The IPC endpoint ${name} has no handler.`);
    handler(endpoint.channel);
    const invoke = inProcessOf.get(handler);
    if (invoke) inProcessHandlers.set(endpoint.channel, invoke);
  }
}

export function registerIpcGroup<Name extends keyof IpcEndpoints>(
  name: Name,
  handlers: GroupHandlers<IpcEndpoints[Name]>,
): void;
export function registerIpcGroup(name: string, handlers: Readonly<Record<string, UntypedHandler>>): void {
  const groups: Readonly<Record<string, IpcEndpointGroup | undefined>> = IPC_ENDPOINTS;
  const group = groups[name];
  if (!group) throw new Error(`The IPC group ${name} does not exist.`);
  bindGroup(group, handlers);
}

export function registerIpcGroups(handlers: IpcGroupHandlers): void;
export function registerIpcGroups(handlers: Readonly<Record<string, Readonly<Record<string, UntypedHandler>>>>): void {
  const groups: Readonly<Record<string, IpcEndpointGroup>> = IPC_ENDPOINTS;
  for (const [name, group] of Object.entries(groups)) {
    const groupHandlers = handlers[name];
    if (!groupHandlers) throw new Error(`The IPC group ${name} has no handlers.`);
    bindGroup(group, groupHandlers);
  }
}
