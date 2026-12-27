const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");
const { DOMParser } = require("./fixtures/dom-parser.cjs");

const load = file => readFileSync(`${__dirname}/../src/${file}`, "utf8");

const ALICE = {
  id: "aa0f4b58", email: "alice@open-paas.org", displayName: "Alice (Linagora)", mayDelete: true,
  htmlSignature: "<p>Alice</p>", replyTo: "<alice+work@open-paas.org>", bcc: "<alice@open-paas.org>",
};
// The properties of Thunderbird's MailIdentity: its schema rejects any other one
const MAIL_IDENTITY = ["name", "email", "signature", "signatureIsPlainText", "replyTo", "label", "organization", "composeHtml"];

function service({ bccFails = false, served = [ALICE], deleteFails = () => false, defaultId = "id0" } = {}) {
  const updates = [];
  const creates = [];
  const deletes = [];
  let tbIdentities = [{ id: "id1", email: "alice@open-paas.org" }];
  const bccs = [];
  const sigSeps = [];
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
      getIdentities: async () => ({ success: true, identities: served }),
      setIdentityBcc: async (id, bcc) => {
        if (bccFails) throw new Error("Unknown identity");
        bccs.push([id, bcc]);
      },
      setIdentitySuppressSigSep: async (id, suppress) => { sigSeps.push([id, suppress]); },
    },
    identities: {
      list: async () => tbIdentities,
      update: async (id, details) => { strict(details); updates.push([id, details]); },
      create: async (account, details) => {
        strict(details);
        creates.push(details);
        tbIdentities = [...tbIdentities, { id: "id2", email: details.email }];
        return { id: "id2" };
      },
      getDefault: async () => ({ id: defaultId }),
      delete: async id => {
        deletes.push(id);
        if (deleteFails()) throw new Error("Identity in use");
        tbIdentities = tbIdentities.filter(i => i.id !== id);
      },
    },
  };
  const scope = vm.createContext({ browser, DOMParser, console: { log() {}, warn() {}, error() {} } });
  vm.runInContext(`${load("core/constants.js")}
${load("core/identity-sync.js")}
this.IdentitySyncService = IdentitySyncService;`, scope);
  return {
    identities: scope.IdentitySyncService, updates, bccs, sigSeps, deletes, creates,
    removeFromThunderbird: id => { tbIdentities = tbIdentities.filter(i => i.id !== id); },
  };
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

test("an identity removed on the server whose delete fails is deleted again on the next sync", async () => {
  const served = [ALICE];
  let fail = true;
  const { identities, deletes } = service({ served, deleteFails: () => fail });
  await identities.syncAccount("account1");
  served.length = 0;
  await identities.syncAccount("account1");
  assert.deepEqual(deletes, ["id1"]);
  // Waiting for its delete, it is no longer listed as a server identity
  assert.equal(identities.getIdentities("account1").length, 0);
  fail = false;
  await identities.syncAccount("account1");
  assert.deepEqual(deletes, ["id1", "id1"]);
  assert.equal(identities.getIdentities("account1").length, 0);
  await identities.syncAccount("account1");
  assert.deepEqual(deletes, ["id1", "id1"]);
});

test("the default identity of the account is never deleted, and then forgotten", async () => {
  const served = [ALICE];
  const { identities, deletes } = service({ served, defaultId: "id1" });
  await identities.syncAccount("account1");
  served.length = 0;
  await identities.syncAccount("account1");
  await identities.syncAccount("account1");
  assert.deepEqual(deletes, []);
  assert.equal(identities.getIdentities("account1").length, 0);
});

test("a server identity with the email of one waiting for its delete takes it over", async () => {
  const served = [ALICE];
  const { identities, deletes, creates, updates } = service({ served, deleteFails: () => true });
  await identities.syncAccount("account1");
  served.length = 0;
  await identities.syncAccount("account1");
  assert.deepEqual(deletes, ["id1"]);
  served.push({ ...ALICE, id: "bb1c5d69", displayName: "Alice again" });
  await identities.syncAccount("account1");
  assert.deepEqual(creates, []);
  assert.deepEqual(deletes, ["id1"]);
  assert.deepEqual([updates.at(-1)[0], updates.at(-1)[1].name], ["id1", "Alice again"]);
  assert.deepEqual([...identities.getIdentities("account1").map(i => i.id)], ["bb1c5d69"]);
  await identities.syncAccount("account1");
  assert.deepEqual(deletes, ["id1"]);
  assert.deepEqual(creates, []);
});

