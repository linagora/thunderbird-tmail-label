/**
 * Twake Mail for Thunderbird - Settings Synchronization Service
 *
 * Applies the Twake Mail settings of each account (X-TMAIL-SETTINGS) to
 * Thunderbird, one way: they are changed in Twake Mail.
 *
 *   read.receipts.always           request a read receipt from the account's identities
 *   display.remote.images          show remote content (one preference for every account)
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

  /**
   * Applies the senders of the last sync, saved: the Sender is added from
   * startup, before a sync reads the settings again.
   */
  async init() {
    try {
      const data = await browser.storage.local.get(TWAKE_MAIL.STORAGE_KEYS.TEAM_SENDERS);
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
    const showRemoteImages = [];
    for (const account of accounts) {
      try {
        await this.syncAccount(account, showRemoteImages);
      } catch (error) {
        failures.push(`${account.name}: ${error.message}`);
      }
    }
    // One preference for every account: blocked when one account blocks.
    if (showRemoteImages.length) {
      await browser.imapMetadata.setRemoteContentBlocked(showRemoteImages.includes(false));
    }
    await this._applySenders();
    await browser.storage.local.set({ [TWAKE_MAIL.STORAGE_KEYS.TEAM_SENDERS]: Object.fromEntries(this._senders) });
    if (failures.length) {
      throw new Error(failures.join("; "));
    }
  },

  /**
   * Applies the settings of an account; its display.remote.images, when the
   * server holds one, joins `showRemoteImages`.
   */
  async syncAccount(account, showRemoteImages = []) {
    const result = await browser.imapMetadata.getTwakeSettings(account.id);
    if (!result.success && result.unsupported) {
      console.log("Twake Mail: Skipping account without Twake Mail settings", account.id, result.error);
      this._senders.delete(account.id);
      return;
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

    const remoteImages = this._boolean(settings[this.KEYS.REMOTE_IMAGES]);
    if (remoteImages !== null) {
      showRemoteImages.push(remoteImages);
    }

    this._senders.set(account.id, this._teamSenders(account, identities, result.teamMailboxes || [],
      this._boolean(settings[this.KEYS.TEAM_ANONYMOUS]) === true));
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
