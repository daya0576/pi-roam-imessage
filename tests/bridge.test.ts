import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { prepareAttachments } from "../Server/imessage/attachments.ts";
import { finalReply, safetyNotice } from "../Worker/routing.ts";
import {
  formatStatus,
  formatWindow,
  summarizeContext,
} from "../Worker/status.ts";
import { INPUT_ENTRY } from "@earendil-works/pi-roam/v1/harness";
import { BACKGROUND_CONTEXT } from "@earendil-works/pi-roam/v1";
import {
  CompactionEntry,
  type ContextView,
  type RunEnd,
  type RunEndApi,
} from "@earendil-works/pi-roam/v1/worker";
import { png } from "./fixture.ts";

import assert from "node:assert/strict";
import {
  mkdirSync,
  writeFileSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Bridge, formatIncoming, type Dispatch } from "../Server/bridge.ts";
import type { Binding, Network } from "../Server/config.ts";
import { body, Messages } from "../Server/imessage/database.ts";
import {
  parseMarkdownToSpans,
  renderRichText,
  pasteRichText,
} from "../Server/imessage/rich-text.ts";
import { createSelfEchoFilter } from "../Server/imessage/self-echo.ts";
import { chatTitle, destination } from "../Server/imessage/sender.ts";
import { eligible } from "../Worker/routing.ts";
import { fixture } from "./fixture.ts";

const defaultRichText = { enabled: false, markdown: true };

test("relay accepts single or multi-sender iMessage runs and rejects mixed or silent runs", () => {
  const alice = { kind: "plugin", plugin: "test", name: "+15550100000" };
  const bob = { kind: "plugin", plugin: "test", name: "+15550100001" };
  assert.ok(eligible([alice, bob], "test", "yes"));
  for (const mixed of [
    [],
    [alice, { kind: "person" }],
    [{ kind: "agent" }],
    [alice, { ...alice, plugin: "another" }],
  ])
    assert.ok(!eligible(mixed, "test", "no"));
  for (const text of ["", "  ", "NO_REPLY\n"])
    assert.ok(!eligible([alice], "test", text));
});

test("attributedBody decodes UTF-8, 2-byte lengths, \\ufffc fallback, and rejects truncated payloads", () => {
  const makeBlob = (text: string, lenOverride?: number) => {
    const raw = Buffer.from(text, "utf8");
    const len = lenOverride ?? raw.length;
    const header =
      len < 0x80
        ? Buffer.from([len])
        : Buffer.from([0x81, len & 0xff, (len >> 8) & 0xff]);
    return Buffer.concat([Buffer.from("NSString+"), header, raw]);
  };
  assert.equal(body({ text: null, attributedBody: makeBlob("你好") }), "你好");
  assert.equal(body({ text: null, attributedBody: makeBlob("你好", 9) }), "");
  // Text containing only object-replacement placeholder falls back to attributedBody.
  assert.equal(
    body({ text: "\ufffc", attributedBody: makeBlob("caption") }),
    "caption",
  );
  const longText = "a".repeat(200);
  assert.equal(
    body({ text: null, attributedBody: makeBlob(longText) }),
    longText,
  );
});

test("destination, chatTitle, rich-text spans, and self-echo filter", () => {
  assert.deepEqual(destination("iMessage;+;chat123"), {
    kind: "group",
    id: "iMessage;+;chat123",
  });
  assert.deepEqual(destination("iMessage;-;+15550100000"), {
    kind: "direct",
    id: "+15550100000",
  });
  assert.deepEqual(destination("SMS;-;+15550100001"), {
    kind: "sms",
    id: "+15550100001",
  });
  assert.throws(() => destination("unknown"));

  assert.equal(
    chatTitle({
      chat: "iMessage;+;chat123",
      displayName: "Family",
      identifier: "chat123",
    }),
    "Family",
  );
  assert.equal(
    chatTitle({
      chat: "iMessage;-;+15550100000",
      displayName: "",
      identifier: "+15550100000",
    }),
    "+15550100000",
  );

  const spans = parseMarkdownToSpans("hi **bold** ~~strike~~ __ital__");
  assert.ok(spans.some((s) => s.text === "bold" && s.bold));
  assert.ok(spans.some((s) => s.text === "strike" && s.strikethrough));
  assert.ok(spans.some((s) => s.text === "ital" && s.italic));

  const echo = createSelfEchoFilter(60_000);
  echo.remember("c1", "Hello\r\nWorld");
  assert.ok(echo.isEcho("c1", "hello\nworld"));
  // Consumed on first match so identical human follow-up passes through.
  assert.ok(!echo.isEcho("c1", "hello\nworld"));
});

