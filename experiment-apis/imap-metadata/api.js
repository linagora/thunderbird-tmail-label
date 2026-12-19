/* global ExtensionAPI, ExtensionCommon, Services, Cc, Ci, ChromeUtils, Components */

"use strict";

var { ExtensionCommon } = ChromeUtils.importESModule(
  "resource://gre/modules/ExtensionCommon.sys.mjs"
);
var { ExtensionSupport } = ChromeUtils.importESModule("resource:///modules/ExtensionSupport.sys.mjs");
var { MailServices } = ChromeUtils.importESModule("resource:///modules/MailServices.sys.mjs");
var { ExtensionError } = ChromeUtils.importESModule(
  "resource://gre/modules/ExtensionUtils.sys.mjs"
);

/**
 * Twake Mail for Thunderbird - IMAP Metadata Experiment API
 *
 * Provides access to IMAP METADATA extension (RFC 5464) for reading
 * TMail labels stored at /private/vendor/tmail/labels/
 *
 * IMPORTANT: Labels are READ-ONLY. This API only reads labels via IMAP METADATA.
 *
 * TMail labels structure:
 *   /private/vendor/tmail/labels/{labelId}/keyword -> UUID keyword
 *   /private/vendor/tmail/labels/{labelId}/displayname -> Human-readable name
 *   /private/vendor/tmail/labels/{labelId}/color -> (optional) Color hex code
 */
