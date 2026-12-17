/**
 * Twake Mail for Thunderbird - Autocomplete
 *
 * A "Twake Mail" address book that Thunderbird searches as the user types a
 * recipient: it asks the Twake Mail autocomplete of every account whose
 * server offers it (X-TMAIL-AUTOCOMPLETE), and lists no card of its own.
 */

const AutocompleteService = {
  ADDRESS_BOOK: { id: "twake-mail-autocomplete", addressBookName: "Twake Mail", isSecure: false },

  // Searches shorter than this are not sent: too many contacts match.
  MIN_LENGTH: 2,

  // Thunderbird searches at each keystroke: a search waits this long, and is
  // not sent when the user typed on meanwhile.
  DEBOUNCE_MS: 300,
  _latest: 0,

  // Accounts whose server has no autocomplete, not asked again until restart
  _unsupported: new Set(),

  init() {
    if (!browser.addressBooks?.provider?.onSearchRequest) return;
    browser.addressBooks.provider.onSearchRequest.addListener(
      (node, searchString) => this.search(searchString),
      this.ADDRESS_BOOK
    );
  },

  /** vCard text: backslash, comma, semicolon and line breaks escaped */
  _vCardText(value) {
    return String(value).replace(/[\\,;]/g, "\\$&").replace(/\r\n|\r|\n/g, "\\n");
  },

  _vCard({ name, email }) {
    const fn = name || email;
    return [
      "BEGIN:VCARD",
      "VERSION:4.0",
      `FN:${this._vCardText(fn)}`,
      `EMAIL;PREF=1:${this._vCardText(email)}`,
      "END:VCARD",
      "",
    ].join("\r\n");
  },

  /**
   * The contacts of every account matching `searchString`, an address once.
   * An account that fails is left out.
   */
  async search(searchString) {
    const text = String(searchString || "").trim();
    const none = { results: [], isCompleteResult: false };
    const search = ++this._latest;
    if (text.length < this.MIN_LENGTH) {
      return none;
    }
    await new Promise((resolve) => setTimeout(resolve, this.DEBOUNCE_MS));
    if (search !== this._latest) {
      return none;
    }
    const accounts = (await browser.imapMetadata.getImapAccounts())
      .filter((account) => !this._unsupported.has(account.id));
    const answers = await Promise.all(accounts.map(async (account) => {
      const result = await browser.imapMetadata.autocomplete(account.id, text);
      if (!result.success && result.unsupported) {
        this._unsupported.add(account.id);
      } else if (!result.success) {
        console.warn("Twake Mail: Autocomplete failed", account.id, result.error);
      }
      return result.success ? result.contacts : [];
    }));
    // A newer search answers instead.
    if (search !== this._latest) {
      return none;
    }
    const seen = new Set();
    const results = [];
    for (const contact of answers.flat()) {
      const key = contact.email.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      results.push({ vCard: this._vCard(contact) });
    }
    // The server caps its answer: a longer search may find others.
    return { results, isCompleteResult: false };
  },
};
