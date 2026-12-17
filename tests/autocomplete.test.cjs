const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");

const load = file => readFileSync(`${__dirname}/../src/${file}`, "utf8");

// Loads the autocomplete against a fake Thunderbird: `servers` maps an
// account to what its autocomplete answers.
function services(servers) {
  const asked = [];
  const listeners = [];
  const browser = {
    imapMetadata: {
      getImapAccounts: async () => Object.keys(servers).map(id => ({ id, name: id })),
      autocomplete: async (id, text) => {
        asked.push([id, text]);
        return servers[id];
      },
    },
    addressBooks: { provider: { onSearchRequest: { addListener: (listener, args) => listeners.push([listener, args]) } } },
  };
  const scope = vm.createContext({ browser, setTimeout, console: { log() {}, warn() {}, error() {} } });
  vm.runInContext(`${load("core/autocomplete.js")}
this.AutocompleteService = AutocompleteService;`, scope);
  scope.AutocompleteService.DEBOUNCE_MS = 5;
  scope.AutocompleteService.init();
  return { search: text => listeners[0][0]({}, text), args: listeners[0][1], asked };
}

test("registers one Twake Mail address book", () => {
  const { args } = services({});
  assert.deepEqual({ ...args }, { id: "twake-mail-autocomplete", addressBookName: "Twake Mail", isSecure: false });
});

test("lists the contacts of every account as vCards, an address once", async () => {
  const { search, asked } = services({
    alice: { success: true, contacts: [{ name: "Bob, the builder", email: "bob@example.com" }, { email: "boris@example.com" }] },
    bob: { success: true, contacts: [{ name: "Bob", email: "BOB@example.com" }] },
    carol: { success: false, error: "connection refused" },
  });
  const { results, isCompleteResult } = await search(" bo ");
  assert.deepEqual(asked, [["alice", "bo"], ["bob", "bo"], ["carol", "bo"]]);
  assert.equal(isCompleteResult, false);
  assert.deepEqual([...results.map(result => result.vCard)], [
    "BEGIN:VCARD\r\nVERSION:4.0\r\nFN:Bob\\, the builder\r\nEMAIL;PREF=1:bob@example.com\r\nEND:VCARD\r\n",
    "BEGIN:VCARD\r\nVERSION:4.0\r\nFN:boris@example.com\r\nEMAIL;PREF=1:boris@example.com\r\nEND:VCARD\r\n",
  ]);
});

test("does not ask for one character, nor again an account without the extension", async () => {
  const { search, asked } = services({
    alice: { success: true, contacts: [] },
    legacy: { success: false, unsupported: true, error: "no X-TMAIL" },
  });
  assert.deepEqual([...(await search("b")).results], []);
  assert.deepEqual(asked, []);
  await search("bo");
  await search("bob");
  assert.deepEqual(asked, [["alice", "bo"], ["legacy", "bo"], ["alice", "bob"]]);
});

test("sends only the search the user stopped typing on", async () => {
  const { search, asked } = services({ alice: { success: true, contacts: [{ email: "bob@example.com" }] } });
  const answers = await Promise.all([search("bo"), search("bob"), search("bob ")]);
  assert.deepEqual(asked, [["alice", "bob"]]);
  assert.deepEqual(answers.map(answer => answer.results.length), [0, 0, 1]);
});
