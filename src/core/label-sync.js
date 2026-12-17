/**
 * Twake Mail for Thunderbird - Label Synchronization Service
 *
 * This service manages the synchronization between TMail server labels
 * and Thunderbird native tags. It maintains a mapping between:
 * - TMail label ID → Thunderbird tag key
 * - TMail keyword (UUID) → IMAP keyword used on messages
 */

const LabelSyncService = {
  // State
  _initialized: false,
  _syncing: false,
  _syncStatus: TWAKE_MAIL.SYNC_STATUS.IDLE,
  _lastSyncTime: null,

  // Label mapping: accountId -> { labelId -> { tmailLabel, tbTagKey } }
  _labelMap: new Map(),

  // Keys of the tags the sync is writing, until they are mapped: their
  // onCreated is not a tag created by the user.
  _writingTagKeys: new Set(),

  // Tag key -> ids of the accounts whose server got its label from
  // Thunderbird: it is pushed once to each, so a label deleted in Twake Mail
  // is not created again.
  _pushedTags: new Map(),

  /**
   * Initialize the sync service
   */
  async init() {
    if (this._initialized) return;

    console.log("Twake Mail: Initializing sync service");

    // Load saved state
    await this._loadState();

    // Listen for Thunderbird tag changes to sync back to server
    this._setupTagListeners();

    this._initialized = true;
    console.log("Twake Mail: Sync service initialized");
  },

  /**
   * Load saved state from storage
   */
  async _loadState() {
    try {
      const data = await browser.storage.local.get([
        TWAKE_MAIL.STORAGE_KEYS.LAST_SYNC,
        TWAKE_MAIL.STORAGE_KEYS.LABEL_MAP,
        TWAKE_MAIL.STORAGE_KEYS.PUSHED_TAGS,
        TWAKE_MAIL.STORAGE_KEYS.SETTINGS,
      ]);

      this._lastSyncTime = data[TWAKE_MAIL.STORAGE_KEYS.LAST_SYNC] || null;

      // Restore label map
      const savedMap = data[TWAKE_MAIL.STORAGE_KEYS.LABEL_MAP];
      if (savedMap) {
        for (const [accountId, labels] of Object.entries(savedMap)) {
          this._labelMap.set(accountId, new Map(Object.entries(labels)));
        }
      }

      for (const [key, accountIds] of Object.entries(data[TWAKE_MAIL.STORAGE_KEYS.PUSHED_TAGS] || {})) {
        this._pushedTags.set(key, new Set(accountIds));
      }

      console.log("Twake Mail: Loaded state, last sync:", this._lastSyncTime);
    } catch (error) {
      console.error("Twake Mail: Failed to load state", error);
    }
  },

  /**
   * Save state to storage
   */
  async _saveState() {
    try {
      // Convert Maps to plain objects for storage
      const labelMapObj = {};
      for (const [accountId, labels] of this._labelMap) {
        labelMapObj[accountId] = Object.fromEntries(labels);
      }

      await browser.storage.local.set({
        [TWAKE_MAIL.STORAGE_KEYS.LAST_SYNC]: this._lastSyncTime,
        [TWAKE_MAIL.STORAGE_KEYS.LABEL_MAP]: labelMapObj,
        [TWAKE_MAIL.STORAGE_KEYS.PUSHED_TAGS]: Object.fromEntries(
          Array.from(this._pushedTags, ([key, accountIds]) => [key, [...accountIds]])),
      });
    } catch (error) {
      console.error("Twake Mail: Failed to save state", error);
    }
  },

  /**
   * Whether a tag key can be the keyword of a Twake Mail label: the label id
   * derives from it, so it must be a JMAP id. Thunderbird's default tags
   * ($label1 to $label5) and the keys of non-ASCII names cannot.
   */
  isLabelKeyword(key) {
    return /^[A-Za-z0-9_#-]{1,255}$/.test(key);
  },

  /**
   * Whether a tag key is a keyword Twake Mail generated (a UUID): the tag of
   * a server label, even when no mapping says so any more (a reinstalled
   * extension), never pushed to another account.
   */
  isGeneratedKeyword(key) {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key);
  },

  /**
   * Creates the labels of `tags` on the Twake Mail server of an account, the
   * tag key being the keyword, and records the push: the next sync maps
   * them. A label that already exists for the keyword is not an error.
   */
  async _pushTags(accountId, tags) {
    if (!tags.length) return;
    const result = await browser.imapMetadata.createLabels(accountId, tags.map(tag => ({
      displayName: tag.tag,
      color: tag.color || undefined,
      keyword: tag.key,
    })));
    if (!result.success && result.unsupported) {
      console.log("Twake Mail: The server cannot create labels", accountId, result.error);
      return;
    }
    if (!result.success) {
      throw new Error(result.error || "Could not create the labels");
    }
    const failures = [];
    result.results.forEach((outcome, i) => {
      if (outcome.success || outcome.exists) {
        if (!this._pushedTags.has(tags[i].key)) this._pushedTags.set(tags[i].key, new Set());
        this._pushedTags.get(tags[i].key).add(accountId);
        if (outcome.success) console.log("Twake Mail: Created label", outcome.label.id, "for tag", tags[i].key);
      } else {
        failures.push(`${tags[i].tag}: ${outcome.error}`);
      }
    });
    await this._saveState();
    if (failures.length) {
      throw new Error("Could not create the labels of " + failures.join("; "));
    }
  },

  /**
   * A tag created in Thunderbird becomes a label of every Twake Mail account
   * (those whose labels the last sync read), unless it is the tag of a label
   * the sync just wrote.
   */
  async _onTagCreated(tag) {
    if (this._writingTagKeys.has(tag.key) || this._ownedTagKeys().has(tag.key)) return;
    if (!this.isLabelKeyword(tag.key) || this.isGeneratedKeyword(tag.key)) {
      console.warn("Twake Mail: The tag cannot become a label, its key is not a valid keyword", tag.key);
      return;
    }
    for (const accountId of this._labelMap.keys()) {
      try {
        await this._pushTags(accountId, [tag]);
      } catch (error) {
        console.error("Twake Mail: Failed to create the label of tag", tag.key, "on account", accountId, error);
      }
    }
  },

  /**
   * Setup listeners for Thunderbird tag changes: a created tag becomes a
   * label, a removed tag is forgotten so the next sync recreates it.
   */
  _setupTagListeners() {
    if (browser.messages.tags.onCreated) {
      browser.messages.tags.onCreated.addListener((tag) => this._onTagCreated(tag));
    }
    if (browser.messages.tags.onDeleted) {
      browser.messages.tags.onDeleted.addListener((key) => {
        // Remove the local mapping entries so they get re-created on next sync
        let changed = false;
        for (const [, labels] of this._labelMap) {
          for (const [labelId, mapping] of labels) {
            if (mapping.tbTagKey === key) {
              labels.delete(labelId);
              changed = true;
            }
          }
        }
        if (changed) this._saveState();
      });
    }
  },

  /**
   * Sync labels for all accounts
   */
  async syncAll() {
    if (this._syncing) {
      console.log("Twake Mail: Sync already in progress");
      return;
    }

    this._syncing = true;
    this._syncStatus = TWAKE_MAIL.SYNC_STATUS.SYNCING;

    try {
      const accounts = await browser.imapMetadata.getImapAccounts();
      console.log("Twake Mail: Syncing", accounts.length, "IMAP accounts");

      // One unreachable account must not stop the others from syncing.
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

      this._lastSyncTime = Date.now();
      this._syncStatus = TWAKE_MAIL.SYNC_STATUS.SUCCESS;
      await this._saveState();

      console.log("Twake Mail: Sync completed successfully");
    } catch (error) {
      console.error("Twake Mail: Sync failed", error);
      this._syncStatus = TWAKE_MAIL.SYNC_STATUS.ERROR;
      throw error;
    } finally {
      this._syncing = false;
    }
  },

  /**
   * Sync labels for a specific account
   */
  async syncAccount(accountId) {
    console.log("Twake Mail: Syncing account", accountId);

    // Fetch labels from TMail server
    const result = await browser.imapMetadata.getLabels(accountId);

    // Throw before the orphan cleanup below: a failed read is not an empty
    // label list, and must not delete the account's tags.
    if (!result.success && result.unsupported) {
      console.log("Twake Mail: Skipping account without Twake Mail labels", accountId, result.error);
      return;
    }
    if (!result.success) {
      console.warn(
        "Twake Mail: Failed to fetch labels for account",
        accountId,
        result.error
      );
      throw new Error(result.error || "Could not read the labels");
    }

    const serverLabels = result.labels || [];
    console.log("Twake Mail: Found", serverLabels.length, "labels on server");

    // Get current Thunderbird tags
    const tbTags = await browser.messages.tags.list();
    const tbTagsByKey = new Map(tbTags.map((t) => [t.key, t]));

    // Push the Thunderbird tags the server lacks before reading its labels
    // into tags, so that they are not taken for leftovers of an older sync.
    const pushFailure = await this._pushMissingTags(accountId, serverLabels, tbTags);

    // Get or create label map for this account
    if (!this._labelMap.has(accountId)) {
      this._labelMap.set(accountId, new Map());
    }
    const accountLabels = this._labelMap.get(accountId);
    // Labels mapped while this sync runs are not orphans of what it read.
    const mappedBefore = new Set(accountLabels.keys());

    for (const label of serverLabels) {
      await this._syncLabelToThunderbird(
        accountId,
        label,
        accountLabels,
        tbTagsByKey,
        tbTags
      );
    }

    // Remove tags for labels that no longer exist on the server
    const serverLabelIds = new Set(serverLabels.map((l) => l.id));
    for (const [labelId, mapping] of accountLabels) {
      if (mappedBefore.has(labelId) && !serverLabelIds.has(labelId)) {
        accountLabels.delete(labelId);
        // Another account may still use the same keyword for one of its labels.
        if (this._ownedTagKeys().has(mapping.tbTagKey)) continue;
        try {
          await browser.messages.tags.delete(mapping.tbTagKey);
          console.log("Twake Mail: Removed deleted label", labelId);
        } catch (error) {
          console.warn("Twake Mail: Failed to delete orphaned tag", error);
        }
      }
    }

    await this._saveState();
    if (pushFailure) {
      throw pushFailure;
    }
  },

  /**
   * Creates on the server the labels of the Thunderbird tags it lacks, once:
   * tags of no account's label, or made in Thunderbird (they go to every
   * account), whose key can be a label id and is not a keyword Twake Mail
   * generated, and whose name no server label has (that one is a leftover of
   * an older sync, which the sync replaces). Resolves with the error of a
   * failed push, which does not stop the sync.
   */
  async _pushMissingTags(accountId, serverLabels, tbTags) {
    const owned = this._ownedTagKeys();
    const keywords = new Set(serverLabels.map((label) => label.keyword.toLowerCase()));
    const names = new Set(serverLabels.map((label) => label.displayName.toLowerCase()));
    const missing = tbTags.filter((tag) => {
      const pushedTo = this._pushedTags.get(tag.key);
      return (!owned.has(tag.key) || pushedTo) && !(pushedTo && pushedTo.has(accountId))
        && !keywords.has(tag.key) && !names.has(tag.tag.toLowerCase()) && !this.isGeneratedKeyword(tag.key);
    });
    const skipped = missing.filter((tag) => !this.isLabelKeyword(tag.key));
    if (skipped.length) {
      console.log("Twake Mail: Tags that cannot become labels, their key is not a valid keyword:",
        skipped.map((tag) => tag.key).join(", "));
    }
    try {
      await this._pushTags(accountId, missing.filter((tag) => this.isLabelKeyword(tag.key)));
      return null;
    } catch (error) {
      console.error("Twake Mail: Failed to create the labels of Thunderbird tags", accountId, error);
      return error;
    }
  },

  /**
   * Keys of the tags that belong to an account's label, other than the given
   * account's own mapping of `exceptLabelId`.
   */
  _ownedTagKeys(exceptAccountId, exceptLabelId) {
    const keys = new Set();
    for (const [accountId, labels] of this._labelMap) {
      for (const [labelId, mapping] of labels) {
        if (accountId === exceptAccountId && labelId === exceptLabelId) continue;
        keys.add(mapping.tbTagKey);
      }
    }
    return keys;
  },

  /**
   * Sync a single Twake Mail label to Thunderbird.
   * The keyword is the IMAP flag Twake Mail sets on messages — it must be
   * used as the TB tag key so the two sides share the same IMAP keyword.
   * Thunderbird tags are global: same-named labels of different accounts have
   * different keywords, so each gets its own tag under the same name.
   */
  async _syncLabelToThunderbird(accountId, label, accountLabels, tbTagsByKey, tbTags) {
    console.log("Twake Mail: Syncing label", label.id, label.displayName);

    // The keyword is the shared IMAP keyword; use it verbatim as the TB tag key.
    const tbTagKey = label.keyword.toLowerCase();
    const existingTag = tbTagsByKey.get(tbTagKey);

    if (!existingTag) {
      // A same-named tag that no account's label owns is a leftover of an
      // older sync (e.g. one using $label1-5). The tags of the other accounts'
      // labels are theirs, and must be kept.
      const owned = this._ownedTagKeys(accountId, label.id);
      const name = label.displayName.toLowerCase();
      for (const tag of tbTags) {
        if (tag.key === tbTagKey || owned.has(tag.key) || !tbTagsByKey.has(tag.key) || tag.tag.toLowerCase() !== name) {
          continue;
        }
        try {
          await browser.messages.tags.delete(tag.key);
          tbTagsByKey.delete(tag.key);
          console.log("Twake Mail: Removed stale tag", tag.key, "for", label.displayName);
        } catch (e) {
          console.warn("Twake Mail: Could not remove stale tag", tag.key, e);
        }
      }
    }

    const needsUpdate =
      !existingTag ||
      existingTag.tag !== label.displayName ||
      (label.color && existingTag.color !== label.color.toUpperCase());
    if (needsUpdate) {
      // Keep the colour of an existing tag unless the label sets one.
      const color = label.color || (existingTag ? undefined : this._paletteColor(tbTagKey, tbTagsByKey));
      this._writingTagKeys.add(tbTagKey);
      try {
        await browser.imapMetadata.putTag(tbTagKey, label.displayName, color);
        tbTagsByKey.set(tbTagKey, {
          key: tbTagKey,
          tag: label.displayName,
          color: (color || existingTag.color).toUpperCase(),
        });
        console.log(
          existingTag ? "Twake Mail: Updated tag" : "Twake Mail: Created tag",
          tbTagKey,
          label.displayName
        );
      } catch (error) {
        console.error("Twake Mail: Failed to write tag", tbTagKey, error);
        this._writingTagKeys.delete(tbTagKey);
        return;
      }
    }

    accountLabels.set(label.id, { tmailLabel: label, tbTagKey });
    this._writingTagKeys.delete(tbTagKey);
  },

  /**
   * Palette colour of a new tag for a label without colour. It depends on the
   * keyword only, so it is the same after a restart or a recreated tag; a
   * colour that another tag already uses is skipped while one is left.
   */
  _paletteColor(keyword, tbTagsByKey) {
    const palette = TWAKE_MAIL.DEFAULT_COLORS;
    let hash = 0x811c9dc5; // FNV-1a
    for (const char of keyword) {
      hash = Math.imul(hash ^ char.codePointAt(0), 0x01000193) >>> 0;
    }
    const used = new Set(
      Array.from(tbTagsByKey.values(), (t) => (t.color || "").toUpperCase())
    );
    for (let i = 0; i < palette.length; i++) {
      const color = palette[(hash + i) % palette.length];
      if (!used.has(color.toUpperCase())) return color;
    }
    return palette[hash % palette.length];
  },

  /**
   * Get all labels for an account
   */
  async getLabels(accountId) {
    const accountLabels = this._labelMap.get(accountId);
    if (!accountLabels) return [];

    return Array.from(accountLabels.values()).map((m) => m.tmailLabel);
  },

  /**
   * Get sync status
   */
  getStatus() {
    return {
      syncing: this._syncing,
      status: this._syncStatus,
      lastSyncTime: this._lastSyncTime,
    };
  },
};