test("Bridge handles cursor replay, attachments, replyTo, self-echo, commands, verification, and in-place reload", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "imsg-bridge-"));
  const f = fixture(dir);
  const group = "iMessage;+;chat123";
  f.db.prepare("UPDATE chat SET guid=? WHERE rowid=2").run(group);
  const project = crypto.randomUUID();
  const config: Network = {
    mode: "fixture",
    project,
    chatAllowlist: {
      whitelist: ["iMessage;-;fixture", group],
      blacklist: ["*"],
    },
    richText: defaultRichText,
  };
  f.add("skip-history");
  let b = new Bridge(config, dir);
  t.after(async () => {
    await b.close();
    f.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const first = f.add("hi", 1, 0, 0, { sender: 1 });
  f.add("own", 1, 1);
  f.add("reaction", 1, 0, 2000);
  f.add("replying", 2, 0, 0, {
    sender: 2,
    replyToGuid: first.guid,
    attachment: {
      filename: "/tmp/photo.jpg",
      mimeType: "image/jpeg",
    },
  });
  f.add("/status", 1);

  const sent: { session: string; text: string; sender: string; key: string }[] =
    [];
  let failOnce = true;
  const api: Dispatch = {
    ensureSession: async (chat, title) => {
      const id = chat === group ? "s-group" : "s-direct";
      b.bindings.bind(chat, id);
      assert.ok(title === "+15550100000" || title === "Family");
      return id;
    },
    send: async (session, text, sender, key) => {
      sent.push({ session, text, sender, key });
      if (session === "s-direct" && failOnce) {
        failOnce = false;
        throw Error("lost ack");
      }
    },
    command: async (_session, action) => `cmd:${action}`,
  };

  // Discovery advances, but only the failed chat retains its two unacknowledged rows.
  await b.receive(api, () => true);
  assert.equal(b.cursor(), 6);
  assert.equal(b.db.prepare("select count(*) as n from inbox").get()?.n, 2);
  assert.ok(sent.some((s) => s.session === "s-group"));
  await b.close();

  // Reopen: retries with identical requestId and processes all remaining rows.
  b = new Bridge(config, dir);
  await b.receive(api, () => true);
  assert.equal(sent.length, 3);
  const direct = sent.filter((s) => s.session === "s-direct");
  assert.equal(direct[0].key, direct[1].key);
  assert.equal(direct[0].sender, "+15550100000");
  const received = sent.find((s) => s.session === "s-group")!;
  assert.equal(received.sender, "+15550100001");
  assert.equal(
    received.text,
    formatIncoming("replying", null, [
      { path: "[Attachment unavailable]", mimeType: null },
    ]),
  );
  assert.equal(b.messages.replyToText("iMessage;-;fixture", first.guid), "hi");
  assert.equal(b.messages.replyToText(group, first.guid), null);
  // Relay, dedupe, NO_REPLY suppression, simulated flush, and self-echo drop.
  assert.ok(b.relay("s-direct", "e1", "reply\r\nline2"));
  assert.ok(b.relay("s-direct", "e1", "duplicate"));
  b.outbox.enqueue("b", "iMessage;-;fixture", "NO_REPLY");
  await b.outbox.flush();
  assert.deepEqual(
    b.db
      .prepare("SELECT text, status FROM outbox ORDER BY rowid")
      .all()
      .map((r) => [r.text, r.status]),
    [
      ["cmd:status", "simulated"],
      ["reply\r\nline2", "simulated"],
    ],
  );

  // Echoed reply arriving back from self-chat is dropped automatically.
  f.add("reply\nline2", 1, 0, 0);
  f.db.exec("UPDATE message SET destination_caller_id='+15550100000'");
  await b.receive(api, () => true);
  assert.equal(sent.length, 3);

  // Normalized verification matches CRLF vs LF.
  const baseline = b.messages.max();
  f.add("reply\nline2", 1, 1);
  assert.ok(
    !b.messages.verified("iMessage;-;fixture", baseline, "reply\r\nline2"),
  );
  f.db.exec("UPDATE message SET is_sent=1");
  assert.ok(
    b.messages.verified("iMessage;-;fixture", baseline, "reply\r\nline2"),
  );

  const folder = join(dir, "workspace", "outgoing", "s-direct");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "report.pdf"), "test");
  symlinkSync(join(folder, "report.pdf"), join(folder, "link.pdf"));
  for (const path of [
    "../config.json",
    "/tmp/report.pdf",
    "link.pdf",
    ".env",
    "missing.pdf",
  ])
    await assert.rejects(b.outbox.stage("s-direct", "r", path));
  await b.outbox.stage("s-direct", "r", "report.pdf");
  await b.outbox.stage("s-direct", "r", "report.pdf");
  assert.equal(
    b.db
      .prepare("SELECT count(*) n FROM outbox WHERE filename IS NOT NULL")
      .get()?.n,
    0,
  );
  b.relay("s-direct", "e3", "file", "r");
  b.relay("s-direct", "e3", "file", "r");
  await b.outbox.flush();
  assert.equal(
    b.db
      .prepare(
        "SELECT count(*) n FROM outbox WHERE filename IS NOT NULL AND status='simulated'",
      )
      .get()?.n,
    1,
  );
  b.relay("s-group", "e4", "ok");
  await b.outbox.flush();
  f.add("ok", 2);
  await b.receive(api, () => true);
  assert.equal(sent.at(-1)?.text, "ok");
  // In-place config update blocks a chat without closing SQLite.
  b.config = {
    ...config,
    chatAllowlist: { whitelist: [group], blacklist: ["*"] },
  };
  assert.equal(b.relay("s-direct", "e2", "blocked"), false);
  assert.equal(b.relay("s-group", "e2", "still-allowed"), true);
});