var imapMetadata = class extends ExtensionAPI {
  getAPI(context) {
    const self = this;
    this.extensionId = context.extension.id;
    context.callOnClose(this);

    // Store event listeners
    if (!imapMetadata._eventListeners) {
      imapMetadata._eventListeners = new Map();
    }

    return {
      imapMetadata: {
        /**
         * Get all IMAP accounts that could support TMail labels
         */
        async getImapAccounts() {
          const accounts = [];
          const accountManager = Cc[
            "@mozilla.org/messenger/account-manager;1"
          ].getService(Ci.nsIMsgAccountManager);

          for (const account of accountManager.accounts) {
            const server = account.incomingServer;

            // Only include IMAP accounts
            if (server && server.type === "imap") {
              accounts.push({
                id: account.key,
                name: server.prettyName || self.hostOf(server),
                serverHost: self.hostOf(server),
                serverPort: server.port,
                username: server.username,
              });
            }
          }

          return accounts;
        },

        /**
         * Fetch TMail labels from IMAP METADATA
         */
        async getLabels(accountId, folderPath = "INBOX") {
          try {
            const { server, folder } = self.getServerAndFolder(
              accountId,
              folderPath
            );
            const labels = await self.fetchLabelsViaMetadata(server, folder);
            return { success: true, labels };
          } catch (error) {
            console.error("Twake Mail: getLabels error", error);
            return { success: false, error: self.readableError(error), unsupported: !!error.unsupported };
          }
        },

        /**
         * Fetch Twake Mail identities from IMAP METADATA
         */
        async getIdentities(accountId) {
          try {
            const { server, folder } = self.getServerAndFolder(
              accountId,
              "INBOX"
            );
            const identities = await self.fetchIdentitiesViaMetadata(server, folder);
            return { success: true, identities };
          } catch (error) {
            console.error("Twake Mail: getIdentities error", error);
            return { success: false, error: self.readableError(error), unsupported: !!error.unsupported };
          }
        },

        /**
         * Create the tag `key`, or rename it, without the unique-name check of
         * messages.tags: Thunderbird tags are global, and every account's
         * labels need their own tag under their own keyword, even when two
         * accounts use the same label name.
         */
        async putTag(key, name, color) {
          key = String(key).toLowerCase();
          // An IMAP keyword is an atom: no space, control or special character.
          if (!key || /[\s\x00-\x1f\x7f(){}%*"\\\]]/.test(key)) {
            throw new ExtensionError(`Invalid tag key: ${key}`);
          }
          const tags = Cc["@mozilla.org/messenger/tagservice;1"].getService(
            Ci.nsIMsgTagService
          );
          if (tags.isValidKey(key)) {
            if (tags.getTagForKey(key) !== name) {
              tags.setTagForKey(key, name);
            }
            if (color) {
              tags.setColorForKey(key, color);
            }
          } else {
            tags.addTagForKey(key, name, color || "", "");
          }
          return key;
        },

        /**
         * Set the Bcc of a Thunderbird identity: the identities API has no
         * bcc. An empty bcc turns the automatic Bcc off.
         */
        async setIdentityBcc(identityId, bcc) {
          const identity = self.getIdentity(identityId);
          identity.doBcc = !!bcc;
          identity.doBccList = bcc || "";
        },

        /**
         * Whether Thunderbird adds its "-- " line before the signature of an
         * identity: the identities API cannot set it.
         */
        async setIdentitySuppressSigSep(identityId, suppress) {
          self.getIdentity(identityId).suppressSigSep = suppress;
        },

        /**
         * The Twake Mail settings of an account (X-TMAIL-SETTINGS-GET), and
         * the names of the team mailboxes the user can open.
         */
        async getTwakeSettings(accountId) {
          try {
            const { server } = self.getServerAndFolder(accountId, "INBOX");
            return { success: true, ...await self.fetchTwakeSettings(server) };
          } catch (error) {
            console.error("Twake Mail: getTwakeSettings error", error);
            return { success: false, error: self.readableError(error), unsupported: !!error.unsupported,
              missingPassword: !!error.missingPassword };
          }
        },

        /**
         * Whether Thunderbird asks for a read receipt by default for the
         * messages of an identity. The identity then uses its own receipt
         * preferences, which start as copies of the global ones unless the
         * default identity of the account already customised them.
         */
        async setIdentityReturnReceipt(identityId, request) {
          self.setIdentityReturnReceipt(self.getIdentity(identityId), request);
        },

        /**
         * Whether Thunderbird blocks the remote content of messages: one
         * preference for every account. Returns whether it did before.
         */
        async setRemoteContentBlocked(blocked) {
          const name = "mailnews.message_display.disable_remote_image";
          const before = Services.prefs.getBoolPref(name, true);
          Services.prefs.setBoolPref(name, blocked);
          return before;
        },

        /**
         * The Sender header of the messages sent from identities: identity id
         * to the { name, email } it names. It replaces the previous map; the
         * other identities send no Sender.
         */
        async setIdentitySenders(senders) {
          self.setIdentitySenders(senders);
        },

        /**
         * The contacts of an account matching `text`, from the Twake Mail
         * autocomplete (X-TMAIL-AUTOCOMPLETE): [{ name, email }].
         */
        async autocomplete(accountId, text) {
          try {
            const { server } = self.getServerAndFolder(accountId, "INBOX");
            return { success: true, contacts: await self.fetchAutocomplete(server, text) };
          } catch (error) {
            console.error("Twake Mail: autocomplete error", error);
            return { success: false, error: self.readableError(error), unsupported: !!error.unsupported };
          }
        },

        /**
         * Create labels on the Twake Mail server of an account
         * (X-TMAIL-LABEL-CREATE), on one connection: one result per label.
         */
        async createLabels(accountId, labels) {
          try {
            const { server } = self.getServerAndFolder(accountId, "INBOX");
            const results = await self.createLabelsOnServer(server, labels);
            return { success: true, results };
          } catch (error) {
            console.error("Twake Mail: createLabels error", error);
            return { success: false, error: self.readableError(error), unsupported: !!error.unsupported };
          }
        },

        /**
         * Test if an account supports TMail METADATA labels
         */
        async testConnection(accountId) {
          try {
            const { server, folder } = self.getServerAndFolder(
              accountId,
              "INBOX"
            );

            // Try to fetch metadata - if it works, the server supports it
            await self.fetchLabelsViaMetadata(server, folder);

            return { supported: true };
          } catch (error) {
            console.error("Twake Mail: testConnection error", error);
            return {
              supported: false,
              error: self.readableError(error),
            };
          }
        },

        /**
         * Event fired when labels change on the server
         */
        onLabelsChanged: new ExtensionCommon.EventManager({
          context,
          name: "imapMetadata.onLabelsChanged",
          register: (fire) => {
            const listener = (accountId, labels) => {
              fire.async(accountId, labels);
            };

            imapMetadata._eventListeners.set(context.extension.id, listener);

            return () => {
              imapMetadata._eventListeners.delete(context.extension.id);
            };
          },
        }).api(),
      },
    };
  }

  /**
   * Host name of an incoming server. Thunderbird 153 renamed
   * nsIMsgIncomingServer.hostName to hostname; older versions only have hostName.
   */
  hostOf(server) {
    return server.hostname || server.hostName;
  }

  /**
   * Get server and folder objects from account ID and folder path
   */
  getServerAndFolder(accountId, folderPath) {
    const accountManager = Cc[
      "@mozilla.org/messenger/account-manager;1"
    ].getService(Ci.nsIMsgAccountManager);

    const account = accountManager.getAccount(accountId);
    if (!account) {
      throw new Error(`Account not found: ${accountId}`);
    }

    const server = account.incomingServer;
    if (!server || server.type !== "imap") {
      throw new Error(`Account ${accountId} is not an IMAP account`);
    }

    // Get the root folder and find the target folder
    const rootFolder = server.rootFolder;
    let folder;

    if (folderPath === "INBOX" || folderPath === "") {
      // Get INBOX directly
      folder = rootFolder.getFolderWithFlags(Ci.nsMsgFolderFlags.Inbox);
      if (!folder) {
        // Fallback: try to get by name
        try {
          folder = rootFolder.getChildNamed("INBOX");
        } catch (e) {
          folder = rootFolder;
        }
      }
    } else {
      // Navigate to the specified folder path
      try {
        folder = rootFolder.getChildNamed(folderPath);
      } catch (e) {
        throw new Error(`Folder not found: ${folderPath}`);
      }
    }

    return { server, folder };
  }

  // A failed read must reach the caller: an empty result would make the sync
  // delete every tag and identity it created for the account.
  async fetchLabelsViaMetadata(server, folder) {
    console.log("Twake Mail: Fetching labels via raw IMAP");
    return this.fetchMetadataViaRawImap(
      server, folder,
      "/private/vendor/tmail/labels",
      (response) => this.parseLabelsResponse(response)
    );
  }

  async fetchIdentitiesViaMetadata(server, folder) {
    console.log("Twake Mail: Fetching identities via raw IMAP");
    return this.fetchMetadataViaRawImap(
      server, folder,
      "/private/vendor/tmail/identities",
      (response) => this.parseIdentitiesResponse(response)
    );
  }

  /**
   * * X-TMAIL-AUTOCOMPLETE name address, for each contact matching `text`.
   */
  async fetchAutocomplete(server, text) {
    const [result] = await this.runRawImap(server, {
      xTmail: ["X-TMAIL-AUTOCOMPLETE"],
      steps: [{ parts: this.commandParts("X-TMAIL-AUTOCOMPLETE", [text]), shown: "X-TMAIL-AUTOCOMPLETE <text>" }],
    });
    if (result.status !== "OK") {
      throw new Error("X-TMAIL-AUTOCOMPLETE failed: " + result.line);
    }
    return result.untagged
      .filter(line => /^\* X-TMAIL-AUTOCOMPLETE /i.test(line))
      .map(line => {
        const [name, email] = this.parseTmailValues(line, "X-TMAIL-AUTOCOMPLETE");
        if (!email) throw new Error("Unreadable X-TMAIL-AUTOCOMPLETE response");
        return name ? { name, email } : { email };
      });
  }

  /**
   * Reads the settings with X-TMAIL-SETTINGS-GET, and the team mailboxes
   * with a LIST of the #TeamMailbox namespace, on one connection:
   * { settings: { key: value or null }, readOnly: [keys], teamMailboxes: [names] }.
   */
  async fetchTwakeSettings(server) {
    const [get, list] = await this.runRawImap(server, {
      xTmail: ["X-TMAIL-SETTINGS"],
      steps: [{ parts: ["X-TMAIL-SETTINGS-GET"] }, { parts: ['LIST "" "#TeamMailbox*"'] }],
    });
    if (get.status !== "OK") {
      throw new Error("X-TMAIL-SETTINGS-GET failed: " + get.line);
    }
    const settings = {};
    const readOnly = [];
    for (const line of get.untagged) {
      if (!/^\* X-TMAIL-SETTINGS /i.test(line)) continue;
      const [key, value, access] = this.parseTmailValues(line, "X-TMAIL-SETTINGS");
      if (!key) throw new Error("Unreadable X-TMAIL-SETTINGS response");
      settings[key] = value;
      if (String(access).toUpperCase() === "READ-ONLY") readOnly.push(key);
    }
    // Without team mailboxes, a server may refuse the namespace: none.
    // The team mailboxes are the children of #TeamMailbox, whatever the
    // delimiter: "name" (in the user's domain) or "name@domain".
    const teamMailboxes = list.status !== "OK" ? [] : list.untagged
      .map(line => this.parseListedMailbox(line))
      .filter(listed => listed && listed.delimiter && listed.name.startsWith("#TeamMailbox" + listed.delimiter))
      .map(listed => ({ ...listed, name: listed.name.slice("#TeamMailbox".length + 1) }))
      .filter(listed => listed.name && !listed.name.includes(listed.delimiter))
      .map(listed => listed.name);
    return { settings, readOnly, teamMailboxes };
  }

  /**
   * The { delimiter, name } of a "* LIST (flags) delimiter name" response,
   * null for another response.
   */
  parseListedMailbox(response) {
    const malformed = () => new Error("Unreadable LIST response");
    const { take, string } = this.scanner(response, malformed);
    if (!take(/\* LIST \([^)]*\) /iy)) return null;
    const delimiter = string();
    const name = string();
    return name === null ? null : { delimiter, name: this.utf8(name) };
  }


  setIdentityReturnReceipt(identity, request) {
    // Without its own preferences, an identity follows the global ones.
    if (!identity.getBoolAttribute("use_custom_prefs")) {
      const accountManager = Cc["@mozilla.org/messenger/account-manager;1"].getService(Ci.nsIMsgAccountManager);
      for (const server of accountManager.getServersForIdentity(identity)) {
        // The reply policy is the server's, shared by its identities. The
        // account settings customise it through the default identity: the
        // policy is then the user's choice, not to be overwritten.
        const account = accountManager.accounts.find((one) => one.incomingServer?.key === server.key);
        if (account?.defaultIdentity?.getBoolAttribute("use_custom_prefs")) continue;
        server.setIntValue("incorporate_return_receipt", Services.prefs.getIntPref("mail.incorporate.return_receipt", 0));
        server.setBoolValue("mdn_report_enabled", Services.prefs.getBoolPref("mail.mdn.report.enabled", true));
        for (const name of ["not_in_to_cc", "outside_domain", "other"]) {
          server.setIntValue(`mdn_${name}`, Services.prefs.getIntPref(`mail.mdn.report.${name}`, 2));
        }
      }
      identity.setBoolAttribute("use_custom_prefs", true);
    }
    identity.setBoolAttribute("request_return_receipt_on", request);
  }

  /**
   * Adds the Sender header of the identity a compose window sends from,
   * when the compose window sends (compose-send-message).
   */
  setIdentitySenders(senders) {
    this.senders = new Map(Object.entries(senders || {}).map(([identityId, sender]) => [identityId, this.mailbox(sender)]));
    if (this.composeListenerId || !this.senders.size) return;
    this.composeListenerId = `${this.extensionId}-team-sender`;
    this.composeWindows = new Map();
    ExtensionSupport.registerWindowListener(this.composeListenerId, {
      chromeURLs: ["chrome://messenger/content/messengercompose/messengercompose.xhtml"],
      onLoadWindow: win => {
        const onSend = () => this.addSender(win);
        win.addEventListener("compose-send-message", onSend);
        this.composeWindows.set(win, onSend);
      },
      onUnloadWindow: win => this.composeWindows.delete(win),
    });
  }

  /**
   * The { name, email } of an address header, checked: Sender is an address
   * header, that Thunderbird encodes itself.
   */
  mailbox({ name, email }) {
    if (/[\s<>,;"]/.test(email) || !/^[^@]+@[^@]+$/.test(email)) {
      throw new ExtensionError(`Invalid address: ${email}`);
    }
    return { name: String(name || "").replace(/[\r\n]+/g, " ").trim(), email };
  }

  addSender(win) {
    const fields = win.gMsgCompose?.compFields;
    const identity = win.gCurrentIdentity;
    if (!fields || !identity) return;
    const sender = this.senders.get(identity.key);
    if (sender) {
      fields.setAddressingHeader("Sender", [MailServices.headerParser.makeMailboxObject(sender.name, sender.email)]);
    } else {
      fields.deleteHeader("Sender");
    }
  }

  close() {
    if (this.composeListenerId) {
      ExtensionSupport.unregisterWindowListener(this.composeListenerId);
      for (const [win, onSend] of this.composeWindows) {
        win.removeEventListener("compose-send-message", onSend);
      }
      this.composeListenerId = null;
    }
  }

  /**
   * Creates labels with X-TMAIL-LABEL-CREATE: for each, { success, label }
   * or { success: false, error, exists } (`exists`: the keyword already has
   * a label).
   */
  async createLabelsOnServer(server, labels) {
    const results = await this.runRawImap(server, {
      xTmail: ["X-TMAIL-LABEL"],
      steps: labels.map(label => ({
        parts: this.commandParts("X-TMAIL-LABEL-CREATE",
          [label.displayName, label.color || null, label.keyword || null, label.description || null]),
      })),
    });
    return results.map(result => {
      if (result.status !== "OK") {
        return { success: false, error: result.line, exists: result.status === "NO" && /already exists/i.test(result.line) };
      }
      const created = result.untagged.find(line => /^\* X-TMAIL-LABEL /i.test(line));
      return created ? { success: true, label: this.parseTmailLabel(created) } : { success: false, error: "No label returned" };
    });
  }

  /**
   * Fetch metadata via raw IMAP socket — sends GETMETADATA and parses lines
   * with the provided parseFn.
   */
  async fetchMetadataViaRawImap(server, folder, metadataPath, parseFn) {
    const [result] = await this.runRawImap(server, {
      requireMetadata: true,
      steps: [{ parts: [`GETMETADATA "INBOX" (DEPTH infinity) ${metadataPath}`] }],
    });
    if (result.status === "BAD") {
      // BAD: the command is unknown, the server is not Twake Mail.
      throw this.unsupported("GETMETADATA not supported: " + result.line);
    }
    if (result.status !== "OK") {
      throw new Error("GETMETADATA failed: " + result.line);
    }
    return result.untagged.filter(line => line.startsWith("* METADATA")).flatMap(line => parseFn(line));
  }

  /**
   * Runs `options.steps` on a raw IMAP connection, once authenticated: each
   * step is a command, `parts` its text split where the server must answer
   * "+" before a literal. Resolves with one result per step: its tagged
   * status (OK, NO or BAD), that line, and the untagged responses it got.
   * A step that fails does not stop the next ones.
   *
   * `options.requireMetadata`: the server must announce METADATA.
   * `options.xTmail`: the Twake Mail IMAP extensions the steps use, eg
   * ["X-TMAIL-LABEL"]: the server must announce them, and they are enabled
   * (ENABLE X-TMAIL) before the steps.
   */
  async runRawImap(server, options) {
    const steps = options.steps || [];
    const xTmail = options.xTmail || null;
    const host = this.hostOf(server);
    if (!host) {
      throw new Error(`No IMAP host name for account ${server.key}`);
    }
    const port = server.port || 993;
    const { useSSL, startTLS } = this.connectionSecurity(server);
    const username = server.username;
    this.checkAuthMethod(server, useSSL || startTLS);

    // Resolve password before opening the socket.
    // server.password returns the in-memory cached password (set when Thunderbird
    // authenticated with the IMAP server). Falls back to nsILoginManager.
    const password = await this._getImapPassword(server);
    if (!password) {
      // OAuth accounts have no password: they cannot be read this way.
      // Says nothing of the server, unlike the other causes: it may come later.
      const error = this.unsupported("No saved IMAP password for this account");
      error.missingPassword = true;
      throw error;
    }
    const loginParts = this.loginParts(username, password);
    const proxyInfo = await this.resolveProxy(host, port);

    return new Promise((resolve, reject) => {
      try {
        console.log(`Twake Mail: Connecting to ${host}:${port} (SSL: ${useSSL}, STARTTLS: ${startTLS}` +
          `${proxyInfo ? `, proxy: ${proxyInfo.type}` : ""})`);

        const transportService = Cc[
          "@mozilla.org/network/socket-transport-service;1"
        ].getService(Ci.nsISocketTransportService);

        // "starttls" sets up a TLS layer that stays off until asyncStartTLS().
        const socketTypes = useSSL ? ["ssl"] : startTLS ? ["starttls"] : [];
        const transport = transportService.createTransport(
          socketTypes,
          host,
          port,
          proxyInfo,
          null
        );

        transport.setTimeout(Ci.nsISocketTransport.TIMEOUT_CONNECT, 30);
        transport.setTimeout(Ci.nsISocketTransport.TIMEOUT_READ_WRITE, 60);

        const outstream = transport.openOutputStream(0, 0, 0);
        const instream = transport.openInputStream(0, 0, 0);

        const scriptStream = Cc[
          "@mozilla.org/scriptableinputstream;1"
        ].createInstance(Ci.nsIScriptableInputStream);
        scriptStream.init(instream);

        const trace = this.traceEnabled();
        let commandTag = 0;
        // Parts of the command in progress the server must ask for with "+"
        let continuations = [];
        let capabilities = null;
        // Capabilities the server announces once authenticated.
        let authenticatedCapabilities = null;
        let state = "greeting";
        let responseBuffer = "";
        const results = [];
        let stepIndex = 0;
        let stepUntagged = [];
        let enabled = [];

        // Bytes not written yet: the stream is non-blocking, so write() can
        // take part of them, or none while the TLS handshake runs.
        let pending = "";
        const flush = () => {
          while (pending) {
            let written;
            try {
              written = outstream.write(pending, pending.length);
            } catch (e) {
              if (e.name === "NS_BASE_STREAM_WOULD_BLOCK") {
                return;
              }
              throw e;
            }
            pending = pending.slice(written);
          }
        };

        // `shown` replaces the text in the trace: credentials are never logged.
        const send = (text, shown) => {
          if (trace) {
            console.log("Twake Mail: Sending:", shown);
          }
          // write() takes bytes: send the text as UTF-8.
          pending += unescape(encodeURIComponent(`${text}\r\n`));
          flush();
        };

        const sendCommand = (cmd, shown = cmd) => {
          commandTag++;
          send(`A${commandTag} ${cmd}`, `A${commandTag} ${shown}`);
        };

        const fail = (error) => {
          reject(error);
          cleanup();
        };

        const login = () => {
          if (capabilities && capabilities.includes("LOGINDISABLED")) {
            fail(this.unsupported("The server does not accept LOGIN on this connection (LOGINDISABLED)"));
            return;
          }
          // Parts after the first are literals, sent on the server's "+".
          continuations = loginParts.slice(1);
          state = "login";
          sendCommand(loginParts[0], "LOGIN <redacted>");
        };

        // Only capabilities announced once authenticated tell whether the
        // server has METADATA and ENABLE: they often change after login. A
        // server that announces none with its OK to LOGIN (tmail-backend) is
        // asked for them.
        const afterLogin = (line) => {
          const announced = this.parseCapabilities(line) || authenticatedCapabilities;
          if (!announced) {
            state = "authenticated-capability";
            sendCommand("CAPABILITY");
            return;
          }
          authenticated(announced);
        };

        const authenticated = (announced) => {
          if (options.requireMetadata && announced && !announced.includes("METADATA") && !announced.includes("METADATA-SERVER")) {
            fail(this.unsupported("The server does not support IMAP METADATA"));
            return;
          }
          const known = announced || capabilities || [];
          if (xTmail) {
            const missing = ["ENABLE", "X-TMAIL", ...xTmail].filter(capability => !known.includes(capability));
            if (missing.length) {
              fail(this.unsupported("The server does not offer the Twake Mail IMAP extensions: " + missing.join(" ")));
              return;
            }
          }
          const toEnable = [];
          // Without UTF8=ACCEPT (RFC 6855), tmail-backend replaces the
          // non-ASCII characters of quoted values with "?".
          if (known.includes("ENABLE") && known.includes("UTF8=ACCEPT")) {
            toEnable.push("UTF8=ACCEPT");
          }
          // The Twake Mail commands are refused until X-TMAIL is enabled.
          if (xTmail) {
            toEnable.push("X-TMAIL");
          }
          if (toEnable.length) {
            state = "enable";
            sendCommand(`ENABLE ${toEnable.join(" ")}`);
            return;
          }
          nextStep();
        };

        const nextStep = () => {
          if (stepIndex >= steps.length) {
            state = "logout";
            sendCommand("LOGOUT");
            return;
          }
          const step = steps[stepIndex];
          state = "step";
          stepUntagged = [];
          continuations = step.parts.slice(1);
          sendCommand(step.parts[0], step.shown || step.parts[0]);
        };

        // Upgrades the connection after the server's OK to STARTTLS. Reading
        // stops meanwhile; anything the server sent before the handshake is
        // dropped (it was not protected), and so are the capabilities.
        const upgrade = () => {
          state = "upgrading";
          responseBuffer = "";
          capabilities = null;
          Promise.resolve()
            .then(() => transport.tlsSocketControl.QueryInterface(Ci.nsITLSSocketControl).asyncStartTLS())
            .then(() => {
              state = "capability";
              sendCommand("CAPABILITY");
              schedule();
            })
            .catch((error) => fail(new Error("STARTTLS failed: " + (error.message || error))));
        };

        const schedule = () => {
          Services.tm.currentThread.dispatch(
            { run: processResponse },
            Ci.nsIThread.DISPATCH_NORMAL
          );
        };

        const processResponse = () => {
          try {
            flush();
            const available = scriptStream.available();
            if (available > 0) {
              responseBuffer += scriptStream.read(available);

              // A response ends with a CRLF that does not announce a
              // literal: "{n}" CRLF is followed by n bytes of the same response.
              for (let end; (end = this.responseEnd(responseBuffer)) >= 0;) {
                const line = responseBuffer.slice(0, end - 2);
                responseBuffer = responseBuffer.slice(end);
                if (!line) continue;
                if (trace) {
                  console.log("Twake Mail: Received:", line);
                }
                capabilities = this.parseCapabilities(line) || capabilities;

                if (state === "greeting" && line.startsWith("* PREAUTH")) {
                  if (startTLS) {
                    // STARTTLS is not allowed once authenticated: this would stay in clear.
                    fail(new Error("The server pre-authenticated a connection that must use STARTTLS"));
                    return;
                  }
                  afterLogin(line);
                } else if (state === "greeting") {
                  if (!line.startsWith("* OK")) {
                    fail(new Error("Unexpected IMAP greeting: " + line));
                    return;
                  }
                  if (!startTLS) {
                    login();
                  } else if (capabilities && !capabilities.includes("STARTTLS")) {
                    // Never fall back to a cleartext LOGIN: the account asks for TLS.
                    fail(new Error("The server does not offer STARTTLS"));
                    return;
                  } else {
                    state = "starttls";
                    sendCommand("STARTTLS");
                  }
                } else if (state === "starttls") {
                  if (line.match(/^A\d+ OK/)) {
                    upgrade();
                    break;
                  } else if (line.match(/^A\d+ (NO|BAD)/)) {
                    fail(new Error("STARTTLS refused: " + line));
                    return;
                  }
                } else if (state === "capability") {
                  if (line.match(/^A\d+ OK/)) {
                    login();
                  } else if (line.match(/^A\d+ (NO|BAD)/)) {
                    fail(new Error("CAPABILITY failed: " + line));
                    return;
                  }
                } else if (state === "login") {
                  if (line.startsWith("* ") && this.parseCapabilities(line)) {
                    // Sent before the OK to LOGIN: these are the authenticated ones
                    authenticatedCapabilities = this.parseCapabilities(line);
                  } else if (line.startsWith("+") && continuations.length) {
                    send(continuations.shift(), "<redacted>");
                  } else if (line.match(/^A\d+ OK/)) {
                    afterLogin(line);
                  } else if (line.match(/^A\d+ (NO|BAD)/)) {
                    reject(new Error("Login failed: " + line));
                    cleanup();
                    return;
                  }
                } else if (state === "authenticated-capability") {
                  authenticatedCapabilities = this.parseCapabilities(line) || authenticatedCapabilities;
                  if (line.match(/^A\d+ OK/)) {
                    authenticated(authenticatedCapabilities);
                  } else if (line.match(/^A\d+ (NO|BAD)/)) {
                    // Go on with the capabilities known before login.
                    authenticated(null);
                  }
                } else if (state === "enable") {
                  const announcedEnabled = line.match(/^\* ENABLED(.*)$/i);
                  if (announcedEnabled) {
                    enabled.push(...announcedEnabled[1].trim().toUpperCase().split(/\s+/));
                  } else if (line.match(/^A\d+ (OK|NO|BAD)/)) {
                    // A refused UTF8=ACCEPT only costs the non-ASCII characters;
                    // the Twake Mail commands need X-TMAIL.
                    if (xTmail && !enabled.includes("X-TMAIL")) {
                      fail(this.unsupported("The server did not enable X-TMAIL: " + line));
                      return;
                    }
                    nextStep();
                  }
                } else if (state === "step") {
                  const tagged = line.match(/^A\d+ (OK|NO|BAD)\b/i);
                  if (line.startsWith("+") && continuations.length) {
                    send(continuations.shift(), "<literal>");
                  } else if (tagged) {
                    results.push({ status: tagged[1].toUpperCase(), line, untagged: stepUntagged });
                    stepIndex++;
                    nextStep();
                  } else if (line.startsWith("* ")) {
                    stepUntagged.push(line);
                  }
                } else if (state === "logout") {
                  if (line.match(/^A\d+ OK/) || line.startsWith("* BYE")) {
                    resolve(results);
                    cleanup();
                    return;
                  }
                }
              }
            }

            if (state !== "done" && state !== "upgrading") {
              schedule();
            }
          } catch (e) {
            if (e.name !== "NS_BASE_STREAM_WOULD_BLOCK") {
              console.error("Twake Mail: Read error", e);
              reject(e);
              cleanup();
            } else if (state !== "done" && state !== "upgrading") {
              schedule();
            }
          }
        };

        const cleanup = () => {
          state = "done";
          try {
            outstream.close();
            instream.close();
            transport.close(0);
          } catch (e) {
            // Ignore cleanup errors
          }
        };

        Services.tm.currentThread.dispatch(
          { run: processResponse },
          Ci.nsIThread.DISPATCH_NORMAL
        );
      } catch (error) {
        reject(error);
      }
    });
  }

  /**
   * TLS mode of the account: implicit TLS, or STARTTLS before authenticating.
   * trySTARTTLS, deprecated, is handled as alwaysSTARTTLS: no cleartext fallback.
   */
  connectionSecurity(server) {
    const types = Ci.nsMsgSocketType;
    return {
      useSSL: server.socketType === types.SSL,
      startTLS: server.socketType === types.alwaysSTARTTLS ||
        server.socketType === (types.trySTARTTLS ?? 1),
    };
  }

  /**
   * Proxy the raw connection must go through, as Thunderbird's own IMAP
   * connection does: the socket transport service does not look at the proxy
   * settings, its caller resolves them. null when the connection is direct.
   * A SOCKS proxy is the only kind a raw TCP connection can go through: with
   * any other the sync fails rather than connect directly, and so does a
   * failed resolution.
   */
  async resolveProxy(host, port) {
    const proxyService = Cc["@mozilla.org/network/protocol-proxy-service;1"]
      .getService(Ci.nsIProtocolProxyService);
    const uri = Services.io.newURI(`imap://${host.includes(":") ? `[${host}]` : host}:${port}`);
    const proxyInfo = await new Promise((resolve, reject) => {
      proxyService.asyncResolve(uri, 0, {
        QueryInterface: ChromeUtils.generateQI(["nsIProtocolProxyCallback"]),
        onProxyAvailable(request, channel, info, status) {
          if (Components.isSuccessCode(status)) {
            resolve(info);
          } else {
            reject(Components.Exception("Cannot resolve the proxy for the IMAP server", status));
          }
        },
      });
    });
    if (!proxyInfo || proxyInfo.type === "direct") {
      return null;
    }
    if (!/^socks/.test(proxyInfo.type)) {
      throw new Error(`The ${proxyInfo.type} proxy set in Thunderbird cannot carry the IMAP connection`);
    }
    return proxyInfo;
  }

  /**
   * The raw connection authenticates with LOGIN, i.e. a password sent as is:
   * only allowed when the account uses a normal password ("anything" only
   * over TLS). Other methods (encrypted password, Kerberos, NTLM, OAuth...)
   * exist so that the password never travels in clear.
   */
  checkAuthMethod(server, encrypted) {
    const methods = Ci.nsMsgAuthMethod;
    const method = server.authMethod;
    if (method === undefined || method === methods.passwordCleartext || method === methods.old ||
        (encrypted && method === methods.anything)) {
      return;
    }
    throw this.unsupported(`Authentication method ${method} is not supported; it needs a normal password`);
  }

  /**
   * LOGIN command split where the server must answer "+" before a literal.
   * ASCII values are quoted strings (RFC 3501); others, which quoted strings
   * cannot hold, are {n} literals of their UTF-8 bytes. Line breaks and NUL
   * are refused.
   */
  loginParts(username, password) {
    const parts = [];
    let current = "LOGIN";
    for (const value of [String(username), String(password)]) {
      if (/[\r\n\0]/.test(value)) {
        throw new Error("Credentials cannot contain line breaks");
      }
      if (/^[\x01-\x7f]*$/.test(value)) {
        current += ` "${value.replace(/[\\"]/g, "\\$&")}"`;
      } else {
        parts.push(`${current} {${unescape(encodeURIComponent(value)).length}}`);
        current = value;
      }
    }
    parts.push(current);
    return parts;
  }

  /**
   * A command whose arguments are `values`, split like loginParts: ASCII
   * values are quoted strings, others (non-ASCII, line breaks) UTF-8
   * literals; null is NIL.
   */
  commandParts(command, values) {
    const parts = [];
    let current = command;
    for (const value of values) {
      if (value === null || value === undefined) {
        current += " NIL";
        continue;
      }
      const text = String(value);
      if (text.includes("\0")) {
        throw new Error("A value cannot contain NUL");
      }
      if (/^[\x20-\x7e]*$/.test(text)) {
        current += ` "${text.replace(/[\\"]/g, "\\$&")}"`;
      } else {
        parts.push(`${current} {${unescape(encodeURIComponent(text)).length}}`);
        current = text;
      }
    }
    parts.push(current);
    return parts;
  }

  /**
   * Whether the raw IMAP exchange is logged. It holds signatures and Bcc
   * addresses, so it is off unless the extensions.twake-mail.imap-trace
   * preference is set.
   */
  traceEnabled() {
    try {
      return Services.prefs.getBoolPref("extensions.twake-mail.imap-trace", false);
    } catch (e) {
      return false;
    }
  }

  /**
   * The Thunderbird identity of this key: never a new one.
   */
  getIdentity(identityId) {
    const accountManager = Cc[
      "@mozilla.org/messenger/account-manager;1"
    ].getService(Ci.nsIMsgAccountManager);
    // getIdentity would create a missing identity
    const identity = accountManager.allIdentities.find(i => i.key === identityId);
    if (!identity) {
      throw new ExtensionError(`Unknown identity: ${identityId}`);
    }
    return identity;
  }

  /**
   * Capability list announced by a "[CAPABILITY ...]" response code or a
   * "* CAPABILITY" response, upper-cased; null when the line has none.
   */
  parseCapabilities(line) {
    const match = line.match(/\[CAPABILITY ([^\]]*)\]/i) || line.match(/^\* CAPABILITY (.*)$/i);
    return match ? match[1].trim().toUpperCase().split(/\s+/) : null;
  }

  /**
   * Short text for an error shown to the user. Network and TLS failures come
   * as raw XPCOM errors ("Component returned failure code: 0x804b000d
   * (NS_ERROR_CONNECTION_REFUSED) [nsIScriptableInputStream.available]"):
   * the caller logs those, the popup gets a sentence.
   */
  readableError(error) {
    const text = (error && (error.message || String(error))) || "Unknown error";
    const name = ((error && error.name) || "").match(/^NS_ERROR_\w+$/)?.[0] ||
      text.match(/\b(NS_ERROR_\w+)\b/)?.[1];
    const messages = {
      NS_ERROR_CONNECTION_REFUSED: "cannot connect to the server",
      NS_ERROR_UNKNOWN_HOST: "unknown server name",
      NS_ERROR_NET_TIMEOUT: "the server did not answer in time",
      NS_ERROR_NET_INTERRUPT: "the connection to the server was lost",
      NS_ERROR_NET_RESET: "the connection to the server was lost",
      NS_ERROR_OFFLINE: "Thunderbird is offline",
      NS_ERROR_PROXY_CONNECTION_REFUSED: "cannot connect to the proxy",
    };
    if (name && messages[name]) return messages[name];
    // NSS and PSM errors (certificate, handshake) belong to the security module.
    const result = error && typeof error.result === "number" ? error.result : NaN;
    if ((result & 0xffff0000) >>> 0 === 0x805a0000 || /^(SEC|SSL)_ERROR_/.test(name || error?.name || "")) {
      return "the secure connection to the server failed";
    }
    if (/^Login failed\b/.test(text)) return "the server refused the login";
    if (name || /^Component returned failure code/.test(text)) return "cannot read from the server";
    return text;
  }

  /**
   * Error for an account that cannot hold Twake Mail metadata: the sync skips
   * it instead of reporting a failure.
   */
  unsupported(message) {
    const error = new Error(message);
    error.unsupported = true;
    return error;
  }

  /**
   * Retrieve the IMAP password for a given server.
   *
   * Primary: server.password — Thunderbird caches this after the first
   * successful IMAP login in the session (no UI prompt, no keyring access).
   *
   * Fallback: nsILoginManager.searchLoginsAsync(), or findLogins() on
   * versions without it.
   */
  async _getImapPassword(server) {
    // Primary: in-memory cache on the server object
    try {
      const cached = server.password;
      if (cached) return cached;
    } catch (e) {
      // not exposed in this context, fall through
    }

    // Fallback: login manager
    const host = this.hostOf(server);
    const port = server.port || 993;
    const username = server.username;
    const loginManager = Cc[
      "@mozilla.org/login-manager;1"
    ].getService(Ci.nsILoginManager);

    const candidates = [
      [`imap://${host}`, `imap://${host}`],
      [`imap://${host}:${port}`, `imap://${host}:${port}`],
      [`imap://${host}:${port}`, ""],
      [`imap://${host}`, ""],
    ];

    for (const [origin, realm] of candidates) {
      try {
        // Thunderbird 153 removed findLogins(); searchLoginsAsync() exists since 128.
        const logins = typeof loginManager.searchLoginsAsync === "function"
          ? await loginManager.searchLoginsAsync(realm ? { origin, httpRealm: realm } : { origin })
          : await loginManager.findLogins(origin, null, realm);
        if (logins && logins.length) {
          for (const login of logins) {
            if (login.username === username) return login.password;
          }
        }
      } catch (e) {
        // try next candidate
      }
    }
    return null;
  }

  /**
   * Length of the first complete response in `buffer` (bytes, one character
   * each), CRLF included; -1 until it has fully arrived. A line ending with a
   * literal announcement "{n}" or "{n+}" goes on after the n bytes that follow.
   */
  responseEnd(buffer) {
    let from = 0;
    for (;;) {
      const end = buffer.indexOf("\r\n", from);
      if (end < 0) return -1;
      const literal = /\{(\d+)\+?\}$/.exec(buffer.slice(from, end));
      if (!literal) return end + 2;
      from = end + 2 + Number(literal[1]);
      if (from > buffer.length) return -1;
    }
  }

  /**
   * Entries of a "* METADATA mailbox (entry value ...)" response (RFC 5464),
   * as [lower-cased entry name, value] pairs. Names and values may be atoms,
   * quoted strings or literals; values may also be NIL (null). Values are
   * decoded from UTF-8. An unsolicited response, which lists entry names
   * without values, has none. Throws on a malformed response, so that a
   * misread is reported instead of being taken as an empty list.
   */
  /**
   * Reads the values of an IMAP response one after the other: atoms, quoted
   * strings or literals (their bytes, one character each), NIL being null.
   */
  scanner(response, malformed) {
    let pos = 0;
    const take = (regex) => {
      regex.lastIndex = pos;
      const match = regex.exec(response);
      if (match) pos = regex.lastIndex;
      return match;
    };
    const string = () => {
      take(/ */y);
      let match = take(/"((?:[^"\\\r\n]|\\.)*)"/y);
      if (match) return match[1].replace(/\\(.)/g, "$1");
      match = take(/\{(\d+)\+?\}\r\n/y);
      if (match) {
        const value = response.substr(pos, Number(match[1]));
        pos += value.length;
        return value;
      }
      match = take(/[^\s()"{}]+/y);
      if (match) return match[0].toUpperCase() === "NIL" ? null : match[0];
      throw malformed();
    };
    const atEnd = () => {
      take(/ */y);
      return pos >= response.length;
    };
    return { take, string, atEnd };
  }

  utf8(bytes) {
    try {
      return decodeURIComponent(escape(bytes));
    } catch (e) {
      return bytes;
    }
  }

  /**
   * Values of an untagged "* NAME value ..." response of a Twake Mail IMAP
   * extension, decoded from UTF-8, NIL being null. Throws on a malformed
   * response.
   */
  parseTmailValues(response, name) {
    const malformed = () => new Error(`Unreadable ${name} response`);
    const { take, string, atEnd } = this.scanner(response, malformed);
    if (!take(new RegExp(`\\* ${name}(?= |$)`, "iy"))) throw malformed();
    const values = [];
    while (!atEnd()) {
      const value = string();
      values.push(value === null ? null : this.utf8(value));
    }
    return values;
  }

  /**
   * * X-TMAIL-LABEL id display-name color keyword description access
   */
  parseTmailLabel(response) {
    const [id, displayName, color, keyword, description, access] = this.parseTmailValues(response, "X-TMAIL-LABEL");
    if (!id || !displayName || !keyword) throw new Error("Unreadable X-TMAIL-LABEL response");
    const label = { id, keyword, displayName, readOnly: String(access).toUpperCase() === "READ-ONLY" };
    if (color) label.color = color;
    if (description) label.description = description;
    return label;
  }

  parseMetadata(response) {
    const malformed = () => new Error("Unreadable METADATA response");
    const { take, string } = this.scanner(response, malformed);
    const utf8 = (bytes) => this.utf8(bytes);

    if (!take(/\* METADATA /iy)) throw malformed();
    string(); // mailbox
    if (!take(/ *\(/y)) return [];
    const entries = [];
    for (;;) {
      take(/ */y);
      if (take(/\)/y)) break;
      const name = string();
      const value = string();
      if (name === null) throw malformed();
      entries.push([name.toLowerCase(), value === null ? null : utf8(value)]);
    }
    return entries;
  }

  /**
   * Values under `prefix`, by item: { itemId: { property: value } }.
   */
  metadataItems(response, prefix) {
    const items = new Map();
    for (const [name, value] of this.parseMetadata(response)) {
      if (value === null || !name.startsWith(prefix)) continue;
      const [id, property, ...rest] = name.slice(prefix.length).split("/");
      if (!id || !property || rest.length) continue;
      if (!items.has(id)) items.set(id, {});
      items.get(id)[property] = value;
    }
    return items;
  }

  parseLabelsResponse(response) {
    const labels = [];
    for (const [id, p] of this.metadataItems(response, "/private/vendor/tmail/labels/")) {
      const label = { id, keyword: p.keyword, displayName: p.displayname };
      if (p.color !== undefined) label.color = p.color;
      if (label.keyword && label.displayName) labels.push(label);
    }
    return labels;
  }

  parseIdentitiesResponse(response) {
    const identities = [];
    for (const [hash, p] of this.metadataItems(response, "/private/vendor/tmail/identities/")) {
      const identity = { hash, id: p.id, email: p.email };
      if (p.displayname !== undefined) identity.displayName = p.displayname;
      if (p.sortorder !== undefined) identity.sortOrder = parseInt(p.sortorder, 10) || 0;
      if (p.html !== undefined) identity.htmlSignature = p.html;
      if (p.text !== undefined) identity.textSignature = p.text;
      if (p.maydelete !== undefined) identity.mayDelete = p.maydelete === "true";
      if (p.replyto !== undefined) identity.replyTo = p.replyto;
      if (p.bcc !== undefined) identity.bcc = p.bcc;
      if (identity.id && identity.email) identities.push(identity);
    }
    return identities;
  }

};