test("a server identity replaced by another with the same email keeps its Thunderbird identity", async () => {
  const served = [ALICE];
  const { identities, deletes, creates } = service({ served });
  await identities.syncAccount("account1");
  served[0] = { ...ALICE, id: "bb1c5d69" };
  await identities.syncAccount("account1");
  assert.deepEqual(deletes, []);
  assert.deepEqual(creates, []);
  assert.deepEqual([...identities.getIdentities("account1").map(i => i.id)], ["bb1c5d69"]);
});

test("a server identity that comes back while waiting for its delete is listed again", async () => {
  const served = [ALICE];
  const { identities, deletes } = service({ served, deleteFails: () => true });
  await identities.syncAccount("account1");
  served.length = 0;
  await identities.syncAccount("account1");
  served.push(ALICE);
  await identities.syncAccount("account1");
  assert.deepEqual(deletes, ["id1"]);
  assert.deepEqual([...identities.getIdentities("account1").map(i => i.id)], ["aa0f4b58"]);
});

test("an identity removed on the server and already gone from Thunderbird is forgotten without a delete", async () => {
  const served = [ALICE];
  const { identities, deletes, removeFromThunderbird } = service({ served });
  await identities.syncAccount("account1");
  served.length = 0;
  removeFromThunderbird("id1");
  await identities.syncAccount("account1");
  assert.deepEqual(deletes, []);
  assert.equal(identities.getIdentities("account1").length, 0);
});

test("a server signature that begins with a \"--\" line gets no second separator from Thunderbird", async () => {
  // As seeded by scripts/qa-environment/seed.py
  const html = '<p>--<br><b>Alice</b><br><span style="color:#1e88e5">Linagora</span>, Paris</p>';
  const served = [{ ...ALICE, htmlSignature: html }];
  const { identities, sigSeps } = service({ served });
  await identities.syncAccount("account1");
  assert.deepEqual(sigSeps, [["id1", true]]);
  // Unchanged: set again, in case it was changed in Thunderbird
  await identities.syncAccount("account1");
  assert.deepEqual(sigSeps, [["id1", true], ["id1", true]]);
  // The server signature loses its separator: Thunderbird adds its own again
  served[0] = { ...ALICE, htmlSignature: "<p><b>Alice</b></p>" };
  await identities.syncAccount("account1");
  assert.deepEqual(sigSeps.at(-1), ["id1", false]);
  const count = sigSeps.length;
  await identities.syncAccount("account1");
  assert.equal(sigSeps.length, count, "a signature without separator leaves the setting alone");
});

test("tells a signature that begins with a \"--\" line from one that does not", () => {
  const { identities } = service();
  const starts = (signature, signatureIsPlainText = false) => identities._startsWithSigSep({ signature, signatureIsPlainText });
  for (const signature of ["<p>--<br>Alice</p>", "<div>-- </div><div>Alice</div>", "\n<p>--&nbsp;<br/>Alice</p>",
    "<!-- sig --><p>--</p><p>Alice</p>", "<p><span>&#45;&#45;</span><br>Alice</p>", "--",
    "<style>p{margin:0}</style><p>--<br>Alice</p>", "<html><head><title>Sig</title></head><body>&#045;&#x2D;<hr>Alice</body></html>"]) {
    assert.equal(starts(signature), true, signature);
  }
  for (const signature of ["<p>Alice</p>", "<p>-- Alice</p>", "<p>---<br>Alice</p>", "<p>Alice<br>--</p>", "", undefined]) {
    assert.equal(starts(signature), false, signature);
  }
  assert.equal(starts("--\nAlice\nLinagora, Paris", true), true);
  assert.equal(starts("-- \r\nAlice", true), true);
  assert.equal(starts("--Alice", true), false);
  assert.equal(starts("<p>--<br>Alice</p>", true), false);
});

