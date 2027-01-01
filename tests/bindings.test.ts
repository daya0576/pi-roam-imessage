import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Bindings } from "../Server/bindings.ts";
import {
  allowed,
  configuration,
  enabled,
  sameStorage,
  type Network,
} from "../Server/config.ts";

const direct = "iMessage;-;+15550100000";
const group = "iMessage;+;chat123";
const sms = "SMS;-;+15550100001";
const project = crypto.randomUUID();

test("legacy allowlist priority: exact rules precede wildcards, blacklist wins ties", () => {
  for (const whitelist of [[], [direct], ["*"], [direct, "*"]]) {
    for (const blacklist of [[], [direct], ["*"], [direct, "*"]]) {
      const rules = { whitelist, blacklist };
      const expected = blacklist.includes(direct)
        ? false
        : whitelist.includes(direct)
          ? true
          : blacklist.includes("*")
            ? false
            : whitelist.includes("*");
      assert.equal(enabled(rules, direct), expected);
      assert.equal(
        enabled(rules, group),
        whitelist.includes("*") && !blacklist.includes("*"),
      );
    }
  }
});

test("configuration parses legacy chatAllowlist + richText, single-binding, off, and rejects malformed inputs", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "imsg-cfg-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const set = (c: unknown) => {
    writeFileSync(join(dir, "config.json"), JSON.stringify(c));
    return configuration(dir);
  };
  assert.equal(configuration(dir), undefined);
  assert.equal(set({ mode: "off" }), undefined);
  // Missing project file fails closed for chatAllowlist mode.
  assert.throws(() => set({ chatAllowlist: {} }));
  writeFileSync(join(dir, "project"), project);
  const full = set({
    chatAllowlist: { whitelist: [direct, sms], blacklist: ["*"] },
    richText: { enabled: true, markdown: false },
  }) as Network;
  assert.deepEqual(full, {
    mode: "live",
    project,
    chatAllowlist: { whitelist: [direct, sms], blacklist: ["*"] },
    richText: { enabled: true, markdown: false },
  });
  assert.ok(allowed(full, direct));
  assert.ok(allowed(full, sms));
  assert.ok(!allowed(full, group));
  assert.deepEqual(set({ chatAllowlist: {} }), {
    mode: "live",
    project,
    chatAllowlist: { whitelist: [], blacklist: ["*"] },
    richText: { enabled: false, markdown: true },
  });
  // Allowlist edits stay on the same storage (in-place reload).
  assert.ok(
    sameStorage(full, {
      ...full,
      chatAllowlist: { whitelist: [group], blacklist: ["*"] },
    }),
  );
  assert.ok(!sameStorage(full, { ...full, mode: "fixture" }));

  // Single-chat binding compatibility.
  const session = crypto.randomUUID();
  const single = set({ mode: "fixture", chat: direct, session, start: 0 });
  assert.equal(single?.mode, "fixture");
  assert.ok(single && allowed(single, direct));
  assert.ok(single && !allowed(single, group));

  for (const invalid of [
    { chatAllowlist: { blacklist: "*" } },
    { chatAllowlist: { whitelist: [1] } },
    { chatAllowlist: {}, mode: "probe" },
    { chat: direct, chatAllowlist: {} },
    { mode: "probe", chat: direct, session, start: 0 },
    { mode: "live", chat: direct, session, start: -1 },
  ])
    assert.throws(() => set(invalid));
});

test("Bindings persists 1-to-1 chat <-> session mappings and updates on rebind", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const bindings = new Bindings(db);
    assert.equal(bindings.sessionForChat(direct), undefined);
    bindings.ensureBound(direct, "s1");
    assert.equal(bindings.sessionForChat(direct), "s1");
    assert.equal(bindings.chatForSession("s1"), direct);
    assert.throws(() => bindings.ensureBound(direct, "s2"), /already bound/);
    // Explicit rebind (e.g. after archived session replacement) updates cleanly.
    bindings.bind(direct, "s2");
    assert.equal(bindings.sessionForChat(direct), "s2");
    assert.equal(bindings.chatForSession("s1"), undefined);
    assert.equal(bindings.chatForSession("s2"), direct);
  } finally {
    db.close();
  }
});
