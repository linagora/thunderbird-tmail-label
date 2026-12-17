const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");

const load = file => readFileSync(`${__dirname}/../src/${file}`, "utf8");

const NAMES = ["Customer", "Invoices", "Project Phoenix", "Équipe RH"];
const labelsOf = account => NAMES.map((displayName, i) => ({
  id: `${account}-label${i}`,
  keyword: `${account}-kw${i}`,
  displayName,
}));

// Loads the label sync against a fake Thunderbird holding one global tag list,
// like nsIMsgTagService: deleting a tag fires messages.tags.onDeleted.
function services(serverLabels) {
  const tags = new Map();
  const onDeleted = [];
  const onCreated = [];
  const created = [];
  const deleted = [];
  const browser = {
    storage: { local: { get: async () => ({}), set: async () => {} } },
    imapMetadata: {
      getImapAccounts: async () => Object.keys(serverLabels).map(id => ({ id, name: id })),
      getLabels: async id => ({ success: true, labels: serverLabels[id] }),
      putTag: async (key, name, color) => {
        key = key.toLowerCase();
        const isNew = !tags.has(key);
        tags.set(key, { key, tag: name, color: (color || tags.get(key)?.color || "").toUpperCase() });
        if (isNew) onCreated.forEach(listener => listener({ ...tags.get(key) }));
        return key;
      },
      // Like X-TMAIL-LABEL-CREATE: refused when the keyword already has a label
      createLabels: async (id, labels) => {
        if (!serverLabels[id]) return { success: false, unsupported: true, error: "no extension" };
        return {
          success: true,
          results: labels.map(label => {
            if (serverLabels[id].some(existing => existing.keyword === label.keyword)) {
              return { success: false, exists: true, error: "NO A label already exists for this keyword." };
            }
            const createdLabel = { id: label.keyword, keyword: label.keyword, displayName: label.displayName, color: label.color };
            serverLabels[id] = [...serverLabels[id], createdLabel];
            created.push([id, label.keyword]);
            return { success: true, label: createdLabel };
          }),
        };
      },
    },
    messages: {
      tags: {
        list: async () => [...tags.values()].map(t => ({ ...t })),
        delete: async key => {
          if (!tags.delete(key)) throw new Error(`Specified key does not exist: ${key}`);
          deleted.push(key);
          onDeleted.forEach(listener => listener(key));
        },
        onDeleted: { addListener: listener => onDeleted.push(listener) },
        onCreated: { addListener: listener => onCreated.push(listener) },
      },
    },
  };
  const scope = vm.createContext({ browser, console: { log() {}, warn() {}, error() {} } });
  vm.runInContext(`${load("core/constants.js")}
${load("core/label-sync.js")}
this.LabelSyncService = LabelSyncService;`, scope);
  // A tag the user creates in Thunderbird
  const createTag = async (key, tag, color = "#00FF00") => {
    tags.set(key, { key, tag, color });
    await Promise.all(onCreated.map(listener => listener({ key, tag, color })));
  };
  return { labels: scope.LabelSyncService, tags, deleted, created, createTag };
}

test("same-named labels of several accounts each keep their own tag across syncs", async () => {
  const server = { alice: labelsOf("alice"), bob: labelsOf("bob"), carol: labelsOf("carol") };
  const { labels, tags, deleted } = services(server);
  await labels.init();
  await labels.syncAll();
  await labels.syncAll();

  assert.deepEqual(deleted, []);
  for (const account of Object.keys(server)) {
    for (const label of server[account]) {
      assert.equal(tags.get(label.keyword)?.tag, label.displayName);
    }
    assert.deepEqual([...(await labels.getLabels(account)).map(l => l.displayName)], NAMES);
  }
  assert.equal(tags.size, 12);
});

test("a tag left by an older sync is replaced, but the other accounts' tags are kept", async () => {
  const server = { alice: labelsOf("alice"), bob: labelsOf("bob") };
  const { labels, tags, deleted } = services(server);
  await labels.init();
  await labels.syncAll();
  tags.set("$label1", { key: "$label1", tag: "invoices", color: "#FF0000" });
  server.bob = [...server.bob, { id: "bob-new", keyword: "bob-new", displayName: "Invoices" }];
  await labels.syncAll();

  assert.deepEqual(deleted, ["$label1"]);
  assert.equal(tags.get("alice-kw1").tag, "Invoices");
  assert.equal(tags.get("bob-kw1").tag, "Invoices");
});

test("removing a label keeps a tag that another account still uses", async () => {
  const shared = { id: "x", keyword: "shared-kw", displayName: "Shared" };
  const server = { alice: [shared], bob: [{ ...shared, id: "y" }] };
  const { labels, tags, deleted } = services(server);
  await labels.init();
  await labels.syncAll();
  server.alice = [];
  await labels.syncAll();

  assert.deepEqual(deleted, []);
  assert.ok(tags.has("shared-kw"));
  assert.equal((await labels.getLabels("bob")).length, 1);
  server.bob = [];
  await labels.syncAll();
  assert.deepEqual(deleted, ["shared-kw"]);
});

