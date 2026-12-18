/**
 * Twake Mail for Thunderbird - Settings Synchronization Service
 *
 * Applies the Twake Mail settings of each account (X-TMAIL-SETTINGS) to
 * Thunderbird, one way: they are changed in Twake Mail.
 *
 *   read.receipts.always           request a read receipt from the account's identities
 *   display.remote.images          show remote content (one preference for every account,
 *                                  so shown only when every account is a Twake Mail one)
 *   team-mailbox.send.anonymously  without it, a message sent from a team mailbox
 *                                  names the user in Sender, like Twake Mail does
 *
 * A setting the server does not hold leaves the Thunderbird preference alone;
 * team-mailbox.send.anonymously is off then, as in Twake Mail.
 */

const SettingsSyncService = {
  KEYS: {
    READ_RECEIPTS: "read.receipts.always",
    REMOTE_IMAGES: "display.remote.images",
    TEAM_ANONYMOUS: "team-mailbox.send.anonymously",
  },

  // accountId -> { identityId -> { name, email } }: the Sender of the
  // messages sent from its team mailbox identities
  _senders: new Map(),

  // State of display.remote.images, saved: remote content is shown once, when
  // the Twake Mail setting changes, not over a later choice in Thunderbird.
  //   shown      what was last applied: true, false (blocked) or null (nothing)
  //   suspended  blocked because of an account without Twake Mail: "resume" to
  //              show again without it, "keep" when the user had blocked
  //   twakeIds   the accounts known to be Twake Mail ones
  _remoteImages: { shown: null, suspended: null, twakeIds: [] },

  /**
   * Applies the senders of the last sync, saved: the Sender is added from
   * startup, before a sync reads the settings again.
   */
  async init() {
    browser.accounts.onCreated.addListener((id, account) => this._onAccountCreated(account));
    try {
      const data = await browser.storage.local.get([
        TWAKE_MAIL.STORAGE_KEYS.TEAM_SENDERS,
        TWAKE_MAIL.STORAGE_KEYS.REMOTE_IMAGES,
      ]);
      Object.assign(this._remoteImages, data[TWAKE_MAIL.STORAGE_KEYS.REMOTE_IMAGES]);
      for (const [accountId, senders] of Object.entries(data[TWAKE_MAIL.STORAGE_KEYS.TEAM_SENDERS] || {})) {
        this._senders.set(accountId, senders);
      }
      await this._applySenders();
    } catch (error) {
      console.error("Twake Mail: Failed to apply the saved senders", error);
    }
  },

  async _applySenders() {
    await browser.imapMetadata.setIdentitySenders(Object.assign({}, ...this._senders.values()));
  },

  /** "true" or "false" as a boolean; anything else (absent, NIL) is null */
  _boolean(value) {
    if (value === "true") return true;
    if (value === "false") return false;
    return null;
  },

  async syncAll() {
    const accounts = await browser.imapMetadata.getImapAccounts();
    const failures = [];
    // Twake Mail account id -> its display.remote.images (null: not set)
    const remoteImages = new Map();
    for (const account of accounts) {
      try {
        const result = await this.syncAccount(account);
        if (result) {
          remoteImages.set(account.id, result.remoteImages);
        }
      } catch (error) {
        failures.push(`${account.name}: ${error.message}`);
      }
    }
    await this._applyRemoteImages(remoteImages);
    await this._applySenders();
    await browser.storage.local.set({ [TWAKE_MAIL.STORAGE_KEYS.TEAM_SENDERS]: Object.fromEntries(this._senders) });
    if (failures.length) {
      throw new Error(failures.join("; "));
    }
  },

  /**
   * Thunderbird has one preference for the remote content of every account.
   * It is blocked when one Twake Mail account blocks it. Showing it exposes
   * the mail of every account to tracking: that takes Twake Mail accounts
   * only, all read, and is suspended while there is another account.
   * `remoteImages` maps the accounts read to their setting.
   */
  async _applyRemoteImages(remoteImages) {
    const state = this._remoteImages;
    const before = JSON.stringify(state);
    const values = [...remoteImages.values()];
    const unread = (await browser.accounts.list()).filter((account) =>
      this._hasMail(account) && !remoteImages.has(account.id));
    // A known Twake Mail account can be unread for a while: server down,
    // password not typed yet. It is not another account then.
    const unreadTwake = unread.filter((account) => state.twakeIds.includes(account.id));
    state.twakeIds = [...remoteImages.keys(), ...unreadTwake.map((account) => account.id)].sort();

    if (values.includes(false)) {
      state.shown = false;
      state.suspended = null;
      await browser.imapMetadata.setRemoteContentBlocked(true);
    } else if (unread.length > unreadTwake.length) {
      await this._suspendRemoteImages();
    } else if (!unread.length && values.includes(true)) {
      if (state.shown !== true || state.suspended === "resume") {
        await browser.imapMetadata.setRemoteContentBlocked(false);
      }
      state.shown = true;
      state.suspended = null;
    }
    if (JSON.stringify(state) !== before) {
      await this._saveRemoteImages();
    }
  },

  /**
   * Blocks the remote content this extension shows, once: shown again when
   * the other account is gone, unless the user had blocked it already.
   */
  async _suspendRemoteImages() {
    const state = this._remoteImages;
    if (state.shown !== true || state.suspended) return;
    state.suspended = "keep";
    const wasBlocked = await browser.imapMetadata.setRemoteContentBlocked(true);
    if (!wasBlocked) {
      state.suspended = "resume";
    }
  },

  async _saveRemoteImages() {
    await browser.storage.local.set({ [TWAKE_MAIL.STORAGE_KEYS.REMOTE_IMAGES]: this._remoteImages });
  },

  /** A new account may not be a Twake Mail one: the next sync tells. */
  async _onAccountCreated(account) {
    if (!this._hasMail(account)) return;
    try {
      await this._suspendRemoteImages();
      await this._saveRemoteImages();
    } catch (error) {
      console.error("Twake Mail: Failed to block remote content for a new account", error);
    }
  },

  /** Whether the messages of an account may hold tracking remote content */
  _hasMail(account) {
    return !["none", "local", "rss"].includes(account.type);
  },

  /**
   * Applies the settings of an account, but display.remote.images, which it
   * returns: { remoteImages }, or null for an account without Twake Mail.
   */
  async syncAccount(account) {
    const result = await browser.imapMetadata.getTwakeSettings(account.id);
    if (!result.success && result.unsupported) {
      console.log("Twake Mail: Skipping account without Twake Mail settings", account.id, result.error);
      this._senders.delete(account.id);
      return null;
    }
    if (!result.success) {
      throw new Error(result.error || "Could not read the settings");
    }
    const settings = result.settings || {};
    const { identities = [] } = (await browser.accounts.get(account.id)) || {};

    const readReceipts = this._boolean(settings[this.KEYS.READ_RECEIPTS]);
    if (readReceipts !== null) {
      for (const identity of identities) {
        await browser.imapMetadata.setIdentityReturnReceipt(identity.id, readReceipts);
      }
    }

    this._senders.set(account.id, this._teamSenders(account, identities, result.teamMailboxes || [],
      this._boolean(settings[this.KEYS.TEAM_ANONYMOUS]) === true));
    return { remoteImages: this._boolean(settings[this.KEYS.REMOTE_IMAGES]) };
  },

  /**
   * The Sender of the identities of the account's team mailboxes: the user,
   * named like their own identity. A team mailbox listed without domain is
   * in the user's.
   */
  _teamSenders(account, identities, teamMailboxes, anonymous) {
    const user = String(account.username || "").toLowerCase();
    const domain = user.includes("@") ? user.slice(user.lastIndexOf("@") + 1) : null;
    if (anonymous || !domain) return {};
    const teamAddresses = new Set(teamMailboxes.map((name) =>
      (name.includes("@") ? name : `${name}@${domain}`).toLowerCase()));
    const own = identities.find((identity) => (identity.email || "").toLowerCase() === user);
    const senders = {};
    for (const identity of identities) {
      if (teamAddresses.has((identity.email || "").toLowerCase())) {
        senders[identity.id] = { name: own ? own.name || "" : "", email: account.username };
      }
    }
    return senders;
  },
};
