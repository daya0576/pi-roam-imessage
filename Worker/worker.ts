import {
  allow,
  agentTool,
  type SessionId,
  bool,
  constant,
  contribute,
  defineFacet,
  deny,
  obj,
  str,
  until,
  type PiRoamPrincipal,
} from "@earendil-works/pi-roam/v1";
import {
  conversationId,
  conversationKey,
} from "@earendil-works/pi-roam/v1/harness";
import {
  chord,
  defineExtension,
  GenerationTask,
  getCurrentSystemMessage,
  hook,
  LiveDoc,
  WorkerRuntime,
  type Message,
  type CompactionResult,
  type TaskId,
} from "@earendil-works/pi-roam/v1/worker";
import {
  answered,
  switchedTools,
  switchesTools,
  defineTool,
  HarnessPlugins,
  SessionHarness,
  SessionSettings,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { SessionModels } from "@earendil-works/pi-roam/v1/providers";
import { stopConversation } from "@earendil-works/pi-roam/v1/worker/sessions";
import type { MentionTypeName } from "@earendil-works/pi-roam/v1/mentions";
import { Control, Relay, FileTools, switches } from "../own.ts";
import { imessagePlugin as imessage } from "../plugin.ts";
import { finalReply, onlyChat, safetyNotice } from "./routing.ts";
import { compactionReply } from "./compaction.ts";
import { formatStatus, summarizeContext } from "./status.ts";

export default defineFacet((host, facet) => {
  host.serve(
    Control,
    (_, _principal, _admitted, self) => {
      const harness = self.registry(SessionHarness);
      const settings = self.registry(SessionSettings);
      const session = self.registry(WorkerRuntime).value.session;
      return {
        images: async ({ text, sender, requestId, images }, ctx) => {
          const open = await until(harness, (v) => v !== undefined, ctx);
          if (!open) throw Error("No harness");
          const label = "iMessage images";
          const said = text + "\n@" + label;
          await open.submit(
            undefined,
            {
              text: said,
              whenBusy: "steer",
              author: { kind: "plugin", plugin: imessage.name, name: sender },
              requestId: `inputs:plugin:${imessage.name}:${requestId}`,
              mentions: async () => ({
                text: said,
                mentions: [
                  {
                    mention: {
                      type: imessage.id("image") as MentionTypeName,
                      subject: null,
                      label,
                      at: text.length + 1,
                      end: said.length,
                      outcome: "expanded",
                    },
                    content: images.map((i) => ({
                      ...i,
                      type: "image" as const,
                    })),
                  },
                ],
              }),
            },
            ctx,
          );
          return null;
        },
        command: async ({ action }, ctx) => {
          const open = await until(harness, (v) => v !== undefined, ctx);
          if (!open) throw Error("No harness");
          await open.ready(ctx);
          const current = settings.value;
          if (!current?.known) throw Error("Missing session");
          const id = conversationId(current.main);
          const buildStatus = async (includeSafetyNotice: boolean) => {
            const conversation = await open.durable.conversation(id, ctx);
            const [live, view, agent] = await Promise.all([
              includeSafetyNotice
                ? open.durable.snapshot(LiveDoc, id, ctx)
                : undefined,
              conversation?.context(ctx),
              conversation?.agent(ctx),
            ]);
            const choice =
              current.conversations.get(current.main)?.model ?? current.model;
            const providerId = agent?.model?.provider ?? choice?.provider;
            const modelId = agent?.model?.modelId ?? choice?.model;
            const thinkingLevel =
              agent?.thinkingLevel ?? choice?.thinking ?? "off";
            let providerName: string | undefined;
            let contextWindow: number | undefined;
            if (providerId && modelId) {
              try {
                const models = await ctx.get(SessionModels, {
                  workspace: session,
                  agents: "own",
                });
                const rows = (await models.list?.({}, ctx)) ?? [];
                const row = rows.find((r) => r.provider === providerId);
                providerName = row?.name || row?.providerName;
                contextWindow = row?.models.find(
                  (m) => m.model === modelId,
                )?.contextWindow;
              } catch {
                // Keep status available even if model catalog lookup fails transiently.
              }
            }
            const modelLabel = modelId
              ? providerName
                ? `${providerName}/${modelId}`
                : modelId
              : "unset";
            let fallbackSystem: Message | undefined;
            if (
              view &&
              !getCurrentSystemMessage(view.messages) &&
              view.head &&
              conversation
            ) {
              const head = view.head.id;
              const before = (
                await conversation.entries({ maxEntryId: head }, 2, undefined, ctx)
              ).items.find((entry) => entry.id !== head);
              if (before) {
                fallbackSystem = getCurrentSystemMessage(
                  (await conversation.context(ctx, { at: before.id })).messages,
                );
              }
            }
            const status = formatStatus({
              ...summarizeContext(view, fallbackSystem),
              contextWindow,
              modelLabel,
              thinkingLevel,
            });
            if (!includeSafetyNotice) return status;
            const first = live?.runFailure?.first;
            if (live?.run || first === undefined) return status;
            const notice = await safetyNotice(
              live?.runFailure,
              async (cursor) =>
                open.durable.commit(
                  (tx) =>
                    tx.scanEntries(
                      {
                        conversationId: id,
                        minEntryId: first,
                        order: "ascending",
                      },
                      100,
                      cursor,
                    ),
                  ctx,
                ),
              imessage.name,
            );
            return status + notice;
          };
          if (action === "status") {
            return { text: await buildStatus(true) };
          }
          if (action !== "compact")
            await stopConversation(open, current.main, ctx);
          if (action === "stop") return { text: "Stopped." };
          const conversation = await open.durable.conversation(id, ctx);
          if (!conversation) throw Error("Missing conversation");
          if (action === "compact") {
            const live = await open.durable.snapshot(LiveDoc, id, ctx);
            if (live?.compactions?.some((c) => c.trigger === "manual"))
              return { text: "Context compaction is already running." };
            return { task: await conversation.compact(undefined, ctx) };
          }
          await conversation.reset(undefined, ctx);
          return { text: await buildStatus(false) };
        },
        waitForCompaction: async ({ task }, ctx) => {
          const open = await until(harness, (v) => v !== undefined, ctx);
          if (!open) throw Error("No harness");
          await open.ready(ctx);
          const result = await open.durable.waitForTask(
            task as TaskId<CompactionResult>,
            ctx,
          );
          const text = await compactionReply(result.state.outcome, async (id) => {
            const write = await open.durable.submission(id, ctx);
            return (await write?.wait(ctx))?.status === "done";
          });
          return { text };
        },
      };
    },
    {
      admit: (_, p: PiRoamPrincipal) =>
        constant(p.kind === "server" ? allow({}) : deny("Server only")),
    },
  );

  const staged = new Set<string>();
  let mainSession: (
    key: ReturnType<typeof conversationKey>,
  ) => SessionId | undefined = () => undefined;
  const sendFile = defineTool({
    name: agentTool(FileTools.name, "send_file"),
    description:
      "Prepare one file by basename from workspace/outgoing/<session ID>/ for the bound Messages chat. Only an authorized nonempty final reply sends it. Never claim delivery in advance.",
    scope: "main",
    parameters: obj({ name: str({ min: 1, max: 255 }) }),
    structuredOutputSchema: obj({ ok: bool(), detail: str() }),
    execute: async ({ name }, api, context) => {
      const session = mainSession(conversationKey(api.conversationId));
      const live = await api.snapshot(LiveDoc, api.conversationId, context);
      const first = live?.run?.first;
      if (
        !session ||
        first === undefined ||
        !(await api.commit(
          (tx) =>
            onlyChat(
              (cursor) =>
                tx.scanEntries(
                  {
                    conversationId: api.conversationId,
                    minEntryId: first,
                    order: "ascending",
                  },
                  100,
                  cursor,
                ),
              imessage.name,
            ),
          context,
        ))
      )
        return answered({
          ok: false,
          detail: "Only Messages input is eligible",
        });
      staged.add(String(first));
      return answered(
        await chord(
          async (ctx) =>
            (await ctx.get(Relay, { session })).stage(
              { name, run: String(first) },
              ctx,
            ),
          context,
        ),
      );
    },
  });
  switchedTools(facet, FileTools, [sendFile]);
  switchesTools(facet, FileTools, {
    names: switches,
    description: "Prepare authorized iMessage attachments.",
    seed: "iMessage attachments",
    scope: "main",
  });
  contribute(host, imessage.id("routing"), (self) => {
    const session = self.registry(WorkerRuntime).value.session;
    const settings = self.registry(SessionSettings);
    mainSession = (key) => {
      const current = settings.value;
      return current?.known && !current.ended && current.main === key
        ? session
        : undefined;
    };
    self.contribute(HarnessPlugins, [
      defineExtension({
        name: imessage.id("reply"),
        hooks: [
          hook(GenerationTask, {
            onRunEnd: async (end, api, context) => {
              if (
                !mainSession(conversationKey(api.conversationId)) ||
                end.first === undefined
              )
                return;
              const run = String(end.first);
              const text = await finalReply(end, api, context, imessage.name);
              if (text && end.kind === "answered") {
                await chord(
                  async (ctx) =>
                    (await ctx.get(Relay, { session })).ended(
                      { entry: String(end.answer), text, run },
                      ctx,
                    ),
                  context,
                );
              } else if (staged.has(run)) {
                await chord(
                  async (ctx) =>
                    (await ctx.get(Relay, { session })).discard({ run }, ctx),
                  context,
                );
              }
              staged.delete(run);
            },
          }),
        ],
      }),
    ]);
  });
});
