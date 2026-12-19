const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");

const source = readFileSync(`${__dirname}/../experiment-apis/imap-metadata/api.js`, "utf8");
const scope = vm.createContext({ console: { log() {}, warn() {}, error() {} } });
scope.ExtensionAPI = class {};
vm.runInContext(source.slice(source.indexOf("var imapMetadata")), scope);
const api = new scope.imapMetadata();

test("reads the host from hostname (Thunderbird 153+) and from hostName (older versions)", () => {
  assert.equal(api.hostOf({ hostname: "imap.example.com" }), "imap.example.com");
  assert.equal(api.hostOf({ hostName: "imap.example.org" }), "imap.example.org");
  assert.equal(api.hostOf({}), undefined);
});

test("refuses to connect when the account has no host name", async () => {
  await assert.rejects(
    api.fetchMetadataViaRawImap({ key: "server1" }, null, "/private/vendor/tmail/labels", () => []),
    /No IMAP host name for account server1/
  );
});

test("finds the password with searchLoginsAsync, or findLogins on older versions", async () => {
  const server = { hostname: "imap.example.com", port: 143, username: "alice" };
  const login = { username: "alice", password: "secret" };
  for (const loginManager of [
    { searchLoginsAsync: async ({ origin, httpRealm }) => origin === "imap://imap.example.com" && httpRealm === origin ? [login] : [] },
    { findLogins: async (origin, action, realm) => origin === "imap://imap.example.com" && realm === origin ? [login] : [] },
  ]) {
    scope.Cc = { "@mozilla.org/login-manager;1": { getService: () => loginManager } };
    scope.Ci = { nsILoginManager: {} };
    assert.equal(await api._getImapPassword(server), "secret");
  }
});

test("reports a failed metadata read instead of an empty list", async () => {
  const failing = new scope.imapMetadata();
  failing.fetchMetadataViaRawImap = async () => {
    throw new Error("GETMETADATA failed: A2 NO busy");
  };
  await assert.rejects(failing.fetchLabelsViaMetadata({ key: "server1" }, null), /GETMETADATA failed/);
  await assert.rejects(failing.fetchIdentitiesViaMetadata({ key: "server1" }, null), /GETMETADATA failed/);
});

// Runs fetchMetadataViaRawImap against a fake IMAP server: `greeting` is its
// first line, `answer(command)` the lines it sends back to each command.
// `options.writes` collects the commands the client sent (literals joined),
// with whether TLS was on. Like a real non-blocking socket, write() takes at
// most 5 bytes, and throws "would block" right after the TLS switch.
// `proxy` is the nsIProxyInfo the proxy service resolves (null: direct),
// `proxyStatus` its result code; the proxy given to createTransport and the
// URI asked for are recorded in `writes`.
function fakeImap(greeting, answer, { trace = false, writes = [], fetch = "fetchLabelsViaMetadata", args = [null], chunk = Infinity, proxy = null, proxyStatus = 0, ...account } = {}) {
  let buffer = `${greeting}\r\n`;
  let tls = false;
  let blockOnce = false;
  let received = "";
  let command = "";
  let literal = 0;
  const handle = () => {
    for (;;) {
      if (literal) {
        if (received.length < literal) return;
        command += received.slice(0, literal);
        received = received.slice(literal);
        literal = 0;
      }
      const end = received.indexOf("\r\n");
      if (end < 0) return;
      command += received.slice(0, end);
      received = received.slice(end + 2);
      const size = command.match(/\{(\d+)\}$/);
      if (size) {
        literal = Number(size[1]);
        buffer += "+ ready\r\n";
        continue;
      }
      writes.push({ command, tls });
      const [tag, ...rest] = command.split(" ");
      command = "";
      buffer += answer(tag, rest.join(" "), tls).map(line => `${line}\r\n`).join("");
    }
  };
  const transport = {
    setTimeout() {},
    tlsSocketControl: {
      QueryInterface() { return this; },
      asyncStartTLS: async () => { tls = true; blockOnce = true; },
    },
    openOutputStream: () => ({
      write(bytes, length) {
        assert.equal(length, bytes.length);
        if (blockOnce) {
          blockOnce = false;
          throw Object.assign(new Error("would block"), { name: "NS_BASE_STREAM_WOULD_BLOCK" });
        }
        const written = Math.min(5, length);
        received += bytes.slice(0, written);
        handle();
        return written;
      },
      close() {},
    }),
    openInputStream: () => ({ close() {} }),
    close() {},
  };
  scope.Cc = {
    "@mozilla.org/login-manager;1": { getService: () => ({ searchLoginsAsync: async () => [] }) },
    "@mozilla.org/network/socket-transport-service;1": {
      getService: () => ({
        createTransport: (types, host, port, proxyInfo) => {
          writes.socketTypes = types;
          writes.proxyInfo = proxyInfo;
          return transport;
        },
      }),
    },
    "@mozilla.org/network/protocol-proxy-service;1": {
      getService: () => ({
        asyncResolve(uri, flags, callback) {
          writes.proxyUri = uri.spec;
          setImmediate(() => callback.onProxyAvailable(null, uri, proxy, proxyStatus));
        },
      }),
    },
    "@mozilla.org/scriptableinputstream;1": {
      createInstance: () => ({
        init() {},
        available: () => Math.min(buffer.length, chunk),
        read(count) {
          count = Math.min(count, chunk);
          const bytes = buffer.slice(0, count);
          buffer = buffer.slice(count);
          return bytes;
        },
      }),
    },
  };
  scope.Ci = {
    nsISocketTransportService: {}, nsIScriptableInputStream: {}, nsITLSSocketControl: {}, nsIProtocolProxyService: {},
    nsMsgSocketType: { plain: 0, trySTARTTLS: 1, alwaysSTARTTLS: 2, SSL: 3 },
    nsMsgAuthMethod: { none: 1, old: 2, passwordCleartext: 3, passwordEncrypted: 4, GSSAPI: 5, NTLM: 6, External: 7, secure: 8, anything: 9, OAuth: 10 },
    nsISocketTransport: { TIMEOUT_CONNECT: 0, TIMEOUT_READ_WRITE: 1 }, nsIThread: { DISPATCH_NORMAL: 0 },
  };
  scope.ChromeUtils = { generateQI: () => () => {} };
  scope.Components = {
    isSuccessCode: status => status >= 0,
    Exception: (message, result) => Object.assign(new Error(message), { result }),
  };
  scope.Services = {
    io: { newURI: spec => ({ spec }) },
    tm: { currentThread: { dispatch: runnable => setImmediate(() => runnable.run()) } },
    prefs: { getBoolPref: (name, fallback) => name === "extensions.twake-mail.imap-trace" ? trace : fallback },
  };
  const server = { key: "server1", hostname: "imap.example.com", port: 143, username: "alice", password: "s3cret-pw", socketType: 0, ...account };
  return api[fetch](server, ...args);
}

