/**
 * Twake Mail for Thunderbird - Identity Synchronization Service
 *
 * Synchronizes Twake Mail custom identities (mayDelete: true) from IMAP METADATA
 * into Thunderbird identities via the browser.identities WebExtension API.
 *
 * Matching strategy:
 *   - Primary key: server identity UUID stored in _identityMap (accountId → UUID → tbIdentityId)
 *   - First-sync fallback: match by email address among unmapped TB identities
 *   - If no match: create a new TB identity
 */

const IdentitySyncService = {
  _initialized: false,

  // accountId -> Map(serverIdentityId -> { serverIdentity, tbIdentityId, pendingDelete? })
  // pendingDelete: the server removed the identity but deleting it in Thunderbird
  // failed; the next sync tries again.
  _identityMap: new Map(),

  async init() {
    if (this._initialized) return;
    await this._loadState();
    this._initialized = true;
    console.log("Twake Mail: Identity sync service initialized");
  },

  async _loadState() {
    try {
      const data = await browser.storage.local.get(
        TWAKE_MAIL.STORAGE_KEYS.IDENTITY_MAP
      );
      const saved = data[TWAKE_MAIL.STORAGE_KEYS.IDENTITY_MAP];
      if (saved) {
        for (const [accountId, entries] of Object.entries(saved)) {
          this._identityMap.set(accountId, new Map(Object.entries(entries)));
        }
      }
    } catch (error) {
      console.error("Twake Mail: Failed to load identity state", error);
    }
  },

  async _saveState() {
    try {
      const obj = {};
      for (const [accountId, entries] of this._identityMap) {
        obj[accountId] = Object.fromEntries(entries);
      }
      await browser.storage.local.set({
        [TWAKE_MAIL.STORAGE_KEYS.IDENTITY_MAP]: obj,
      });
    } catch (error) {
      console.error("Twake Mail: Failed to save identity state", error);
    }
  },

  async syncAll() {
    const accounts = await browser.imapMetadata.getImapAccounts();
    const failures = [];
    for (const account of accounts) {
      try {
        await this.syncAccount(account.id);
      } catch (error) {
        failures.push(`${account.name}: ${error.message}`);
      }
    }
    if (failures.length) {
      throw new Error(failures.join("; "));
    }
  },

  async syncAccount(accountId) {
    console.log("Twake Mail: Syncing identities for account", accountId);

    const result = await browser.imapMetadata.getIdentities(accountId);
    // Throw before the cleanup below: a failed read must not delete identities.
    if (!result.success && result.unsupported) {
      console.log("Twake Mail: Skipping account without Twake Mail identities", accountId, result.error);
      return;
    }
    if (!result.success) {
      console.warn("Twake Mail: Failed to fetch identities for account", accountId, result.error);
      throw new Error(result.error || "Could not read the identities");
    }

    // Only sync custom identities (mayDelete: true)
    const serverIdentities = (result.identities || []).filter(
      (i) => i.mayDelete === true
    );
    console.log("Twake Mail: Found", serverIdentities.length, "custom identities on server");

    const tbIdentities = await browser.identities.list(accountId);
    const tbById = new Map(tbIdentities.map((i) => [i.id, i]));

    if (!this._identityMap.has(accountId)) {
      this._identityMap.set(accountId, new Map());
    }
    const accountMap = this._identityMap.get(accountId);

    // Build set of already-mapped TB identity IDs so fallback matching skips them.
    // An identity the server removed is left out: a server identity with the same
    // email takes it over instead of creating a duplicate.
    const serverIds = new Set(serverIdentities.map((i) => i.id));
    const mappedTbIds = new Set(
      Array.from(accountMap)
        .filter(([serverId]) => serverIds.has(serverId))
        .map(([, e]) => e.tbIdentityId)
    );

    const failures = [];
    for (const serverIdentity of serverIdentities) {
      try {
        await this._syncIdentity(
          accountId, serverIdentity, accountMap, tbById, tbIdentities, mappedTbIds
        );
      } catch (error) {
        console.warn("Twake Mail: Could not apply identity", serverIdentity.displayName, error);
        failures.push(`${serverIdentity.displayName || serverIdentity.email}: ${error.message}`);
      }
    }

    // Remove TB identities whose server counterpart no longer exists
    let defaultTbId;
    for (const [serverId, entry] of accountMap) {
      if (serverIds.has(serverId)) continue;
      // Already gone from Thunderbird (removed by hand): nothing to delete.
      if (!tbById.has(entry.tbIdentityId)) {
        accountMap.delete(serverId);
        continue;
      }
      if (defaultTbId === undefined) {
        defaultTbId = await this._defaultIdentityId(accountId);
      }
      // Thunderbird never deletes the default identity of an account: retrying
      // would fail at every sync, so it is kept and forgotten.
      if (entry.tbIdentityId === defaultTbId) {
        console.warn("Twake Mail: Keeping the default identity of the account", entry.tbIdentityId);
        accountMap.delete(serverId);
        continue;
      }
      try {
        await browser.identities.delete(entry.tbIdentityId);
        console.log("Twake Mail: Deleted identity", entry.tbIdentityId);
        accountMap.delete(serverId);
      } catch (e) {
        // Keep the entry so that the next sync tries the delete again.
        console.warn("Twake Mail: Could not delete identity", entry.tbIdentityId, e);
        entry.pendingDelete = true;
      }
    }

    await this._saveState();
    if (failures.length) {
      throw new Error(`Could not apply identities (${failures.join("; ")})`);
    }
  },

  async _defaultIdentityId(accountId) {
    try {
      return (await browser.identities.getDefault(accountId))?.id ?? null;
    } catch (e) {
      console.warn("Twake Mail: Could not read the default identity", accountId, e);
      return null;
    }
  },

  async _syncIdentity(accountId, serverIdentity, accountMap, tbById, tbIdentities, mappedTbIds) {
    const details = this._buildDetails(serverIdentity);
    const existing = accountMap.get(serverIdentity.id);

    if (existing && tbById.has(existing.tbIdentityId)) {
      // Known mapping → update
      await browser.identities.update(existing.tbIdentityId, details);
      // Clear a bcc the server no longer has
      if (serverIdentity.bcc || existing.serverIdentity?.bcc) {
        await browser.imapMetadata.setIdentityBcc(existing.tbIdentityId, serverIdentity.bcc || "");
      }
      // Give Thunderbird its separator back when the server signature no longer has one
      const hadSeparator = !!existing.serverIdentity && this._startsWithSigSep(this._buildDetails(existing.serverIdentity));
      if (this._startsWithSigSep(details) || hadSeparator) {
        await browser.imapMetadata.setIdentitySuppressSigSep(existing.tbIdentityId, this._startsWithSigSep(details));
      }
      existing.serverIdentity = serverIdentity;
      delete existing.pendingDelete;
      console.log("Twake Mail: Updated identity", existing.tbIdentityId, serverIdentity.displayName);
      return;
    }

    // First-sync fallback: find a TB identity with the same email that isn't already mapped
    const matchByEmail = tbIdentities.find(
      (i) => i.email === serverIdentity.email && !mappedTbIds.has(i.id)
    );
    let tbIdentityId;
    if (matchByEmail) {
      await browser.identities.update(matchByEmail.id, details);
      tbIdentityId = matchByEmail.id;
    } else {
      // Create a new TB identity
      tbIdentityId = (await browser.identities.create(accountId, details)).id;
    }
    mappedTbIds.add(tbIdentityId);
    // A removed server identity mapped to the identity taken over: it is no longer to delete
    for (const [otherId, entry] of accountMap) {
      if (otherId !== serverIdentity.id && entry.tbIdentityId === tbIdentityId) {
        accountMap.delete(otherId);
      }
    }
    // Map it before the bcc: a failed bcc must not create a second identity at the next sync,
    // which retries it on the known mapping
    accountMap.set(serverIdentity.id, { serverIdentity, tbIdentityId });
    if (serverIdentity.bcc) {
      await browser.imapMetadata.setIdentityBcc(tbIdentityId, serverIdentity.bcc);
    }
    if (this._startsWithSigSep(details)) {
      await browser.imapMetadata.setIdentitySuppressSigSep(tbIdentityId, true);
    }
    console.log(matchByEmail ? "Twake Mail: Matched identity by email" : "Twake Mail: Created identity",
      tbIdentityId, serverIdentity.displayName);
  },

  _buildDetails(serverIdentity) {
    const details = {
      name: serverIdentity.displayName,
      email: serverIdentity.email,
    };
    // TB identities API uses a single `signature` field; signatureIsPlainText
    // controls whether it's rendered as HTML or plain text.
    const html = serverIdentity.htmlSignature ? this._sanitizeSignature(serverIdentity.htmlSignature) : "";
    if (html || (serverIdentity.htmlSignature && !serverIdentity.textSignature)) {
      // Set even when nothing is left of it: an update without a signature would keep
      // the one applied before.
      details.signature = html;
      details.signatureIsPlainText = false;
    } else if (serverIdentity.textSignature) {
      details.signature = serverIdentity.textSignature;
      details.signatureIsPlainText = true;
    }
    if (serverIdentity.replyTo) details.replyTo = serverIdentity.replyTo;
    // The identities API has no bcc (it rejects the whole call): see imapMetadata.setIdentityBcc
    return details;
  },

  /**
   * The signature without what could name a local resource: Thunderbird's composer
   * loads the signature with the rights of the user and may attach the files it
   * names (file:, resource:, chrome:...) to the mails sent. Only the web, mailto:,
   * tel:, cid: and embedded images are kept.
   */
  _sanitizeSignature(html) {
    const doc = new DOMParser().parseFromString(html, "text/html");
    let removed = 0;
    const drop = (el) => {
      el.remove();
      removed++;
    };
    // Never needed by a signature, and able to load resources in ways of their own
    // (or, for template, to hide its content from querySelectorAll)
    doc.querySelectorAll(
      "script, iframe, frame, frameset, object, embed, applet, link, meta, base, template, noscript, svg, math"
    ).forEach(drop);

    const urlAttributes = [
      "src", "href", "background", "poster", "data", "action", "formaction", "cite", "longdesc", "lowsrc", "xlink:href",
    ];
    for (const el of doc.querySelectorAll("*")) {
      const isImage = el.localName === "img";
      const hadSource = el.hasAttribute("src") || el.hasAttribute("srcset");
      for (const name of urlAttributes) {
        if (el.hasAttribute(name) && !this._isAllowedUrl(el.getAttribute(name), name === "href")) {
          el.removeAttribute(name);
          removed++;
        }
      }
      // A list of URLs, that src stands for
      if (el.hasAttribute("srcset")) {
        el.removeAttribute("srcset");
        removed++;
      }
      if (el.hasAttribute("style") && !this._isAllowedCss(el.getAttribute("style"))) {
        el.removeAttribute("style");
        removed++;
      }
      for (const name of el.getAttributeNames()) {
        // moz-do-not-send="false" has Thunderbird fetch a web URL and attach what it answers
        const attaches = name === "moz-do-not-send" && el.getAttribute(name) !== "true";
        if (attaches || name.startsWith("on")) {
          el.removeAttribute(name);
          removed++;
        }
      }
      if (el.localName === "style" && !this._isAllowedCss(el.textContent)) {
        drop(el);
      } else if (isImage && hadSource && !el.hasAttribute("src")) {
        // Would show as a broken image
        el.remove();
      }
    }
    if (removed) {
      console.warn("Twake Mail: Removed", removed, "unsafe elements or attributes from an identity signature");
    }
    // The parser moves the leading style elements to the head
    const styles = Array.from(doc.head.querySelectorAll("style"), (el) => el.outerHTML);
    // No body left when it was a frameset
    const body = doc.body?.innerHTML ?? "";
    // Only empty markup left around what was removed
    if (removed && !doc.body?.textContent.trim() && !/<img|background/i.test(body)) return "";
    return styles.join("") + body;
  },

  // An allow list: a relative URL, or a scheme written with control characters, is refused
  _isAllowedUrl(url, isLink) {
    const allowed = isLink ? /^\s*(https?:|mailto:|tel:|cid:)/i : /^\s*(https?:|cid:|data:image\/)/i;
    return allowed.test(url);
  },

  // Refuses url() out of the allow list and what names a URL without url(), written
  // as is or with CSS escapes
  _isAllowedCss(css) {
    const unescaped = css.replace(/\\(?:([0-9a-f]{1,6})(?:\r\n|\s)?|(\r\n|[\s\S]))/gi, (_, code, char) => {
      if (!code) return /[\r\n\f]/.test(char) ? "" : char;
      const point = parseInt(code, 16);
      return point <= 0x10ffff ? String.fromCodePoint(point) : "\ufffd";
    });
    const refused = /@import|image-set\(|image-rect\(|\bsrc\(|url\((?![\s"']*(?:https?:|cid:|data:image\/))/i;
    return !refused.test(css) && !refused.test(unescaped);
  },

  /**
   * Whether the signature applied by these details begins with a "--" line, as
   * Twake signatures often do: Thunderbird would add its own "-- " line above it
   * (it only skips it for a signature that begins with "-- " and a line break).
   */
  _startsWithSigSep(details) {
    if (!details.signature) return false;
    let text = details.signature;
    if (!details.signatureIsPlainText) {
      text = text
        .replace(/<!--[\s\S]*?-->/g, "")
        .replace(/<(style|script|head|title)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
        .replace(/<(br|hr)\b[^>]*>/gi, "\n")
        .replace(/<\/?(p|div|pre|blockquote|li|ul|ol|table|tbody|tr|td|th|h[1-6])\b[^>]*>/gi, "\n")
        .replace(/<[^>]*>/g, "")
        .replace(/&nbsp;/gi, " ")
        .replace(/&#(x[0-9a-f]+|\d+);/gi, (entity, code) => {
          const point = code[0].toLowerCase() === "x" ? parseInt(code.slice(1), 16) : parseInt(code, 10);
          return point <= 0x10ffff ? String.fromCodePoint(point) : entity;
        });
    }
    return /^\s*--[ \t\u00a0]*(\r?\n|$)/.test(text);
  },

  getIdentities(accountId) {
    const accountMap = this._identityMap.get(accountId);
    if (!accountMap) return [];
    return Array.from(accountMap.values())
      .filter((e) => !e.pendingDelete)
      .map((e) => e.serverIdentity)
      .filter(Boolean)
      .sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
  },
};
