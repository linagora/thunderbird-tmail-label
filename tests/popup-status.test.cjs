const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");

const load = file => readFileSync(`${__dirname}/../src/${file}`, "utf8");

test("the popup does not read 'Never synced' while it loads", async () => {
  assert.doesNotMatch(load("ui/popup.html"), /Never synced|data-i18n="neverSynced"/);
});

test("the popup shows the last sync without waiting for the accounts and the settings", async () => {
  let init;
  const answers = [];
  const elements = {};
  const element = id => (elements[id] ??= { id, textContent: "", className: "", addEventListener() {} });
  const browser = {
    i18n: { getMessage: (key, arg) => key === "lastSync" ? `Last sync: ${arg}` : "" },
    // The background answers GET_STATUS at once, the other requests only when the test releases them
    runtime: { sendMessage: ({ type }) => type === "GET_STATUS"
      ? Promise.resolve({ success: true, status: "success", lastSyncTime: 1796126574854 })
      : new Promise(resolve => answers.push(() => resolve({ success: false }))) },
  };
  const document = {
    getElementById: element,
    querySelectorAll: () => [],
    addEventListener: (type, listener) => { init = listener; },
  };
  vm.runInContext(`${load("core/constants.js")}\n${load("ui/popup.js")}`,
    vm.createContext({ browser, document, console: { log() {}, warn() {}, error() {} } }));
  const done = init();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(element("status-text").textContent, /^Last sync: /);
  answers.forEach(answer => answer());
  await done;
});