const LABEL = '* METADATA "INBOX" (/private/vendor/tmail/labels/l1/keyword "kw1" /private/vendor/tmail/labels/l1/displayname "Work")';

test("reads labels from a Twake Mail server", async () => {
  const labels = await fakeImap("* OK [CAPABILITY IMAP4rev1 METADATA] ready", (tag, command) =>
    command.startsWith("GETMETADATA") ? [LABEL, `${tag} OK done`] : [`${tag} OK done`]);
  assert.equal(JSON.stringify(labels.map(label => [label.keyword, label.displayName])), JSON.stringify([["kw1", "Work"]]));
});

test("tells a server without METADATA apart from a failed read", async () => {
  const noMetadata = await fakeImap("* OK ready", tag => [`${tag} OK [CAPABILITY IMAP4rev1 IDLE] done`]).catch(error => error);
  assert.equal(noMetadata.unsupported, true);
  const bad = await fakeImap("* OK ready", (tag, command) =>
    [command.startsWith("GETMETADATA") ? `${tag} BAD unknown command` : `${tag} OK done`]).catch(error => error);
  assert.equal(bad.unsupported, true);
  const no = await fakeImap("* OK [CAPABILITY IMAP4rev1 METADATA] ready", (tag, command) =>
    [command.startsWith("GETMETADATA") ? `${tag} NO try later` : `${tag} OK done`]).catch(error => error);
  assert.match(no.message, /GETMETADATA failed: A3 NO try later/);
  assert.equal(no.unsupported, undefined);
  const login = await fakeImap("* OK ready", tag => [`${tag} NO bad password`]).catch(error => error);
  assert.match(login.message, /Login failed/);
  assert.equal(login.unsupported, undefined);
});

test("reads capabilities from response codes and CAPABILITY responses", () => {
  assert.deepEqual(Array.from(api.parseCapabilities("* OK [CAPABILITY IMAP4rev1 metadata] ready")), ["IMAP4REV1", "METADATA"]);
  assert.deepEqual(Array.from(api.parseCapabilities("* CAPABILITY IMAP4rev1 METADATA-SERVER")), ["IMAP4REV1", "METADATA-SERVER"]);
  assert.equal(api.parseCapabilities("A1 OK LOGIN completed"), null);
});

// Calls `run` with console.log captured; returns the logged lines.
async function captureLogs(run) {
  const lines = [];
  const quiet = scope.console;
  scope.console = { ...quiet, log: (...args) => lines.push(args.join(" ")) };
  try {
    await run();
  } finally {
    scope.console = quiet;
  }
  return lines;
}

const twakeMail = (tag, command) =>
  command.startsWith("GETMETADATA") ? [LABEL, `${tag} OK done`] : [`${tag} OK done`];

test("never logs the password, even with the IMAP trace on", async () => {
  const lines = await captureLogs(() => fakeImap("* OK [CAPABILITY IMAP4rev1 METADATA] ready", twakeMail, { trace: true }));
  assert.ok(lines.some(line => line.includes("A1 LOGIN <redacted>")), lines.join("\n"));
  assert.ok(lines.some(line => line.includes("Received: * METADATA")));
  assert.equal(lines.filter(line => line.includes("s3cret-pw")).length, 0);
});

test("does not log the IMAP exchange unless the trace is on", async () => {
  const lines = await captureLogs(() => fakeImap("* OK [CAPABILITY IMAP4rev1 METADATA] ready", twakeMail));
  assert.equal(lines.filter(line => /Sending:|Received:/.test(line)).length, 0, lines.join("\n"));
});

