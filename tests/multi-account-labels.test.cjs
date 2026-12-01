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
  const deleted = [];
  const browser = {
    storage: { local: { get: async () => ({}), set: async () => {} } },
    imapMetadata: {
      getImapAccounts: async () => Object.keys(serverLabels).map(id => ({ id, name: id })),
      getLabels: async id => ({ success: true, labels: serverLabels[id] }),
      putTag: async (key, name, color) => {
        key = key.toLowerCase();
        tags.set(key, { key, tag: name, color: (color || tags.get(key)?.color || "").toUpperCase() });
        return key;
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
      },
    },
  };
  const scope = vm.createContext({ browser, console: { log() {}, warn() {}, error() {} } });
  vm.runInContext(`${load("core/constants.js")}
${load("core/label-sync.js")}
this.LabelSyncService = LabelSyncService;`, scope);
  return { labels: scope.LabelSyncService, tags, deleted };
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
