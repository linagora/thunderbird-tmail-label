const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");

const load = file => readFileSync(`${__dirname}/../src/${file}`, "utf8");

const ALICE = {
  id: "aa0f4b58", email: "alice@open-paas.org", displayName: "Alice (Linagora)", mayDelete: true,
  htmlSignature: "<p>Alice</p>", replyTo: "<alice+work@open-paas.org>", bcc: "<alice@open-paas.org>",
};
// The properties of Thunderbird's MailIdentity: its schema rejects any other one
const MAIL_IDENTITY = ["name", "email", "signature", "signatureIsPlainText", "replyTo", "label", "organization", "composeHtml"];

function service({ bccFails = false } = {}) {
  const updates = [];
  const bccs = [];
  const strict = details => {
    for (const key of Object.keys(details)) {
      if (!MAIL_IDENTITY.includes(key)) {
        throw new Error(`Type error for parameter details (Unexpected property "${key}")`);
      }
    }
  };
  const browser = {
    storage: { local: { get: async () => ({}), set: async () => {} } },
    imapMetadata: {
      getIdentities: async () => ({ success: true, identities: [ALICE] }),
      setIdentityBcc: async (id, bcc) => {
        if (bccFails) throw new Error("Unknown identity");
        bccs.push([id, bcc]);
      },
    },
    identities: {
      list: async () => [{ id: "id1", email: "alice@open-paas.org" }],
      update: async (id, details) => { strict(details); updates.push([id, details]); },
      create: async (account, details) => { strict(details); return { id: "id2" }; },
    },
  };
  const scope = vm.createContext({ browser, console: { log() {}, warn() {}, error() {} } });
  vm.runInContext(`${load("core/constants.js")}
${load("core/identity-sync.js")}
this.IdentitySyncService = IdentitySyncService;`, scope);
  return { identities: scope.IdentitySyncService, updates, bccs };
}

test("a server identity with a bcc is applied, its bcc apart from the identities API", async () => {
  const { identities, updates, bccs } = service();
  await identities.syncAccount("account1");
  assert.equal(updates.length, 1);
  assert.equal(updates[0][1].name, "Alice (Linagora)");
  assert.equal(updates[0][1].replyTo, "<alice+work@open-paas.org>");
  assert.deepEqual(bccs, [["id1", "<alice@open-paas.org>"]]);
  assert.deepEqual([...identities.getIdentities("account1").map(i => i.id)], ["aa0f4b58"]);
});

test("an identity that can not be applied is reported, and retried on its mapping", async () => {
  const { identities, updates } = service({ bccFails: true });
  await assert.rejects(identities.syncAccount("account1"), /Alice \(Linagora\): Unknown identity/);
  await assert.rejects(identities.syncAccount("account1"), /Unknown identity/);
  assert.deepEqual(updates.map(([id]) => id), ["id1", "id1"]);
});
