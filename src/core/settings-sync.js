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

  // What the last sync applied of display.remote.images: true (shown), false
  // (blocked) or null (nothing). Saved: remote content is shown once, when the
  // Twake Mail settings change, not over a later choice made in Thunderbird.
  _remoteImagesShown: null,

  // Accounts whose messages hold no tracking remote content
  ACCOUNT_TYPES_WITHOUT_MAIL: ["none", "local", "rss"],

  /**
   * Applies the senders of the last sync, saved: the Sender is added from
   * startup, before a sync reads the settings again.
   */
  async init() {
    try {
      const data = await browser.storage.local.get([
        TWAKE_MAIL.STORAGE_KEYS.TEAM_SENDERS,
        TWAKE_MAIL.STORAGE_KEYS.REMOTE_IMAGES_SHOWN,
      ]);
      this._remoteImagesShown = data[TWAKE_MAIL.STORAGE_KEYS.REMOTE_IMAGES_SHOWN] ?? null;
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
    const failedIds = new Set();
    for (const account of accounts) {
      try {
        const result = await this.syncAccount(account);
        if (result) {
          remoteImages.set(account.id, result.remoteImages);
        }
      } catch (error) {
        failedIds.add(account.id);
        failures.push(`${account.name}: ${error.message}`);
      }
    }
    await this._applyRemoteImages(remoteImages, failedIds);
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
   * only, all read, and is undone when another account is added.
   */
  async _applyRemoteImages(remoteImages, failedIds) {
    const values = [...remoteImages.values()];
    let shown = this._remoteImagesShown;
    if (values.includes(false)) {
      shown = false;
      await browser.imapMetadata.setRemoteContentBlocked(true);
    } else if (shown === true || values.includes(true)) {
      const others = (await browser.accounts.list()).filter((account) =>
        !this.ACCOUNT_TYPES_WITHOUT_MAIL.includes(account.type) && !remoteImages.has(account.id));
      if (others.some((account) => !failedIds.has(account.id))) {
        if (shown === true) {
          await browser.imapMetadata.setRemoteContentBlocked(true);
        }
        shown = null;
      } else if (!others.length && values.includes(true) && shown !== true) {
        shown = true;
        await browser.imapMetadata.setRemoteContentBlocked(false);
      }
    }
    if (shown !== this._remoteImagesShown) {
      this._remoteImagesShown = shown;
      await browser.storage.local.set({ [TWAKE_MAIL.STORAGE_KEYS.REMOTE_IMAGES_SHOWN]: shown });
    }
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