// A Twake Mail server offering STARTTLS; it only accepts LOGIN once TLS is on.
const startTlsServer = (tag, command, tls) => {
  if (command === "STARTTLS") return [`${tag} OK begin TLS`, "* INJECTED before the handshake"];
  if (command === "CAPABILITY") return ["* CAPABILITY IMAP4rev1 METADATA AUTH=PLAIN", `${tag} OK done`];
  if (command.startsWith("LOGIN") && !tls) return [`${tag} NO cleartext`];
  return twakeMail(tag, command);
};

test("a STARTTLS account upgrades the connection before sending LOGIN", async () => {
  for (const socketType of [1, 2]) {
    const writes = [];
    const labels = await fakeImap("* OK [CAPABILITY IMAP4rev1 STARTTLS LOGINDISABLED] ready", startTlsServer, { writes, socketType });
    assert.equal(labels.length, 1);
    assert.deepEqual(Array.from(writes.socketTypes), ["starttls"]);
    assert.deepEqual(writes.map(write => [write.command.split(" ")[1], write.tls]),
      [["STARTTLS", false], ["CAPABILITY", true], ["LOGIN", true], ["CAPABILITY", true], ["GETMETADATA", true], ["LOGOUT", true]]);
  }
});

test("a STARTTLS account never logs in when the server does not offer STARTTLS", async () => {
  const writes = [];
  const error = await fakeImap("* OK [CAPABILITY IMAP4rev1 METADATA] ready", twakeMail, { writes, socketType: 2 }).catch(e => e);
  assert.match(error.message, /does not offer STARTTLS/);
  assert.equal(writes.length, 0);
  const refused = [];
  const error2 = await fakeImap("* OK ready", tag => [`${tag} BAD no TLS here`], { writes: refused, socketType: 2 }).catch(e => e);
  assert.match(error2.message, /STARTTLS refused/);
  assert.equal(refused.some(write => write.command.includes("LOGIN")), false);
});

test("does not send LOGIN when the server announces LOGINDISABLED", async () => {
  const writes = [];
  const error = await fakeImap("* OK [CAPABILITY IMAP4rev1 METADATA LOGINDISABLED] ready", twakeMail, { writes }).catch(e => e);
  assert.equal(error.unsupported, true);
  assert.equal(writes.length, 0);
});

test("only sends a cleartext LOGIN for accounts using a normal password", async () => {
  for (const authMethod of [4, 5, 6, 7, 10]) {
    const writes = [];
    const error = await fakeImap("* OK [CAPABILITY IMAP4rev1 METADATA] ready", twakeMail, { writes, authMethod }).catch(e => e);
    assert.equal(error.unsupported, true, String(authMethod));
    assert.equal(writes.socketTypes, undefined, "no connection is opened");
  }
  assert.equal((await fakeImap("* OK [CAPABILITY IMAP4rev1 METADATA] ready", twakeMail, { authMethod: 3 })).length, 1);
  assert.equal((await fakeImap("* OK [CAPABILITY IMAP4rev1 METADATA] ready", twakeMail, { authMethod: 9, socketType: 3 })).length, 1);
  const anythingInClear = await fakeImap("* OK [CAPABILITY IMAP4rev1 METADATA] ready", twakeMail, { authMethod: 9 }).catch(e => e);
  assert.equal(anythingInClear.unsupported, true);
});

test("tells a missing password from a server that is not a Twake Mail one", async () => {
  const ready = "* OK [CAPABILITY IMAP4rev1 METADATA] ready";
  const noPassword = await fakeImap(ready, twakeMail, { password: "" }).catch(e => e);
  assert.equal(noPassword.unsupported, true);
  assert.equal(noPassword.missingPassword, true);
  const oauth = await fakeImap(ready, twakeMail, { password: "", authMethod: 10 }).catch(e => e);
  assert.equal(oauth.unsupported, true);
  assert.equal(oauth.missingPassword, undefined);
});

test("sends ASCII credentials as quoted strings and others as UTF-8 literals", async () => {
  const writes = [];
  await fakeImap("* OK [CAPABILITY IMAP4rev1 METADATA] ready", twakeMail, { writes, username: "alice", password: 'my "pass\\word"' });
  assert.equal(writes.find(write => write.command.includes("LOGIN")).command, 'A1 LOGIN "alice" "my \\"pass\\\\word\\""');
  const unicode = [];
  const labels = await fakeImap("* OK [CAPABILITY IMAP4rev1 METADATA] ready", twakeMail, { writes: unicode, username: "josé", password: "pässwörd" });
  assert.equal(labels.length, 1);
  const login = unicode.find(write => write.command.includes("LOGIN")).command;
  assert.equal(Buffer.from(login, "latin1").toString("utf8"), "A1 LOGIN {5}josé {10}pässwörd");
  await assert.rejects(fakeImap("* OK ready", twakeMail, { password: "a\r\nA9 DELETE INBOX" }), /line breaks/);
});

test("checks METADATA only against the capabilities announced after login", async () => {
  const metadataAfterLogin = await fakeImap("* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN] ready", twakeMail);
  assert.equal(metadataAfterLogin.length, 1);
  const error = await fakeImap("* OK [CAPABILITY IMAP4rev1 METADATA] ready", (tag, command) =>
    command.startsWith("LOGIN") ? [`${tag} OK [CAPABILITY IMAP4rev1 IDLE] logged in`] : twakeMail(tag, command)).catch(e => e);
  assert.equal(error.unsupported, true);
});

