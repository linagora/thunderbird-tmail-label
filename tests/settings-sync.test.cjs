const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");

const load = file => readFileSync(`${__dirname}/../src/${file}`, "utf8");

// Loads the settings sync against a fake Thunderbird: `servers` maps an
// account to what getTwakeSettings answers, `identities` to its identities.
// `hosts` gives the server of an account ({ serverHost, serverPort }), when the test changes it.
function services(servers, identities, stored = {}, otherAccounts = [], hosts = {}) {
  const calls = { receipts: [], remoteBlocked: [], senders: [] };
  const thunderbird = { blocked: true, accountCreated: null };
  const browser = {
    storage: { local: { get: async () => ({ ...stored }), set: async values => Object.assign(stored, values) } },
    imapMetadata: {
      getImapAccounts: async () => Object.keys(servers).map(id => ({
        id, name: id, serverHost: "imap.example.com", serverPort: 993, username: `${id}@example.com`, ...hosts[id],
      })),
      getTwakeSettings: async id => servers[id],
      setIdentityReturnReceipt: async (identityId, request) => calls.receipts.push([identityId, request]),
      setRemoteContentBlocked: async blocked => {
        calls.remoteBlocked.push(blocked);
        const before = thunderbird.blocked;
        thunderbird.blocked = blocked;
        return before;
      },
      setIdentitySenders: async senders => calls.senders.push(JSON.parse(JSON.stringify(senders))),
    },
    accounts: {
      onCreated: { addListener: listener => { thunderbird.accountCreated = listener; } },
      get: async id => ({ id, identities: identities[id] || [] }),
      list: async () => [...Object.keys(servers).map(id => ({ id, type: "imap" })), ...otherAccounts],
    },
  };
  const scope = vm.createContext({ browser, console: { log() {}, warn() {}, error() {} } });
  vm.runInContext(`${load("core/constants.js")}
${load("core/settings-sync.js")}
this.SettingsSyncService = SettingsSyncService;`, scope);
  return { settings: scope.SettingsSyncService, calls, stored, thunderbird };
}

const ok = (settings, teamMailboxes = []) => ({ success: true, settings, readOnly: [], teamMailboxes });

test("requests read receipts from the identities of the accounts that ask for them", async () => {
  const { settings, calls } = services({
    alice: ok({ "read.receipts.always": "true" }),
    bob: ok({ "read.receipts.always": "false" }),
    carol: ok({}),
  }, {
    alice: [{ id: "id1", email: "alice@example.com" }, { id: "id2", email: "alias@example.com" }],
    bob: [{ id: "id3", email: "bob@example.com" }],
    carol: [{ id: "id4", email: "carol@example.com" }],
  });
  await settings.syncAll();
  assert.deepEqual(calls.receipts, [["id1", true], ["id2", true], ["id3", false]], "a setting the server lacks leaves the identity alone");
});

test("blocks remote content when one account does, and leaves it alone when none says", async () => {
  for (const [values, expected] of [
    [["true", "true"], [false]],
    [["true", "false"], [true]],
    [["true", undefined], [false]],
    [[undefined, null], []],
  ]) {
    const { settings, calls } = services({
      alice: ok({ "display.remote.images": values[0] }),
      bob: ok({ "display.remote.images": values[1] }),
    }, {});
    await settings.syncAll();
    assert.deepEqual(calls.remoteBlocked, expected, JSON.stringify(values));
  }
});

const unsupported = { success: false, unsupported: true, error: "no X-TMAIL" };
const noPassword = { success: false, unsupported: true, missingPassword: true, error: "No saved IMAP password" };
const images = value => ok({ "display.remote.images": value });

test("does not show remote content when an account is not a Twake Mail one", async () => {
  for (const [servers, others, expected] of [
    [{ alice: images("true"), gmail: unsupported }, [], []],
    [{ alice: images("true") }, [{ id: "pop", type: "pop3" }], []],
    [{ alice: images("true") }, [{ id: "a", type: "none" }, { id: "b", type: "local" }, { id: "c", type: "rss" }], [false]],
    [{ alice: images("false"), gmail: unsupported }, [], [true]],
  ]) {
    const { settings, calls } = services(servers, {}, {}, others);
    await settings.syncAll();
    assert.deepEqual(calls.remoteBlocked, expected, JSON.stringify([servers, others]));
  }
});

test("does not show remote content while an account could not be read", async () => {
  const servers = { alice: { success: false, error: "connection refused" }, bob: images("true") };
  const { settings, calls } = services(servers, {});
  await assert.rejects(settings.syncAll(), /alice: connection refused/);
  assert.deepEqual(calls.remoteBlocked, []);
  servers.alice = images("true");
  await settings.syncAll();
  assert.deepEqual(calls.remoteBlocked, [false]);
  servers.alice = { success: false, error: "connection refused" };
  await assert.rejects(settings.syncAll());
  assert.deepEqual(calls.remoteBlocked, [false], "a failed read undoes nothing");
});

test("shows remote content once, until the setting changes, also after a restart", async () => {
  const servers = { alice: images("true") };
  const { settings, calls, stored } = services(servers, {});
  await settings.syncAll();
  await settings.syncAll();
  assert.deepEqual(calls.remoteBlocked, [false]);

  const restarted = services(servers, {}, stored);
  await restarted.settings.init();
  await restarted.settings.syncAll();
  assert.deepEqual(restarted.calls.remoteBlocked, []);
  servers.alice = images("false");
  await restarted.settings.syncAll();
  servers.alice = images("true");
  await restarted.settings.syncAll();
  assert.deepEqual(restarted.calls.remoteBlocked, [true, false]);
});

