import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import {
  allow,
  constant,
  contribute,
  defineFacet,
  deny,
  reportError,
  sessionOf,
  type Ctx,
  type PiRoamPrincipal,
  type SessionId,
  type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import {
  makeWorkspace,
  ServerRuntime,
  Things,
  WorkspaceKindOf,
} from "@earendil-works/pi-roam/v1/server";
import {
  SAID_MAX,
  SessionControl,
  SessionWorkspace,
} from "@earendil-works/pi-roam/v1/sessions";
import { Bridge, type Action } from "./bridge.ts";
import { allowed, configuration, sameStorage } from "./config.ts";
import { checkAutomation } from "./imessage/sender.ts";
import { switchesValue } from "@earendil-works/pi-roam/v1/harness";
import { serveToolSwitches } from "@earendil-works/pi-roam/v1/server/harness";

import type { Image } from "./imessage/attachments.ts";
import { Control, Relay, FileTools, switches } from "../own.ts";
import { imessagePlugin as imessage } from "../plugin.ts";

const values = imessage.thingValue(
  FileTools,
  "switches",
  switchesValue(switches),
);
export default defineFacet((host) => {
  serveToolSwitches(host, FileTools, switches, values);
  let bridge: Bridge | undefined;
  let liveCtx: Ctx<PiRoamPrincipal> | undefined;

  const logError = (where: string, error: unknown) => {
    if (liveCtx && !liveCtx.abortSignal?.aborted)
      reportError(
        `imessage: ${where}`,
        Error(
          error instanceof Error &&
            error.message === "An active Pi Roam project is required"
            ? "Project unavailable"
            : error instanceof Error &&
                error.message.includes("is not offered in")
              ? "Session model unavailable"
              : error instanceof Error
                ? error.name
                : "Operation failed",
        ),
        liveCtx,
      );
  };

  host.serve(
    Relay,
    ({ session }) => ({
      ended: async ({ entry, text, run }) => {
        if (!bridge?.relay(session, entry, text, run))
          throw Error("No active iMessage binding");
        bridge.outbox.drain(liveCtx?.abortSignal, logError);
        return null;
      },
      stage: async ({ name, run }) => {
        const chat = bridge?.bindings.chatForSession(session);
        if (!bridge || !chat || !allowed(bridge.config, chat))
          return { ok: false, detail: "No active binding" };
        try {
          await bridge.outbox.stage(session, run, name);
          return {
            ok: true,
            detail: "Prepared for an eligible final reply only. Not sent.",
          };
        } catch {
          return {
            ok: false,
            detail:
              "Use a regular file in workspace/outgoing/" + session + "/.",
          };
        }
      },
      discard: async ({ run }) => {
        bridge?.outbox.discard(session, run);
        return null;
      },
    }),
    {
      admit: ({ session }, p: PiRoamPrincipal) =>
        constant(
          p.kind === "worker" && p.session === session
            ? allow({})
            : deny("Session mismatch"),
        ),
    },
  );

  contribute(host, imessage.id("listener"), (self) => {
    const runtime = self.registry(ServerRuntime);
    self.onLive(async (ctx) => {
      liveCtx = ctx;
      const dir = join(runtime.value.home, ".config", "pi-roam-imessage");

      const isLive = async (
        session: SessionId,
        root: Ctx<PiRoamPrincipal>,
      ): Promise<boolean> => {
        const [state] = await (
          await root.get(Things, {})
        ).archivedOf({ workspaces: [session] }, root);
        return state !== undefined && !state.archived;
      };

      const ensureSession = async (
        chat: string,
        title: string,
      ): Promise<string> => {
        const current = bridge;
        if (!current) throw Error("Bridge unavailable");
        if ("session" in current.config) return current.config.session;
        const project = current.config.project as WorkspaceId;
        return runtime.value.host.root(async (root) => {
          const existing = current.bindings.sessionForChat(chat);
          if (existing && (await isLive(existing as SessionId, root)))
            return existing;
          const things = await root.get(Things, {});
          const kind = (await root.get(WorkspaceKindOf, { workspace: project }))
            .kind.value;
          const [state] = await things.archivedOf(
            { workspaces: [project] },
            root,
          );
          if (kind !== "pi.coding.project" || !state || state.archived)
            throw Error("An active Pi Roam project is required");
          const made = await makeWorkspace(
            things,
            SessionWorkspace,
            {
              workspace: project,
              name: title,
              input: { shared: false },
              by: { kind: "person", person: await things.owner({}, root) },
            },
            root,
          );
          const session = sessionOf(made.workspace);
          current.bindings.bind(chat, session);
          return session;
        }, ctx);
      };

      const send = async (
        session: string,
        text: string,
        sender: string,
        requestId: string,
        images: Image[],
      ) =>
        runtime.value.host.root(async (root) => {
          if (images.length) {
            await (
              await root.get(Control, { session: session as SessionId })
            ).images(
              { text: text.slice(0, SAID_MAX), sender, requestId, images },
              root,
            );
            return;
          }
          await (
            await root.get(SessionControl, { session: session as SessionId })
          ).send(
            {
              text: text.slice(0, SAID_MAX),
              requestId,
              whenBusy: "steer",
              author: {
                kind: "plugin",
                plugin: imessage.name,
                name: sender,
              },
            },
            root,
          );
        }, ctx);

      const command = async (session: string, action: Action) => {
        const target = { session: session as SessionId };
        const result = await runtime.value.host.root(async (root) => {
          const worker = await root.get(Control, target);
          return worker.command({ action }, root);
        }, ctx);
        if ("text" in result) return result.text;
        // Start in chat order, then let /stop and /new through during the wait.
        const completion = runtime.value.host.root(async (root) => {
          const worker = await root.get(Control, target);
          return (await worker.waitForCompaction(result, root)).text;
        }, ctx);
        return { completion };
      };

      const poll = async (): Promise<number> => {
        let c;
        try {
          c = configuration(dir);
        } catch (error) {
          if (bridge) bridge.outbox.paused = true;
          logError("config", error);
          return 5000;
        }
        if (!c) {
          await bridge?.close();
          bridge = undefined;
          return 1500;
        }
        if (bridge && !sameStorage(bridge.config, c)) {
          await bridge.close();
          bridge = undefined;
        }
        if (bridge) {
          bridge.config = c;
          bridge.outbox.paused = false;
        } else {
          try {
            if (c.mode === "live") await checkAutomation();
            bridge = new Bridge(c, dir);
          } catch (error) {
            logError("start", error);
            return 5000;
          }
        }
        const current = bridge;
        try {
          current.poll(
            { ensureSession, send, command, onError: logError },
            () =>
              !ctx.abortSignal?.aborted &&
              bridge === current &&
              !current.outbox.paused,
          );
          current.outbox.drain(ctx.abortSignal, logError);
        } catch (error) {
          logError("receive", error);
          return 5000;
        }
        return 1500;
      };

      try {
        while (!ctx.abortSignal?.aborted) {
          const delay = await poll();
          await wait(delay, undefined, { signal: ctx.abortSignal });
        }
      } finally {
        await bridge?.close();
        bridge = undefined;
        liveCtx = undefined;
      }
    });
  });
});