test("reads a pre-authenticated connection, except when it must use STARTTLS", async () => {
  const writes = [];
  const labels = await fakeImap("* PREAUTH IMAP4rev1 ready", twakeMail, { writes });
  assert.equal(labels.length, 1);
  assert.equal(writes.some(write => write.command.includes("LOGIN")), false);
  const error = await fakeImap("* PREAUTH IMAP4rev1 ready", twakeMail, { socketType: 2 }).catch(e => e);
  assert.match(error.message, /pre-authenticated/);
});

// Bytes as the socket delivers them: one character per byte.
const bytes = text => unescape(encodeURIComponent(text));
const P = "/private/vendor/tmail/identities/6bd2d06a";
// The reply of tmail-backend for an identity with a multi-line text signature.
const IDENTITY = [
  `* METADATA "INBOX" (${P}/id "aa0f4b58-56f8-43a5-9dd9-39d4b55a2dcc" ${P}/sortorder "100" ${P}/displayname "Alice (Linagora)" ${P}/html "<p>--<br><b>Alice</b><br><span style=\\"color:#1e88e5\\">Linagora</span>, Paris</p>" ${P}/text {24}\r\n--\nAlice\nLinagora, Paris ${P}/maydelete "true" ${P}/email "alice@open-paas.org" ${P}/replyto "<alice+work@open-paas.org>" ${P}/bcc "<alice@open-paas.org>")`,
];

test("reads an identity whose signature the server sends as a literal, even split across reads", async () => {
  for (const chunk of [Infinity, 7]) {
    const identities = await fakeImap("* OK [CAPABILITY IMAP4rev1 METADATA] ready", (tag, command) =>
      command.startsWith("GETMETADATA") ? [...IDENTITY, `${tag} OK done`] : [`${tag} OK done`],
    { fetch: "fetchIdentitiesViaMetadata", chunk });
    assert.equal(JSON.stringify(identities), JSON.stringify([{
      hash: "6bd2d06a",
      id: "aa0f4b58-56f8-43a5-9dd9-39d4b55a2dcc",
      email: "alice@open-paas.org",
      displayName: "Alice (Linagora)",
      sortOrder: 100,
      htmlSignature: '<p>--<br><b>Alice</b><br><span style="color:#1e88e5">Linagora</span>, Paris</p>',
      textSignature: "--\nAlice\nLinagora, Paris",
      mayDelete: true,
      replyTo: "<alice+work@open-paas.org>",
      bcc: "<alice@open-paas.org>",
    }]));
  }
});

test("waits for the whole literal before handling a response", () => {
  const response = "* METADATA INBOX (/a {5}\r\nab\r\nc /b \"x\")\r\nA2 OK done\r\n";
  assert.equal(api.responseEnd(response.slice(0, 20)), -1);
  assert.equal(api.responseEnd(response.slice(0, 30)), -1);
  assert.equal(api.responseEnd(response), response.indexOf("A2"));
  assert.equal(api.responseEnd("A2 OK done\r\n"), 12);
});

test("decodes UTF-8 values, quoted or literal, and skips NIL ones", () => {
  const label = bytes("Équipe RH");
  const labels = api.parseLabelsResponse(bytes(`* METADATA "INBOX" (/private/vendor/tmail/labels/l1/keyword "kw1" `) +
    `/private/vendor/tmail/labels/l1/displayname {${label.length}}\r\n${label} ` +
    bytes(`/private/vendor/tmail/labels/l1/color NIL /private/vendor/tmail/labels/l2/keyword "kw2" /private/vendor/tmail/labels/l2/displayname "Réunion")`));
  assert.equal(JSON.stringify(labels), JSON.stringify([
    { id: "l1", keyword: "kw1", displayName: "Équipe RH" },
    { id: "l2", keyword: "kw2", displayName: "Réunion" },
  ]));
});

test("reports a malformed METADATA response instead of an empty list", async () => {
  assert.throws(() => api.parseIdentitiesResponse(`* METADATA "INBOX" (${P}/id "unterminated)`), /Unreadable METADATA response/);
  await assert.rejects(fakeImap("* OK [CAPABILITY IMAP4rev1 METADATA] ready", (tag, command) =>
    command.startsWith("GETMETADATA") ? [`* METADATA "INBOX" (${P}/id {bad})`, `${tag} OK done`] : [`${tag} OK done`],
  { fetch: "fetchIdentitiesViaMetadata" }), /Unreadable METADATA response/);
});

test("reports network failures as a short sentence, not the raw XPCOM error", async () => {
  const xpcom = (name, result) => Object.assign(
    new Error(`Component returned failure code: 0x${result.toString(16)} (${name}) [nsIScriptableInputStream.available]`),
    { name, result });
  const refused = new scope.imapMetadata();
  refused.getServerAndFolder = () => ({});
  refused.fetchLabelsViaMetadata = async () => { throw xpcom("NS_ERROR_CONNECTION_REFUSED", 0x804b000d); };
  refused.fetchIdentitiesViaMetadata = refused.fetchLabelsViaMetadata;
  scope.ExtensionCommon = { EventManager: class { api() { return {}; } } };
  const { imapMetadata } = refused.getAPI({ extension: { id: "twake@example.com" }, callOnClose() {} });
  assert.equal((await imapMetadata.getLabels("account2")).error, "cannot connect to the server");
  assert.equal((await imapMetadata.getIdentities("account2")).error, "cannot connect to the server");

  assert.equal(api.readableError(xpcom("NS_ERROR_NET_TIMEOUT", 0x804b000e)), "the server did not answer in time");
  assert.equal(api.readableError(xpcom("NS_ERROR_UNKNOWN_HOST", 0x804b001e)), "unknown server name");
  assert.equal(api.readableError(Object.assign(new Error("Peer's certificate issuer is not recognized."), { result: 0x805a1ff3 })),
    "the secure connection to the server failed");
  assert.equal(api.readableError(xpcom("NS_ERROR_FAILURE", 0x80004005)), "cannot read from the server");
  assert.equal(api.readableError(new Error("Login failed: A1 NO bad password")), "the server refused the login");
  assert.equal(api.readableError(new Error("The server does not offer STARTTLS")), "The server does not offer STARTTLS");
});