test("blocks remote content again, once, when another account is added", async () => {
  const others = [];
  const { settings, calls } = services({ alice: images("true") }, {}, {}, others);
  await settings.syncAll();
  others.push({ id: "pop", type: "pop3" });
  await settings.syncAll();
  await settings.syncAll();
  assert.deepEqual(calls.remoteBlocked, [false, true]);
});

test("shows remote content again without the other account, unless the user had blocked it", async () => {
  for (const userBlocks of [false, true]) {
    const others = [];
    const { settings, calls, thunderbird } = services({ alice: images("true") }, {}, {}, others);
    await settings.syncAll();
    thunderbird.blocked = userBlocks;
    others.push({ id: "pop", type: "pop3" });
    await settings.syncAll();
    others.pop();
    await settings.syncAll();
    await settings.syncAll();
    assert.deepEqual(calls.remoteBlocked, userBlocks ? [false, true] : [false, true, false]);
  }
});

test("a Twake Mail account without password yet changes nothing, an unknown account that fails blocks", async () => {
  const servers = { alice: images("true") };
  const { settings, calls } = services(servers, {});
  await settings.syncAll();
  servers.alice = noPassword;
  await settings.syncAll();
  servers.alice = images("true");
  await settings.syncAll();
  assert.deepEqual(calls.remoteBlocked, [false]);
  servers.gmail = { success: false, error: "too many connections" };
  await assert.rejects(settings.syncAll());
  assert.deepEqual(calls.remoteBlocked, [false, true]);
});

test("blocks remote content when a known account is no longer a Twake Mail one", async () => {
  const servers = { alice: images("true"), bob: images("true") };
  const { settings, calls } = services(servers, {});
  await settings.syncAll();
  servers.alice = unsupported;
  await settings.syncAll();
  assert.deepEqual(calls.remoteBlocked, [false, true]);
  servers.alice = noPassword;
  await settings.syncAll();
  assert.deepEqual(calls.remoteBlocked, [false, true], "it is not known any more");
  servers.alice = images("true");
  await settings.syncAll();
  assert.deepEqual(calls.remoteBlocked, [false, true, false]);
});

test("blocks remote content when a known account that cannot be read has another server", async () => {
  for (const [answer, change] of [
    [noPassword, { serverHost: "imap.other.example" }],
    [{ success: false, error: "connection refused" }, { serverHost: "imap.other.example" }],
    [noPassword, { serverPort: 1143 }],
    [noPassword, { username: "other@example.com" }],
  ]) {
    const servers = { alice: images("true"), bob: images("true") };
    const hosts = {};
    const before = services(servers, {}, {}, [], hosts);
    await before.settings.syncAll();
    // Also after a restart: the server is saved with the account
    const { settings, calls } = services(servers, {}, before.stored, [], hosts);
    await settings.init();
    servers.alice = answer;
    await settings.syncAll().catch(() => {});
    assert.deepEqual(calls.remoteBlocked, [], "same server: nothing changes");
    hosts.alice = change;
    await settings.syncAll().catch(() => {});
    assert.deepEqual(calls.remoteBlocked, [true], JSON.stringify([answer.error, change]));
  }
});

test("blocks remote content as soon as an account is added", async () => {
  const { settings, calls, stored, thunderbird } = services({ alice: images("true") }, {});
  await settings.init();
  await settings.syncAll();
  await thunderbird.accountCreated("feeds", { id: "feeds", type: "rss" });
  assert.deepEqual(calls.remoteBlocked, [false]);
  await thunderbird.accountCreated("pop", { id: "pop", type: "pop3" });
  assert.deepEqual(calls.remoteBlocked, [false, true]);
  assert.equal(stored.remoteImages.suspended, "resume");
});

test("a message sent from a team mailbox names the user in Sender, unless they send anonymously", async () => {
  const identities = {
    alice: [
      { id: "id1", email: "alice@example.com", name: "Alice Liddell" },
      { id: "id2", email: "Marketing@example.com", name: "Marketing" },
      { id: "id3", email: "marketing@other.example", name: "Not a team" },
      { id: "id4", email: "alias@example.com", name: "Alias" },
      { id: "id6", email: "support@other.example", name: "Support" },
    ],
    bob: [{ id: "id5", email: "sales@example.com", name: "Sales" }],
  };
  const { settings, calls, stored } = services({
    alice: ok({}, ["marketing", "sales", "support@other.example"]),
    bob: ok({ "team-mailbox.send.anonymously": "true" }, ["sales"]),
  }, identities);
  await settings.syncAll();
  const alice = { name: "Alice Liddell", email: "alice@example.com" };
  assert.deepEqual(calls.senders, [{ id2: alice, id6: alice }]);

  // Saved: applied at startup, before the settings are read again
  const restarted = services({}, {}, JSON.parse(JSON.stringify(stored)));
  await restarted.settings.init();
  assert.deepEqual(restarted.calls.senders, [{ id2: alice, id6: alice }]);
});

test("a failed read keeps the account's senders, an account without the extension loses them", async () => {
  const servers = { alice: ok({}, ["marketing"]), bob: ok({}, ["sales"]) };
  const { settings, calls } = services(servers, {
    alice: [{ id: "id1", email: "marketing@example.com" }],
    bob: [{ id: "id2", email: "sales@example.com" }],
  });
  await settings.syncAll();
  servers.alice = { success: false, error: "connection refused" };
  servers.bob = { success: false, unsupported: true, error: "no X-TMAIL" };
  await assert.rejects(settings.syncAll(), /alice: connection refused/);
  assert.deepEqual(calls.senders.at(-1), { id1: { name: "", email: "alice@example.com" } });
});