test("a server signature can not name a local resource", async () => {
  const { identities } = service();
  const applied = htmlSignature => identities._buildDetails({ ...ALICE, htmlSignature }).signature;
  for (const [html, expected] of [
    ['<p>A<img src="file:///etc/passwd"></p>', "<p>A</p>"],
    ['<p>A<img src=" FILE:///etc/passwd"></p>', "<p>A</p>"],
    ['<p>A<img src="fi\nle:///etc/passwd"></p>', "<p>A</p>"],
    ['<p>A<img src="//host/share/a.png"><img src="a.png"></p>', "<p>A</p>"],
    ['<img srcset="https://a.org/a.png 1x, file:///x.png 2x">', ""],
    ['<img src="https://a.org/a.png" srcset="file:///x.png 2x">', '<img src="https://a.org/a.png">'],
    ['<a href="resource://gre/x">A</a>', "<a>A</a>"],
    ['<a href="javascript:x()">A</a>', "<a>A</a>"],
    ['<table background="file:///x.png"><tr><td>A</td></tr></table>', "<table><tr><td>A</td></tr></table>"],
    ['<video poster="file:///x.png" src="moz-extension://x">A</video>', "<video>A</video>"],
    ['<p style="background:url(file:///x)">A</p>', "<p>A</p>"],
    ['<p style="background:URL( \'file:///x\')">A</p>', "<p>A</p>"],
    ['<p style="background:url(https://a.org/a.png),url(file:///x)">A</p>', "<p>A</p>"],
    ['<p style="background:u\\72l(file:///x)">A</p>', "<p>A</p>"],
    ['<p style="background:image-set(&quot;file:///x&quot; 1x)">A</p>', "<p>A</p>"],
    ['<p style="background:url(\\66ile:///x)">A</p>', "<p>A</p>"],
    ['<p style="background:-moz-image-rect(&quot;file:///x&quot;,0,1,1,0)">A</p>', "<p>A</p>"],
    ['<style>@\\69mport "file:///x.css";</style><p>A</p>', "<p>A</p>"],
    ['<img src="https://a.org/a.png" onerror="x()">', '<img src="https://a.org/a.png">'],
    ['<a moz-do-not-send="false" href="http://127.0.0.1/">A</a>', '<a href="http://127.0.0.1/">A</a>'],
    ['<style>@import "file:///x.css";</style><p>A</p>', "<p>A</p>"],
    ['<p>A</p><style>p{background:url(file:///x)}</style>', "<p>A</p>"],
    ['<p>A</p><object data="file:///x"></object><iframe src="file:///x"></iframe><link href="file:///x">', "<p>A</p>"],
    ['<p>A</p><svg><image xlink:href="file:///x"></image></svg><template><img src="file:///x"></template>', "<p>A</p>"],
  ]) {
    assert.equal(applied(html), expected, html);
  }
});

test("a server signature keeps its web links, its images and its formatting", async () => {
  const { identities } = service();
  for (const html of [
    '<p>--<br><b>Alice</b><br><span style="color:#1e88e5">Linagora</span>, Paris</p>',
    '<a href="https://linagora.com">L</a><a href="mailto:alice@open-paas.org">M</a><a href="tel:+33100000000">T</a>',
    '<img src="https://a.org/a.png"><img src="data:image/png;base64,AAAA"><img src="cid:logo">',
    '<p style="background:url(https://a.org/a.png)">A</p>',
    "<style>p{margin:0}</style><p>Alice</p>",
    "<style>@list l0{mso-level-text:\\F0B7} .x\\:y{color:red}</style><p>Alice</p>",
    '<img moz-do-not-send="true" src="https://a.org/a.png">',
  ]) {
    assert.equal(identities._buildDetails({ ...ALICE, htmlSignature: html }).signature, html);
  }
});

test("a signature with nothing left clears the one applied before", async () => {
  const { identities, updates } = service({ served: [{ ...ALICE, htmlSignature: '<img src="file:///x.png">' }] });
  await identities.syncAccount("account1");
  assert.equal(updates[0][1].signature, "");
  assert.equal(updates[0][1].signatureIsPlainText, false);
});

test("the plain text signature is used when nothing is left of the HTML one", () => {
  const { identities } = service();
  const details = identities._buildDetails({
    ...ALICE, htmlSignature: '<p><img src="/logo.png"></p>', textSignature: "Alice, Linagora",
  });
  assert.equal(details.signature, "Alice, Linagora");
  assert.equal(details.signatureIsPlainText, true);
});

test("a long run of spaces in the CSS of a signature is checked in linear time", () => {
  const { identities } = service();
  const start = Date.now();
  assert.equal(identities._isAllowedCss(`url(${" ".repeat(200000)}x)`), false);
  assert.ok(Date.now() - start < 2000);
});
