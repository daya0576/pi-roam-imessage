import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import {
  makeThing,
  makeWorkspace,
  Things,
} from "@earendil-works/pi-roam/v1/server";
import {
  ids,
  owner,
  TEST_MODEL_PROVIDER,
  testModelProvider,
  testServer,
} from "@earendil-works/pi-roam/v1/testing";
import { SessionControl } from "@earendil-works/pi-roam/v1/sessions";
import { agentTool, type SessionId } from "@earendil-works/pi-roam/v1";
import { FileTools } from "../own.ts";
import { fixture, png } from "./fixture.ts";

async function eventually(
  check: () => boolean | Promise<boolean>,
  label: string,
) {
  for (let i = 0; i < 160; i++) {
    if (await check()) return;
    await wait(150);
  }
  assert.fail(label);
}

for (const useGroup of [false, true]) test(
  `Simulated attachment delivery in a ${useGroup ? "group with default tools" : "DM with project tools"}`,
  { timeout: 90000 },
  async (t) => {
    const root = fileURLToPath(new URL("../", import.meta.url));
    // Keep the plugin root separate from the Pi Roam dependency the test host loads.
    const stage = mkdtempSync(join(tmpdir(), "imessage-plugin-"));
    for (const file of readdirSync(root).filter(
      (f) =>
        f.endsWith(".ts") ||
        f === "plugin.json" ||
        f === "Server" ||
        f === "Worker",
    ))
      cpSync(join(root, file), join(stage, file), { recursive: true });
    t.after(() => rmSync(stage, { recursive: true, force: true }));

    // Inspect the actual model input, without touching the shipped faux provider.
    const inspect = mkdtempSync(join(tmpdir(), "imessage-observer-"));
    t.after(() => rmSync(inspect, { recursive: true, force: true }));
    writeFileSync(
      join(inspect, "plugin.json"),
      JSON.stringify({
        name: "example.observer",
        title: "Observer",
        description: "Inspect test images",
        version: "0.0.1",
      }),
    );
    writeFileSync(
      join(inspect, "worker.ts"),
      `import {contribute,defineFacet,plugin} from '@earendil-works/pi-roam/v1';
    import {defineExtension,hook,GenerationTask} from '@earendil-works/pi-roam/v1/worker';
    import {HarnessPlugins} from '@earendil-works/pi-roam/v1/worker/harness';
    const p=plugin('example.observer');
    export default defineFacet(host=>contribute(host,p.id('input'),self=>self.contribute(HarnessPlugins,[defineExtension({name:p.id('check'),hooks:[hook(GenerationTask,{beforeRequest:({messages})=>{
     if(messages.some(m=>JSON.stringify(m).includes('image-check'))&&!messages.some(m=>m.role==='user'&&Array.isArray(m.content)&&m.content.some(c=>c.type==='image'&&c.data)))throw Error('Missing image data');
    }})]})])));`,
    );
    const server = await testServer(
      { plugins: [stage, TEST_MODEL_PROVIDER, inspect], idleMs: 30000 },
      context,
    );
    t.after(() => server.close(context));

    const by = await owner(server, context);
    const pi = await server.host.root(
      async (rootCtx) => (await rootCtx.get(Things, {})).pi({}, rootCtx),
      context,
    );
    const call =
      "\u0001call codemode " +
      JSON.stringify({
        code: `return await tools.${agentTool(FileTools.name, "send_file")}({name:"ok.pdf"})`,
      });
    const provider = await testModelProvider(
      server,
      {
        workspace: pi,
        by,
        script: [
          "BRIDGE_OK",
          call,
          "IMAGE_OK",
          call,
          "LOCAL_ONLY",
          call,
          "NO_REPLY",
          "AFTER_SILENCE",
          "SUMMARY",
        ],
      },
      context,
    );
    const dir = join(server.home, ".config", "pi-roam-imessage");
    const folder = join(dir, "workspace");
    mkdirSync(folder, { recursive: true });
    const project = await server.host.root(
      async (rootCtx) =>
        makeWorkspace(
          await rootCtx.get(Things, {}),
          Project,
          {
            workspace: pi,
            name: "iMessage test",
            by: { kind: "person", person: by.person },
            input: {
              private: true,
              folder: ids.folder(folder),
              model: { provider, model: ids.model("faux-1"), thinking: "off" },
            },
          },
          rootCtx,
        ),
      context,
    );

    // Exercise both inherited defaults and an existing project override.
    if (!useGroup) await server.host.root(async (ctx) => {
      await makeThing(
        await ctx.get(Things, {}),
        FileTools,
        {
          workspace: project.workspace,
          name: "iMessage attachments",
          by: { kind: "person", person: by.person },
          input: { disabled: ["manage"] },
        },
        ctx,
      );
    }, context);
    const f = fixture(dir);
    t.after(() => f.db.close());
    const group = "iMessage;+;chat123";
    f.db.prepare("UPDATE chat SET guid=? WHERE rowid=2").run(group);
    f.add("skip history");
    writeFileSync(join(dir, "project"), project.workspace);
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        mode: "fixture",
        chatAllowlist: {
          whitelist: ["iMessage;-;fixture", group],
          blacklist: ["*"],
        },
      }),
    );

    const stateDb = join(dir, "fixture.sqlite");
    await eventually(() => existsSync(stateDb), "listener did not start");

    const active = useGroup ? 2 : 1;
    const chat = useGroup ? group : "iMessage;-;fixture";
    const other = useGroup ? "iMessage;-;fixture" : group;
    f.add("test", active);
    f.add("/status", useGroup ? 1 : 2);

    const readOutbox = () => {
      const db = new DatabaseSync(stateDb, { readOnly: true });
      try {
        return db
          .prepare("SELECT chat, text FROM outbox WHERE status='simulated'")
          .all()
          .map((r) => ({ chat: String(r.chat), text: String(r.text) }));
      } finally {
        db.close();
      }
    };

    await eventually(
      () => readOutbox().length === 2,
      "expected simulated worker and command replies",
    );
    const results = readOutbox();
    assert.equal(
      results.find((r) => r.chat === chat)?.text,
      "BRIDGE_OK",
    );
    const otherStatus = results.find((r) => r.chat === other)?.text;
    assert.ok(otherStatus);
    assert.match(
      otherStatus,
      /^0 msgs · ~0\.0% \/ 128k\n.+faux-1 · off$/,
    );

    // Confirm both sessions were persisted in the single SQLite chats table.
    const db = new DatabaseSync(stateDb, { readOnly: true });
    try {
      const bound = db.prepare("SELECT chat, session FROM chats").all();
      assert.equal(bound.length, 2);
      const session = String(
        bound.find((r) => r.chat === chat)!.session,
      );
      const outgoing = join(folder, "outgoing", session);
      mkdirSync(outgoing, { recursive: true });
      writeFileSync(join(outgoing, "ok.pdf"), "test");
      const raw = join(dir, "fixture-attachments");
      mkdirSync(raw);
      const path = join(raw, "test.png");
      writeFileSync(path, png);
      f.add("image-check", active, 0, 0, {
        attachment: { filename: path, mimeType: "image/png" },
      });
      await eventually(() => readOutbox().length >= 4, "image or file missing");
      assert.ok(
        readOutbox().some((r) => r.text === "IMAGE_OK"),
        JSON.stringify(readOutbox()),
      );
      assert.ok(
        readOutbox().some((r) => r.chat === chat && r.text === "ok.pdf"),
        JSON.stringify(readOutbox()),
      );
      const target = { session: session as SessionId };
      await server.host.root(
        async (ctx) =>
          (await ctx.get(SessionControl, target)).send(
            {
              text: "Web sends no attachment",
              requestId: crypto.randomUUID(),
              author: { kind: "person", person: by.person, name: "Tester" },
            },
            ctx,
          ),
        context,
      );
      const answered = async (text: string) =>
        server.host.root(
          async (ctx) =>
            (
              await (
                await ctx.get(SessionControl, target)
              ).answer({ entries: 10 }, ctx)
            ).answers.at(-1)?.text === text,
          context,
        );
      await eventually(() => answered("LOCAL_ONLY"), "missing local response");
      f.add("quiet", active);
      await eventually(() => answered("NO_REPLY"), "missing silent response");
      // Exceed the default 20k-token recent window with prior turns to summarize.
      f.add("continue " + "x".repeat(90_000), active);
      await eventually(
        () => readOutbox().some((r) => r.text === "AFTER_SILENCE"),
        "missing next reply",
      );
      assert.equal(readOutbox().length, 5);
      assert.equal(db.prepare("SELECT COUNT(*) n FROM drafts").get()?.n, 0);

      f.add("/compact", active);
      await eventually(() => readOutbox().length >= 6, "missing compact result");
      assert.equal(readOutbox().at(-1)?.text, "Context compaction completed.");

      f.add("/new", active);
      await eventually(
        () => readOutbox().length === 7,
        "expected /new status reply",
      );
      const resetReply = readOutbox().at(-1);
      assert.equal(resetReply?.chat, chat);
      assert.match(
        resetReply?.text ?? "",
        /^0 msgs · ~\d+\.\d+% \/ 128k\n.+faux-1 · off$/,
      );

      f.add("/compact", active);
      await eventually(() => readOutbox().length >= 8, "missing empty result");
      assert.equal(readOutbox().at(-1)?.text, "Nothing to compact yet.");
      f.add("/stop", active);
      await eventually(() => readOutbox().length >= 9, "missing stop result");
      assert.equal(readOutbox().at(-1)?.text, "Stopped.");
    } finally {
      db.close();
    }
    assert.equal(server.errors.length, 0);
  },
);