test("enables UTF8=ACCEPT before GETMETADATA when the server offers it", async () => {
  const label = bytes('* METADATA "INBOX" (/private/vendor/tmail/labels/l1/keyword "kw1" /private/vendor/tmail/labels/l1/displayname "Équipe RH")');
  const server = (enable, capabilities = "") => (tag, command) =>
    command.startsWith("ENABLE") ? [...(enable === "OK" ? ["* ENABLED UTF8=ACCEPT"] : []), `${tag} ${enable} done`]
      : command.startsWith("CAPABILITY") ? [...(capabilities ? [`* CAPABILITY ${capabilities}`] : []), `${tag} OK done`]
        : command.startsWith("GETMETADATA") ? [label, `${tag} OK done`] : [`${tag} OK done`];
  const commands = writes => writes.map(write => write.command.split(" ")[1]);
  for (const enable of ["OK", "NO", "BAD"]) {
    const writes = [];
    const labels = await fakeImap("* OK [CAPABILITY IMAP4rev1 METADATA ENABLE UTF8=ACCEPT] ready", server(enable), { writes });
    assert.deepEqual(commands(writes), ["LOGIN", "CAPABILITY", "ENABLE", "GETMETADATA", "LOGOUT"]);
    assert.equal(writes[2].command, "A3 ENABLE UTF8=ACCEPT");
    assert.equal(labels[0].displayName, "Équipe RH");
  }
  const writes = [];
  await fakeImap("* OK [CAPABILITY IMAP4rev1 METADATA ENABLE] ready", server("OK"), { writes });
  assert.deepEqual(commands(writes), ["LOGIN", "CAPABILITY", "GETMETADATA", "LOGOUT"]);
});

test("asks tmail-backend, which announces no capability with its greeting nor its LOGIN, for them before GETMETADATA", async () => {
  const label = bytes('* METADATA "INBOX" (/private/vendor/tmail/labels/l1/keyword "kw1" /private/vendor/tmail/labels/l1/displayname "Équipe RH")');
  let enabled = false;
  const tmail = capabilities => (tag, command) => {
    if (command.startsWith("CAPABILITY")) return [`* CAPABILITY ${capabilities}`, `${tag} OK CAPABILITY completed.`];
    if (command.startsWith("ENABLE")) { enabled = true; return ["* ENABLED UTF8=ACCEPT", `${tag} OK ENABLE completed.`]; }
    if (command.startsWith("GETMETADATA")) {
      return [enabled ? label : label.replace(/[^\x00-\x7f]+/g, "?"), `${tag} OK GETMETADATA completed.`];
    }
    return [`${tag} OK ${command.split(" ")[0]} completed.`];
  };
  const writes = [];
  const labels = await fakeImap("* OK JAMES IMAP4rev1 Server ready.", tmail("IMAP4rev1 ENABLE METADATA UTF8=ACCEPT"), { writes });
  assert.match(writes[0].command, /^A1 LOGIN /);
  assert.deepEqual(writes.slice(1).map(write => write.command), [
    "A2 CAPABILITY", "A3 ENABLE UTF8=ACCEPT", "A4 GETMETADATA \"INBOX\" (DEPTH infinity) /private/vendor/tmail/labels", "A5 LOGOUT",
  ]);
  assert.equal(labels[0].displayName, "Équipe RH");

  // The capabilities announced once authenticated decide: here no METADATA
  const error = await fakeImap("* OK [CAPABILITY IMAP4rev1 METADATA] ready", tmail("IMAP4rev1 IDLE")).catch(e => e);
  assert.equal(error.unsupported, true);

  // A server that announces them with its OK to LOGIN is not asked again
  const announced = [];
  await fakeImap("* OK ready", (tag, command) => command.startsWith("LOGIN")
    ? [`${tag} OK [CAPABILITY IMAP4rev1 METADATA] done`] : [`${tag} OK done`], { writes: announced });
  assert.deepEqual(announced.map(write => write.command.split(" ")[1]), ["LOGIN", "GETMETADATA", "LOGOUT"]);

  // Nor one that sends them untagged before its OK to LOGIN
  const untagged = [];
  enabled = false;
  const utf8 = await fakeImap("* OK ready", (tag, command) => command.startsWith("LOGIN")
    ? ["* CAPABILITY IMAP4rev1 ENABLE METADATA UTF8=ACCEPT", `${tag} OK done`] : tmail("")(tag, command), { writes: untagged });
  assert.deepEqual(untagged.map(write => write.command.split(" ")[1]), ["LOGIN", "ENABLE", "GETMETADATA", "LOGOUT"]);
  assert.equal(utf8[0].displayName, "Équipe RH");

  // A refused CAPABILITY goes on with the capabilities known before login
  const refused = [];
  enabled = false;
  const read = await fakeImap("* OK [CAPABILITY IMAP4rev1 METADATA ENABLE UTF8=ACCEPT] ready", (tag, command) =>
    command.startsWith("CAPABILITY") ? [`${tag} BAD no`] : tmail("")(tag, command), { writes: refused });
  assert.deepEqual(refused.map(write => write.command.split(" ")[1]), ["LOGIN", "CAPABILITY", "ENABLE", "GETMETADATA", "LOGOUT"]);
  assert.equal(read[0].displayName, "Équipe RH");
});