test("Messages gracefully reads legacy minimal fixture.db without handle or attachment tables", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "imsg-min-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "fixture.db");
  const raw = new DatabaseSync(dbPath);
  raw.exec(`
    CREATE TABLE chat(guid TEXT);
    INSERT INTO chat VALUES ('iMessage;-;fixture');
    CREATE TABLE message(guid TEXT, text TEXT, attributedBody BLOB,
      cache_has_attachments INTEGER DEFAULT 0, is_from_me INTEGER DEFAULT 0,
      associated_message_type INTEGER DEFAULT 0, item_type INTEGER DEFAULT 0,
      is_sent INTEGER DEFAULT 0, error INTEGER DEFAULT 0);
    CREATE TABLE chat_message_join(chat_id INTEGER, message_id INTEGER);
    INSERT INTO message(guid, text) VALUES ('g1', 'hello');
    INSERT INTO chat_message_join VALUES (1, 1);
  `);
  raw.close();

  const msgs = new Messages(dbPath);
  t.after(() => msgs.close());
  const rows = msgs.discover(0).map((r) => msgs.message(r.id, r.chat)!);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].text, "hello");
  assert.equal(rows[0].sender, null);
  assert.deepEqual(msgs.attachments(rows[0].id), []);
  // Also confirm single-binding Bridge opens cleanly on minimal schema.
  const binding: Binding = {
    mode: "fixture",
    chat: "iMessage;-;fixture",
    session: crypto.randomUUID(),
    start: 0,
    richText: defaultRichText,
  };
  const b = new Bridge(binding, dir);
  t.after(() => b.close());
  assert.equal(b.cursor(), 0);
});