test("a label without colour gets a palette colour from its keyword, not used by another tag", async () => {
  const label = { id: "long", keyword: "long-kw", displayName: "Very long label" };
  const colours = [];
  for (let run = 0; run < 2; run++) {
    // A new background page (restart), with the tags created in another order.
    const server = { alice: run ? [label] : [{ id: "c", keyword: "c-kw", displayName: "Other" }, label] };
    const { labels, tags } = services(server);
    await labels.init();
    await labels.syncAll();
    colours.push(tags.get("long-kw").color);
  }
  assert.equal(colours[0], colours[1]);

  const { labels, tags } = services({ alice: [label] });
  await labels.init();
  tags.set("x", { key: "x", tag: "Customer", color: colours[0] });
  await labels.syncAll();
  assert.notEqual(tags.get("long-kw").color, colours[0]);
  await labels.syncAll();
  const kept = tags.get("long-kw").color;
  tags.delete("x");
  await labels.syncAll();
  assert.equal(tags.get("long-kw").color, kept);
});

test("a tag created in Thunderbird becomes a label of every synced account, but not the tags the sync writes", async () => {
  const server = { alice: labelsOf("alice"), bob: labelsOf("bob") };
  const { labels, tags, deleted, created, createTag } = services(server);
  await labels.init();
  await labels.syncAll();
  assert.deepEqual(created, [], "the tags of the server labels are not pushed back");

  await createTag("urgent", "Urgent", "#FF0000");
  assert.deepEqual(created, [["alice", "urgent"], ["bob", "urgent"]]);
  assert.equal(server.alice.at(-1).displayName, "Urgent");
  assert.equal(server.alice.at(-1).color, "#FF0000");

  // Not pushed: the default tags, and keys that are not label ids
  await createTag("$label1", "Important");
  await createTag("&amk-quipe", "Équipe");
  assert.equal(created.length, 2);

  // The next sync maps it and keeps the tag
  await labels.syncAll();
  assert.deepEqual(deleted, []);
  assert.equal(tags.get("urgent").tag, "Urgent");
  assert.ok((await labels.getLabels("bob")).some(label => label.keyword === "urgent"));
});

test("the Thunderbird tags a server lacks become its labels, before the sync reads them into tags", async () => {
  const server = { alice: labelsOf("alice"), bob: labelsOf("bob"), legacy: null };
  const { labels, tags, deleted, created } = services(server);
  server.legacy = undefined;
  tags.set("urgent", { key: "urgent", tag: "Urgent", color: "#FF0000" });
  tags.set("$label1", { key: "$label1", tag: "Important", color: "#FF0000" });
  tags.set("&amk-quipe", { key: "&amk-quipe", tag: "Équipe", color: "" });
  // Same name as a server label: a leftover of an older sync, not pushed
  tags.set("old-invoices", { key: "old-invoices", tag: "invoices", color: "" });
  await labels.init();
  await labels.syncAll();

  // To every account, the tags of the server labels of the others excepted
  assert.deepEqual(created, [["alice", "urgent"], ["bob", "urgent"]]);
  assert.equal(tags.get("urgent").tag, "Urgent");
  assert.ok(tags.has("$label1") && tags.has("&amk-quipe"));
  assert.deepEqual(deleted, ["old-invoices"]);

  await labels.syncAll();
  assert.equal(created.length, 2, "pushed once");
  assert.deepEqual(deleted, ["old-invoices"]);
});

test("a label deleted in Twake Mail is not created again, though another account keeps the tag", async () => {
  const server = { alice: [], bob: [] };
  const { labels, tags, created, createTag } = services(server);
  await labels.init();
  await labels.syncAll();
  await createTag("foo", "Foo");
  await labels.syncAll();
  assert.deepEqual(created, [["alice", "foo"], ["bob", "foo"]]);

  server.alice = server.alice.filter(label => label.keyword !== "foo");
  await labels.syncAll();
  await labels.syncAll();
  assert.deepEqual(created, [["alice", "foo"], ["bob", "foo"]]);
  assert.ok(tags.has("foo"), "bob's label keeps the tag");
});

test("the tags of Twake Mail labels are not pushed to another account, even unmapped", async () => {
  const server = { alice: [], bob: [] };
  const { labels, tags, created } = services(server);
  // A reinstalled extension: the tags of alice's labels are left, unmapped
  tags.set("0921aace-c830-4f44-8e4f-f037e461d16e", { key: "0921aace-c830-4f44-8e4f-f037e461d16e", tag: "Phoenix", color: "" });
  await labels.init();
  await labels.syncAll();
  assert.deepEqual(created, []);
});

test("a tag created while a sync runs is kept", async () => {
  const server = { alice: labelsOf("alice") };
  const { labels, tags, deleted, createTag } = services(server);
  await labels.init();
  const sync = labels.syncAll();
  await createTag("todo", "Todo");
  await sync;
  await labels.syncAll();
  assert.deepEqual(deleted, []);
  assert.equal(tags.get("todo").tag, "Todo");
});