test("opens the raw connection directly when Thunderbird uses no proxy", async () => {
  for (const proxy of [null, { type: "direct" }]) {
    const writes = [];
    await fakeImap("* OK [CAPABILITY IMAP4rev1 METADATA] ready", tag => [`${tag} OK done`], { writes, proxy });
    assert.equal(writes.proxyUri, "imap://imap.example.com:143");
    assert.equal(writes.proxyInfo, null);
  }
});

test("opens the raw connection through the SOCKS proxy set in Thunderbird", async () => {
  for (const type of ["socks", "socks4"]) {
    const proxy = { type, host: "127.0.0.1", port: 9050 };
    const writes = [];
    const labels = await fakeImap("* OK [CAPABILITY IMAP4rev1 METADATA] ready", (tag, command) =>
      command.startsWith("GETMETADATA") ? [LABEL, `${tag} OK done`] : [`${tag} OK done`], { writes, proxy });
    assert.equal(writes.proxyInfo, proxy);
    assert.equal(labels.length, 1);
  }
});

test("fails rather than connect directly when the proxy cannot carry IMAP or cannot be resolved", async () => {
  for (const type of ["http", "https", "unknown"]) {
    const writes = [];
    await assert.rejects(
      fakeImap("* OK ready", tag => [`${tag} OK done`], { writes, proxy: { type, host: "proxy", port: 3128 } }),
      new RegExp(`The ${type} proxy set in Thunderbird cannot carry the IMAP connection`)
    );
    assert.equal(writes.socketTypes, undefined, "no connection is opened");
  }
  const writes = [];
  await assert.rejects(
    fakeImap("* OK ready", tag => [`${tag} OK done`], { writes, proxyStatus: -2142568446 }),
    /Cannot resolve the proxy/
  );
  assert.equal(writes.socketTypes, undefined, "no connection is opened");
});

// tmail-backend with the Twake Mail IMAP extensions: X-TMAIL-LABEL-CREATE
// answers with the created label, NO when the keyword already has one.
const TMAIL_CAPABILITIES = "IMAP4rev1 ENABLE METADATA UTF8=ACCEPT X-TMAIL X-TMAIL-LABEL X-TMAIL-SETTINGS X-TMAIL-AUTOCOMPLETE";
function tmailExtensions(handle, capabilities = TMAIL_CAPABILITIES) {
  return (tag, command) => {
    if (command.startsWith("CAPABILITY")) return [`* CAPABILITY ${capabilities}`, `${tag} OK CAPABILITY completed.`];
    if (command.startsWith("ENABLE")) {
      const enabled = command.split(" ").slice(1).filter(name => capabilities.split(" ").includes(name));
      return [`* ENABLED ${enabled.join(" ")}`, `${tag} OK ENABLE completed.`];
    }
    return handle(tag, command) || [`${tag} OK ${command.split(" ")[0]} completed.`];
  };
}

test("writes command arguments as quoted strings, NIL, or UTF-8 literals", () => {
  assert.deepEqual([...api.commandParts("X-TMAIL-LABEL-CREATE", ["Work", null, 'a "b" \\c'])],
    ['X-TMAIL-LABEL-CREATE "Work" NIL "a \\"b\\" \\\\c"']);
  assert.deepEqual([...api.commandParts("X-TMAIL-LABEL-CREATE", ["Équipe", "#FF0000", "line\r\nbreak"])],
    ["X-TMAIL-LABEL-CREATE {7}", 'Équipe "#FF0000" {11}', "line\r\nbreak"]);
  assert.throws(() => api.commandParts("X", ["a\0b"]), /NUL/);
});

test("reads an X-TMAIL-LABEL response, quoted, literal or NIL", () => {
  const label = api.parseTmailLabel(`* X-TMAIL-LABEL "work" {7}\r\n${bytes("Équipe")} NIL "work" "desc" READ-WRITE`);
  assert.deepEqual({ ...label }, { id: "work", keyword: "work", displayName: "Équipe", readOnly: false, description: "desc" });
  const readOnly = api.parseTmailLabel('* X-TMAIL-LABEL "x" "X" "#00FF00" "kw" NIL READ-ONLY');
  assert.deepEqual({ ...readOnly }, { id: "x", keyword: "kw", displayName: "X", readOnly: true, color: "#00FF00" });
  assert.throws(() => api.parseTmailLabel("* X-TMAIL-LABELS foo"), /Unreadable/);
  assert.throws(() => api.parseTmailLabel('* X-TMAIL-LABEL "x" "unterminated'), /Unreadable/);
});