const chat = "iMessage;-;fixture";
const group = "iMessage;+;chat123";
function setup(t: import("node:test").TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "imsg-test-"));
  const f = fixture(dir);
  f.db.prepare("UPDATE chat SET guid=? WHERE rowid=2").run(group);
  const config: Network = {
    mode: "fixture",
    project: crypto.randomUUID(),
    richText: defaultRichText,
    chatAllowlist: { whitelist: ["*"], blacklist: [] },
  };
  t.after(() => {
    f.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, f, config };
}
test("/compact lets /stop through and replies only after settlement", async (t) => {
  const { dir, f, config } = setup(t);
  const bridge = new Bridge(config, dir);
  t.after(() => bridge.close());
  const pending = Promise.withResolvers<string>();
  const api: Dispatch = {
    ensureSession: async () => "session",
    send: async () => assert.fail("command sent to model"),
    command: async (_, action) => {
      if (action === "compact") return { completion: pending.promise };
      if (action === "stop") return "Stopped.";
      throw Error("PRIVATE_DETAIL");
    },
  };
  const replies = () => bridge.db
    .prepare("SELECT text FROM outbox ORDER BY rowid")
    .all().map((row) => row.text);
  f.add("/compact");
  f.add("/stop");
  await bridge.receive(api, () => true);
  assert.deepEqual(replies(), ["Stopped."]);
  pending.resolve("Context compaction cancelled.");
  await pending.promise;
  assert.deepEqual(replies(), ["Stopped.", "Context compaction cancelled."]);
  f.add("/status");
  await bridge.receive(api, () => true);
  assert.equal(replies().at(-1), "Could not confirm the command result. Check /status.");
});

test("A is stalled across polls, B advances beyond a page, A resumes once in order after restart", async (t) => {
  const { dir, f, config } = setup(t);
  let b = new Bridge(config, dir);
  const gate = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const sent: string[] = [];
  let errors = 0;
  const api: Dispatch = {
    ensureSession: async (c) => c,
    command: async () => "",
    send: async (s, text) => {
      if (s === group) {
        await gate.promise;
        throw Error("offline");
      }
      sent.push(text);
      if (text === "B2") ready.resolve();
    },
    onError: () => errors++,
  };
  f.add("A1", 2);
  f.add("B1");
  b.poll(api, () => true);
  for (let i = 2; i <= 28; i++) f.add("A" + i, 2);
  f.add("B2");
  await new Promise((r) => setImmediate(r));
  b.poll(api, () => true);
  b.poll(api, () => true);
  await ready.promise;
  assert.deepEqual(sent, ["B1", "B2"]);
  gate.resolve();
  await b.close();
  assert.equal(errors, 1);
  b = new Bridge(config, dir);
  api.send = async (_, text) => {
    sent.push(text);
  };
  await b.receive(api, () => true);
  await b.receive(api, () => true);
  await b.receive(api, () => true);
  assert.deepEqual(
    sent.slice(2),
    Array.from({ length: 28 }, (_, i) => "A" + (i + 1)),
  );
  assert.equal(b.db.prepare("SELECT count(*) n FROM inbox").get()?.n, 0);
  await b.close();
});
test("restart reconciles rendered text and files by recipient, baseline, exact name and send status", async (t) => {
  const { dir, f, config } = setup(t);
  const b = new Bridge(config, dir);
  const base = f.add("old", 1, 1, 0, {
    attachment: { filename: "/tmp/report.pdf" },
  }).id;
  f.add("new", 2, 1, 0, { attachment: { filename: "/tmp/report.pdf" } });
  f.add("hello", 1, 1);
  f.add("file", 1, 1, 0, { attachment: { filename: "/tmp/a_b.pdf" } });
  f.db.exec("UPDATE message SET is_sent=1");
  assert.equal(b.messages.attachmentStatus(chat, base, "report.pdf"), null);
  assert.equal(b.messages.attachmentStatus(chat, base, "a%b.pdf"), null);
  for (const [id, text, file, expected] of [
    ["1", "**hello**", null, "hello"],
    ["2", "file", "a_b.pdf", null],
    ["3", "missing", "report.pdf", null],
  ])
    b.db
      .prepare(
        "INSERT INTO outbox(id,chat,text,status,baseline,filename,expected) VALUES(?,?,?,'sending',?,?,?)",
      )
      .run(id, chat, text, base, file, expected);
  await b.close();
  const next = new Bridge(config, dir);
  await next.outbox.flush();
  assert.deepEqual(
    next.db
      .prepare("SELECT status FROM outbox ORDER BY id")
      .all()
      .map((r) => r.status),
    ["sent", "sent", "uncertain"],
  );
  await next.close();
});
test(
  "image bytes archived, HEIC and large images normalized, invalid input isolated",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const { dir } = setup(t);
    const root = join(dir, "fixture-attachments");
    mkdirSync(root);
    const raw = join(root, "small.png");
    writeFileSync(raw, png);
    const large = join(root, "large.png"),
      heic = join(root, "photo.heic");
    execFileSync("/usr/bin/sips", ["-z", "1100", "1100", raw, "--out", large]);
    execFileSync("/usr/bin/sips", [
      "-s",
      "format",
      "heic",
      large,
      "--out",
      heic,
    ]);
    writeFileSync(join(root, "bad.heic"), "not a picture");
    const result = await prepareAttachments(
      [raw, large, heic, join(root, "bad.heic")].map((path) => ({
        path,
        mimeType: "image/" + path.split(".").at(-1),
      })),
      dir,
      "fixture",
      "s",
      1,
    );
    assert.deepEqual(
      result.images.map((i) => i.mimeType),
      ["image/png", "image/jpeg", "image/jpeg"],
    );
    assert.deepEqual(readFileSync(result.files[0].path), png);
    const preview = join(dir, "scaled.jpg");
    writeFileSync(preview, Buffer.from(result.images[2].data, "base64"));
    assert.match(
      execFileSync("/usr/bin/sips", ["-g", "pixelWidth", preview], {
        encoding: "utf8",
      }),
      /pixelWidth: 1024/,
    );
  },
);
test("status explains safety blocks only for chat inputs and omits raw details", async () => {
  const failure = {
    reason: "model_error",
    detail: "This request was blocked by our safety systems. PRIVATE_DETAIL",
  };
  const read = (kind: string) => (async () => ({
    items: [{ kind: INPUT_ENTRY, data: { author: { kind, plugin: "test" } } }],
  })) as unknown as Parameters<typeof safetyNotice>[1];
  const notice = await safetyNotice(failure, read("plugin"), "test");
  assert.match(notice, /safety checks.*\/new/);
  assert.doesNotMatch(notice, /PRIVATE_DETAIL/);
  assert.equal(await safetyNotice(failure, read("person"), "test"), "");
  assert.equal(await safetyNotice({ ...failure, detail: "timeout" }, read("plugin"), "test"), "");
});

