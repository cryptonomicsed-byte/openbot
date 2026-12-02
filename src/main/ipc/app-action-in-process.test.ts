// @vitest-environment node

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SharedTable } from "@openbot/contracts/ipc";
import { sourceText } from "@openbot/i18n/source";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AppActionAuditEntry, handleAppActionTool } from "../../backend/agent/app-actions";
import type { AgentService } from "../../backend/agent-service";
import type { DynamicToolCallParams } from "../../backend/protocol";
import { NotificationPreferenceStore } from "../notification-preference-store";
import { eventHandler, hasInProcessIpcHandler, invokeIpcInProcess, registerIpcGroup } from "./define-ipc-group";
import { notificationIpcHandlers } from "./notification-handlers";
import { sharedTableIpcHandlers } from "./shared-table-handlers";

const { registrations } = vi.hoisted(() => ({
  registrations: new Map<string, (event: unknown, ...arguments_: unknown[]) => unknown>(),
}));

vi.mock("electron", () => ({
  ipcMain: {
    handle(channel: string, listener: (event: unknown, ...arguments_: unknown[]) => unknown) {
      registrations.set(channel, listener);
    },
  },
  Notification: { isSupported: () => false },
}));

const TABLE: SharedTable = { name: "jobs", ownerAgentId: "agent-1", rowCount: 3 };

function call(tool: string, args: unknown): DynamicToolCallParams {
  return { threadId: "t", turnId: "u", callId: "c", namespace: "openbot", tool, arguments: args };
}

describe("app actions through the in-process IPC path", () => {
  let folder = "";
  const entries: AppActionAuditEntry[] = [];
  const audit = {
    append(entry: AppActionAuditEntry) {
      entries.push(entry);
      return Promise.resolve();
    },
  };
  const invoker = { callable: hasInProcessIpcHandler, invoke: invokeIpcInProcess };
  const remoteRequests: string[] = [];

  beforeEach(async () => {
    entries.length = 0;
    remoteRequests.length = 0;
    folder = await mkdtemp(join(tmpdir(), "app-action-ipc-"));
    const path = join(folder, "notification-preference.json");
    await writeFile(
      path,
      JSON.stringify({ version: 1, desktopNotifications: false, messagePreview: false, permissionRequested: true }),
    );
    const store = new NotificationPreferenceStore(path);
    await Effect.runPromise(store.load());
    registerIpcGroup(
      "notifications",
      notificationIpcHandlers({
        notificationPreference: store,
        translate: sourceText,
        requestPermission: () => Promise.resolve(),
        openExternal: () => Promise.resolve(),
      }).notifications,
    );
    // biome-ignore lint/nursery/noUnsafeTypeAssertion: the listTables handler reads only this one method.
    const service = { listTables: () => Effect.succeed([TABLE]) } as unknown as AgentService;
    registerIpcGroup(
      "sharedTables",
      sharedTableIpcHandlers({
        service,
        remoteServers: {
          supportsCapability: () => true,
          request: (serverId) => {
            remoteRequests.push(serverId);
            return Effect.die(new Error("remote must not be reached"));
          },
        },
      }).sharedTables,
    );
  });

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  it("records an in-process path for handler and payloadHandler only", () => {
    expect(hasInProcessIpcHandler("notifications:get-preference")).toBe(true);
    expect(hasInProcessIpcHandler("notifications:set-preference")).toBe(true);
    const bound = eventHandler(() => "window");
    bound("test:event-only");
    expect(hasInProcessIpcHandler("test:event-only")).toBe(false);
  });

  it("returns the real preference from the handler, through the same decoder", async () => {
    const response = await Effect.runPromise(
      handleAppActionTool(call("app_action_call", { action: "notifications.getPreference" }), "agent-1", {
        invoker,
        audit,
        redact: (text) => text,
      }),
    );
    expect(response.success).toBe(true);
    expect(JSON.parse(response.contentItems[0]?.text ?? "{}").result).toEqual({
      desktopNotifications: false,
      messagePreview: false,
    });
    expect(entries.map((entry) => [entry.actionId, entry.outcome])).toEqual([["notifications.getPreference", "ok"]]);
  });

  it("runs a scoped read on the Local server and never reaches a remote one", async () => {
    const response = await Effect.runPromise(
      handleAppActionTool(call("app_action_call", { action: "sharedTables.listTables" }), "agent-1", {
        invoker,
        audit,
        redact: (text) => text,
      }),
    );
    expect(JSON.parse(response.contentItems[0]?.text ?? "{}").result).toEqual([TABLE]);
    expect(remoteRequests).toEqual([]);
  });

  it("refuses the write twin and leaves the stored file unchanged", async () => {
    const path = join(folder, "notification-preference.json");
    const before = await readFile(path, "utf8");
    const response = await Effect.runPromise(
      handleAppActionTool(
        call("app_action_call", {
          action: "notifications.setPreference",
          payload: { desktopNotifications: true, messagePreview: true },
        }),
        "agent-1",
        { invoker, audit, redact: (text) => text },
      ),
    );
    expect(response.success).toBe(false);
    expect(await readFile(path, "utf8")).toBe(before);
    expect(entries.map((entry) => [entry.actionId, entry.risk, entry.outcome])).toEqual([
      ["notifications.setPreference", "write", "refused"],
    ]);
  });
});