test("creates labels on one connection, after enabling X-TMAIL", async () => {
  const writes = [];
  const results = await fakeImap("* OK JAMES IMAP4rev1 Server ready.", tmailExtensions((tag, command) => {
    if (!command.startsWith("X-TMAIL-LABEL-CREATE")) return null;
    if (command.includes('"taken"')) return [`${tag} NO A label already exists for this keyword.`];
    if (command.includes('"bad#"')) return [`${tag} NO Something else.`];
    const [, name, color, keyword] = command.match(/^X-TMAIL-LABEL-CREATE (\{\d+\}\r?\n?.*?|"[^"]*") (NIL|"[^"]*") (NIL|"[^"]*")/s);
    return [`* X-TMAIL-LABEL ${keyword} ${name.startsWith("{") ? `"${name.replace(/^\{\d+\}/, "")}"` : name} ${color} ${keyword} NIL READ-WRITE`, `${tag} OK done`];
  }), { writes, fetch: "createLabelsOnServer", args: [[
    { displayName: "Work", color: "#FF0000", keyword: "work" },
    { displayName: "Équipe", keyword: "equipe" },
    { displayName: "Taken", keyword: "taken" },
    { displayName: "Bad", keyword: "bad#" },
  ]] });
  assert.deepEqual(writes.slice(1).map(write => write.command), [
    "A2 CAPABILITY",
    "A3 ENABLE UTF8=ACCEPT X-TMAIL",
    'A4 X-TMAIL-LABEL-CREATE "Work" "#FF0000" "work" NIL',
    `A5 X-TMAIL-LABEL-CREATE {7}${bytes("Équipe")} NIL "equipe" NIL`,
    'A6 X-TMAIL-LABEL-CREATE "Taken" NIL "taken" NIL',
    'A7 X-TMAIL-LABEL-CREATE "Bad" NIL "bad#" NIL',
    "A8 LOGOUT",
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(results)), [
    { success: true, label: { id: "work", keyword: "work", displayName: "Work", readOnly: false, color: "#FF0000" } },
    { success: true, label: { id: "equipe", keyword: "equipe", displayName: "Équipe", readOnly: false } },
    { success: false, error: "A6 NO A label already exists for this keyword.", exists: true },
    { success: false, error: "A7 NO Something else.", exists: false },
  ]);
});

test("does not send Twake Mail commands to a server without the extensions", async () => {
  for (const capabilities of ["IMAP4rev1 ENABLE METADATA", "IMAP4rev1 ENABLE X-TMAIL", "IMAP4rev1 X-TMAIL X-TMAIL-LABEL"]) {
    const writes = [];
    const error = await fakeImap("* OK ready", tmailExtensions(() => null, capabilities),
      { writes, fetch: "createLabelsOnServer", args: [[{ displayName: "Work", keyword: "work" }]] }).catch(e => e);
    assert.equal(error.unsupported, true, capabilities);
    assert.ok(!writes.some(write => write.command.includes("X-TMAIL-LABEL-CREATE")), capabilities);
  }
  const writes = [];
  const refused = await fakeImap("* OK ready", (tag, command) => command.startsWith("ENABLE")
    ? [`${tag} OK nothing enabled`] : tmailExtensions(() => null)(tag, command),
  { writes, fetch: "createLabelsOnServer", args: [[{ displayName: "Work", keyword: "work" }]] }).catch(e => e);
  assert.equal(refused.unsupported, true);
  assert.ok(!writes.some(write => write.command.includes("X-TMAIL-LABEL-CREATE")));
});

test("reads the settings and the team mailboxes on one connection", async () => {
  const writes = [];
  const result = await fakeImap("* OK JAMES IMAP4rev1 Server ready.", tmailExtensions((tag, command) => {
    if (command === "X-TMAIL-SETTINGS-GET") {
      return [
        '* X-TMAIL-SETTINGS "language" "en" READ-ONLY',
        '* X-TMAIL-SETTINGS "read.receipts.always" "true" READ-WRITE',
        `* X-TMAIL-SETTINGS "signature" {7}\r\n${bytes("Équipe")} READ-WRITE`,
        '* X-TMAIL-SETTINGS "cleared" NIL READ-WRITE',
        `${tag} OK done`,
      ];
    }
    if (command.startsWith("LIST")) {
      return [
        '* LIST (\\HasChildren) "." "#TeamMailbox.marketing"',
        '* LIST (\\HasChildren) "." #TeamMailbox.sales',
        '* LIST (\\HasNoChildren) "." "#TeamMailbox.sales.INBOX"',
        '* LIST (\\HasChildren) "/" "#TeamMailbox/support@other.example"',
        '* LIST (\\HasNoChildren) "/" "#TeamMailbox/support@other.example/Sent"',
        '* LIST (\\Noselect) "." "#TeamMailbox"',
        `${tag} OK done`,
      ];
    }
    return null;
  }), { writes, fetch: "fetchTwakeSettings" });
  assert.deepEqual(writes.slice(1).map(write => write.command),
    ["A2 CAPABILITY", "A3 ENABLE UTF8=ACCEPT X-TMAIL", "A4 X-TMAIL-SETTINGS-GET", 'A5 LIST "" "#TeamMailbox*"', "A6 LOGOUT"]);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    settings: { "language": "en", "read.receipts.always": "true", "signature": "Équipe", "cleared": null },
    readOnly: ["language"],
    teamMailboxes: ["marketing", "sales", "support@other.example"],
  });

  // A refused LIST: no team mailbox; a refused GET: an error
  const noTeams = await fakeImap("* OK ready", tmailExtensions((tag, command) =>
    command.startsWith("LIST") ? [`${tag} NO no such namespace`] : null), { fetch: "fetchTwakeSettings" });
  assert.deepEqual([...noTeams.teamMailboxes], []);
  await assert.rejects(fakeImap("* OK ready", tmailExtensions((tag, command) =>
    command.startsWith("X-TMAIL-SETTINGS") ? [`${tag} NO busy`] : null), { fetch: "fetchTwakeSettings" }), /X-TMAIL-SETTINGS-GET failed/);
});