test("status formatting uses plain two-line stats, estimates after reset/compaction, and omits emojis", () => {
  assert.equal(formatWindow(500), "500");
  assert.equal(formatWindow(128000), "128k");
  assert.equal(formatWindow(500000), "500k");

  assert.equal(
    formatStatus({
      userMessages: 3,
      contextTokens: 1408,
      estimated: false,
      contextWindow: 128000,
      modelLabel: "github-copilot/gpt-5-mini",
      thinkingLevel: "minimal",
    }),
    "3 msgs · 1.1% / 128k\ngithub-copilot/gpt-5-mini · minimal",
  );
  assert.equal(
    formatStatus({
      userMessages: 0,
      contextTokens: 0,
      estimated: true,
      contextWindow: 128000,
      modelLabel: "faux/faux-1",
      thinkingLevel: "high",
    }),
    "0 msgs · ~0.0% / 128k\nfaux/faux-1 · high",
  );
  assert.equal(
    formatStatus({
      userMessages: 0,
      contextTokens: 0,
      estimated: true,
    }),
    "0 msgs\nunset · off",
  );

  assert.deepEqual(summarizeContext(undefined), {
    userMessages: 0,
    contextTokens: 0,
    estimated: true,
  });

  const assistantMsg = {
    role: "assistant" as const,
    stopReason: "stop" as const,
    content: [{ type: "text" as const, text: "done" }],
    usage: {
      input: 1200,
      output: 300,
      cacheRead: 800,
      cacheWrite: 0,
      totalTokens: 2300,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
  const userMsg = { role: "user" as const, content: "hello" };
  const activeView = {
    head: undefined,
    entries: [
      { id: 1, kind: INPUT_ENTRY },
      { id: 2, kind: "pi.assistant" },
    ],
    contributions: [[userMsg], [assistantMsg]],
    messages: [userMsg, assistantMsg],
  } as unknown as ContextView;
  assert.deepEqual(summarizeContext(activeView), {
    userMessages: 1,
    contextTokens: 2300,
    estimated: false,
  });

  const resetView = {
    head: { id: 5, kind: "pi.reset" },
    entries: [{ id: 5, kind: "pi.reset" }],
    contributions: [[]],
    messages: [],
  } as unknown as ContextView;
  const fallbackSystem = {
    role: "system" as const,
    content: "System prompt text for reset estimate",
    timestamp: 1,
  };
  const resetSummary = summarizeContext(resetView, fallbackSystem);
  assert.equal(resetSummary.userMessages, 0);
  assert.equal(resetSummary.estimated, true);
  assert.ok(resetSummary.contextTokens > 0);

  const compactedView = {
    head: { id: 10, kind: CompactionEntry.kind },
    entries: [{ id: 10, kind: CompactionEntry.kind }],
    contributions: [[{ role: "user", content: "summary text" }]],
    messages: [{ role: "user", content: "summary text" }],
  } as unknown as ContextView;
  const compactedSummary = summarizeContext(compactedView);
  assert.equal(compactedSummary.userMessages, 0);
  assert.equal(compactedSummary.estimated, true);
  assert.ok(compactedSummary.contextTokens > 0);
});

test("end hook checks all pages and rejects web, unknown, aborted, empty and tool-only runs", async () => {
  const end = {
    kind: "answered",
    reason: "answer",
    first: 1,
    last: 3,
    answer: 3,
  } as RunEnd;
  const plugin = {
    kind: INPUT_ENTRY,
    data: { author: { kind: "plugin", plugin: "test" } },
  };
  const summary = { kind: CompactionEntry.kind, model: [{ role: "user" }] };
  const check = (second: unknown, text = "ok", e = end) =>
    finalReply(
      e,
      {
        entry: async () => ({
          model: [{ role: "assistant", content: [{ type: "text", text }] }],
        }),
        entries: async (_: unknown, _n: number, cursor: unknown) =>
          cursor ? { items: [second] } : { items: [plugin, summary], next: "next" },
      } as unknown as RunEndApi,
      BACKGROUND_CONTEXT,
      "test",
    );
  assert.equal(await check(plugin), "ok");
  assert.equal(await check(summary), "ok");
  for (const a of [
    { kind: INPUT_ENTRY, data: { author: { kind: "person" } } },
    { kind: "pi.user" },
    { kind: "custom", model: [{ role: "user" }] },
  ])
    assert.equal(await check(a), undefined);
  for (const text of ["", " NO_REPLY "])
    assert.equal(await check(plugin, text), undefined);
  for (const other of [
    { kind: "unanswered" },
    { ...end, cut: "aborted" },
    { ...end, reason: "terminate" },
  ])
    assert.equal(await check(plugin, "ok", other as RunEnd), undefined);
});

test(
  "RTF roundtrips Unicode and escapes on a private pasteboard",
  { skip: process.platform !== "darwin" },
  async () => {
    const input = "**粗体** __斜体__ ~~删除~~ 😄 {\\x}\nnext";
    const { plain, rtf } = renderRichText(input);
    assert.equal(plain, "粗体 斜体 删除 😄 {\\x}\nnext");
    assert.equal(
      execFileSync(
        "/usr/bin/textutil",
        ["-convert", "txt", "-stdin", "-stdout", "-format", "rtf"],
        { input: rtf, encoding: "utf8" },
      ),
      plain,
    );
    assert.equal(await pasteRichText(input, {}), "preview");
  },
);
test("queued attachment is an immutable snapshot, survives restart and is released once", async (t) => {
  const { dir, config } = setup(t);
  const s = "session";
  const b = new Bridge(config, dir);
  b.bindings.bind(chat, s);
  const folder = join(dir, "workspace", "outgoing", s),
    spool = join(dir, "fixture-files");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "file.pdf"), "approved");
  await b.outbox.stage(s, "1", "file.pdf");
  writeFileSync(join(folder, "file.pdf"), "updated");
  b.outbox.paused = true;
  b.relay(s, "a", "answer", "1");
  await b.outbox.flush();
  const queued = b.db
    .prepare("select text,status,filename from outbox order by rowid")
    .all();
  assert.deepEqual(
    queued.map((r) => r.status),
    ["pending", "pending"],
  );
  assert.equal(
    readFileSync(join(spool, String(queued[1].filename)), "utf8"),
    "approved",
  );
  await b.close();
  const next = new Bridge(config, dir);
  await next.outbox.flush();
  assert.deepEqual(readdirSync(spool), []);
  await next.outbox.stage(s, "2", "file.pdf");
  next.outbox.discard(s, "2");
  assert.deepEqual(readdirSync(spool), []);
  assert.equal(
    next.db
      .prepare("select count(*) n from outbox where status='simulated'")
      .get()?.n,
    2,
  );
  await next.close();
});
