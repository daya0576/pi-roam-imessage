import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { prepareAttachments } from "../Server/imessage/attachments.ts";
import { finalReply } from "../Worker/routing.ts";
import { INPUT_ENTRY } from "@earendil-works/pi-roam/v1/harness";
import { BACKGROUND_CONTEXT } from "@earendil-works/pi-roam/v1";
import type { RunEnd, RunEndApi } from "@earendil-works/pi-roam/v1/worker";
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
test("an imported shared database gains file support without reopening legacy stores", async (t) => {
  const { dir, config } = setup(t);
  const db = new DatabaseSync(join(dir, "fixture.sqlite"));
  db.exec(`CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT);
    INSERT INTO meta VALUES('imported','1');
    CREATE TABLE outbox(id TEXT PRIMARY KEY,chat TEXT,text TEXT,status TEXT,baseline INTEGER);
    INSERT INTO outbox VALUES('old','fixture','hello','sent',0)`);
  db.close();
  // A second import would fail on this obsolete, empty bindings database.
  new DatabaseSync(join(dir, "fixture-bindings.sqlite")).close();
  const bridge = new Bridge(config, dir);
  try {
    const row = bridge.db.prepare(
      "SELECT text,filename,expected FROM outbox WHERE id='old'",
    ).get();
    assert.equal(row?.text, "hello");
    assert.equal(row?.filename, null);
    assert.equal(row?.expected, null);
  } finally {
    await bridge.close();
  }
});

test("single-chat upgrade takes higher legacy cursor once and does not replay old commands", async (t) => {
  const { dir, f } = setup(t);
  const session = crypto.randomUUID();
  const c: Binding = {
    mode: "fixture",
    chat,
    session,
    richText: defaultRichText,
    start: 0,
  };
  f.add("/new");
  f.add("old");
  f.add("fresh");
  const db = new DatabaseSync(join(dir, `fixture-${session}.sqlite`));
  db.exec(
    `CREATE TABLE receiver(chat TEXT,cursor INTEGER);INSERT INTO receiver VALUES('${chat}',2);CREATE TABLE outbox(id TEXT PRIMARY KEY,text TEXT,status TEXT,baseline INTEGER);INSERT INTO outbox VALUES('answer:1','done','simulated',0)`,
  );
  db.close();
  const shared = new DatabaseSync(join(dir, "fixture.sqlite"));
  shared.exec(
    `CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT); INSERT INTO meta VALUES('cursor','1');CREATE TABLE outbox(id TEXT PRIMARY KEY,chat TEXT,text TEXT,status TEXT,baseline INTEGER)`,
  );
  shared.close();
  const b = new Bridge(c, dir);
  assert.equal(b.cursor(), 2);
  const sent: string[] = [];
  await b.receive(
    {
      ensureSession: async () => session,
      send: async (_, text) => {
        sent.push(text);
      },
      command: async () => {
        sent.push("replayed");
        return "";
      },
    },
    () => true,
  );
  assert.deepEqual(sent, ["fresh"]);
  b.relay(session, "1", "duplicate");
  assert.equal(b.db.prepare("SELECT count(*) n FROM outbox").get()?.n, 1);
  await b.close();
  const again = new Bridge(c, dir);
  assert.equal(again.cursor(), 3);
  await again.close();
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
  const check = (second: unknown, text = "ok", e = end) =>
    finalReply(
      e,
      {
        entry: async () => ({
          model: [{ role: "assistant", content: [{ type: "text", text }] }],
        }),
        entries: async (_: unknown, _n: number, cursor: unknown) =>
          cursor ? { items: [second] } : { items: [plugin], next: "next" },
      } as unknown as RunEndApi,
      BACKGROUND_CONTEXT,
      "test",
    );
  assert.equal(await check(plugin), "ok");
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
test("multi-chat upgrade catches up a lagging receiver and skips rows admitted ahead of discovery", async (t) => {
  const { dir, config, f } = setup(t);
  f.add("already");
  f.add("missed");
  f.add("already group", 2);
  f.add("fresh");
  const store = new DatabaseSync(join(dir, "fixture-bindings.sqlite"));
  store.exec(
    `CREATE TABLE discovery(project TEXT,cursor INTEGER);CREATE TABLE bindings(chat TEXT,session TEXT);`,
  );
  store.prepare("INSERT INTO discovery VALUES(?,2)").run(config.project);
  for (const c of [chat, group]) {
    const session = crypto.randomUUID();
    store.prepare("INSERT INTO bindings VALUES(?,?)").run(c, session);
    const old = new DatabaseSync(join(dir, `fixture-${session}.sqlite`));
    old.exec(
      `CREATE TABLE receiver(chat TEXT,cursor INTEGER);CREATE TABLE outbox(id TEXT PRIMARY KEY,text TEXT,status TEXT,baseline INTEGER)`,
    );
    old.prepare("INSERT INTO receiver VALUES(?,?)").run(c, c === chat ? 1 : 3);
    old.close();
  }
  store.close();
  const b = new Bridge(config, dir);
  const sent: string[] = [];
  await b.receive(
    {
      ensureSession: async (c) => b.bindings.sessionForChat(c)!,
      command: async () => "",
      send: async (_, text) => {
        sent.push(text);
      },
    },
    () => true,
  );
  assert.deepEqual(sent, ["missed", "fresh"]);
  await b.close();
});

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