test("checks the address of a Sender", () => {
  assert.deepEqual({ ...api.mailbox({ name: "Élise\r\nX", email: "elise@example.com" }) }, { name: "Élise X", email: "elise@example.com" });
  assert.deepEqual({ ...api.mailbox({ email: "bob@example.com" }) }, { name: "", email: "bob@example.com" });
  scope.ExtensionError = Error;
  assert.throws(() => api.mailbox({ name: "x", email: "a@b>\r\nBcc: c@d" }), /Invalid address/);
  assert.throws(() => api.mailbox({ name: "x", email: "nobody" }), /Invalid address/);
});

test("adds the Sender of the identity a compose window sends from, and only that one", () => {
  const sender = new scope.imapMetadata();
  sender.senders = new Map([["id2", { name: "Alice", email: "alice@example.com" }]]);
  scope.MailServices = { headerParser: { makeMailboxObject: (name, email) => ({ name, email }) } };
  const headers = new Map([["sender", "stale"]]);
  const fields = {
    setAddressingHeader: (name, addresses) => headers.set(name.toLowerCase(), JSON.stringify(addresses)),
    deleteHeader: name => headers.delete(name.toLowerCase()),
  };
  sender.addSender({ gMsgCompose: { compFields: fields }, gCurrentIdentity: { key: "id2" } });
  assert.equal(headers.get("sender"), '[{"name":"Alice","email":"alice@example.com"}]');
  sender.addSender({ gMsgCompose: { compFields: fields }, gCurrentIdentity: { key: "id1" } });
  assert.equal(headers.has("sender"), false);
});

test("asks the autocomplete, without logging what the user types", async () => {
  const writes = [];
  const contacts = await fakeImap("* OK ready", tmailExtensions((tag, command) => command.startsWith("X-TMAIL-AUTOCOMPLETE") ? [
    '* X-TMAIL-AUTOCOMPLETE "Bob" "bob@example.com"',
    `* X-TMAIL-AUTOCOMPLETE {6}\r\n${bytes("Élise")} "elise@example.com"`,
    '* X-TMAIL-AUTOCOMPLETE NIL "boris@example.com"',
    `${tag} OK done`,
  ] : null), { writes, fetch: "fetchAutocomplete", args: ["bé"] });
  assert.equal(writes.at(-2).command, `A4 X-TMAIL-AUTOCOMPLETE {3}${bytes("bé")}`);
  assert.deepEqual(JSON.parse(JSON.stringify(contacts)), [
    { name: "Bob", email: "bob@example.com" }, { name: "Élise", email: "elise@example.com" }, { email: "boris@example.com" },
  ]);

  const logs = [];
  scope.console.log = (...args) => logs.push(args.join(" "));
  try {
    await fakeImap("* OK ready", tmailExtensions(() => null), { trace: true, fetch: "fetchAutocomplete", args: ["secret-search"] });
  } finally {
    scope.console.log = () => {};
  }
  assert.ok(logs.some(line => line.includes("X-TMAIL-AUTOCOMPLETE <text>")));
  assert.ok(!logs.some(line => line.includes("secret-search")));
});

test("requests receipts without overwriting the reply policy the account customised", () => {
  const attributes = initial => {
    const values = { ...initial };
    const set = (name, value) => { values[name] = value; };
    return { values, getBoolAttribute: name => !!values[name], setBoolAttribute: set, setBoolValue: set, setIntValue: set };
  };
  scope.Services = { prefs: { getBoolPref: () => true, getIntPref: () => 2 } };
  for (const [customised, expected] of [[true, false], [false, true]]) {
    const server = { key: "server1", ...attributes({ mdn_report_enabled: false }) };
    const first = { key: "id1", ...attributes({ use_custom_prefs: customised }) };
    const second = { key: "id2", ...attributes() };
    scope.Ci = { nsIMsgAccountManager: {} };
    scope.Cc = { "@mozilla.org/messenger/account-manager;1": { getService: () => ({
      getServersForIdentity: () => [server],
      accounts: [{ incomingServer: null }, { incomingServer: { key: "server1" }, defaultIdentity: first }],
    }) } };
    api.setIdentityReturnReceipt(second, true);
    assert.equal(server.values.mdn_report_enabled, expected);
    assert.deepEqual(second.values, { use_custom_prefs: true, request_return_receipt_on: true });

    // The default identity set back to the global policy: copied again
    first.values.use_custom_prefs = false;
    server.values.mdn_report_enabled = false;
    api.setIdentityReturnReceipt(first, true);
    assert.equal(server.values.mdn_report_enabled, true);
  }
});
