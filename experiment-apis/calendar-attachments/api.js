/* global ExtensionAPI, Services, ChromeUtils, Cc, Ci, IOUtils */
"use strict";

var { ExtensionSupport } = ChromeUtils.importESModule("resource:///modules/ExtensionSupport.sys.mjs");
var { CalAttachment } = ChromeUtils.importESModule("resource:///modules/CalAttachment.sys.mjs");
var { openLinkExternally } = ChromeUtils.importESModule("resource:///modules/LinkHelper.sys.mjs");
// Thunderbird 153 has no hidden DOM window on Linux and Windows, so base64 goes
// through ChromeUtils: its URL-safe alphabet is mapped to the standard one.
var encodeBase64 = bytes => ChromeUtils.base64URLEncode(bytes, { pad: true })
  .replace(/-/g, "+").replace(/_/g, "/");
var decodeBase64 = text => new Uint8Array(ChromeUtils.base64URLDecode(
  text.replace(/\+/g, "-").replace(/\//g, "_"), { padding: "require" }));
const FILE_FROM_COMPUTER_LABEL = "File from computer...";

var CalendarAttachmentData = {
  MAX_FILE_BYTES: 5 * 1024 * 1024,
  MAX_EVENT_BYTES: 10 * 1024 * 1024,

  isBinary(attachment) {
    return attachment.getParameter("VALUE")?.toUpperCase() === "BINARY" ||
      attachment.encoding?.toUpperCase() === "BASE64";
  },

  isWebLink(attachment) {
    return this.isLink(attachment) &&
      ["http", "https"].includes(attachment.uri.scheme?.toLowerCase());
  },

  // Any link, whatever its scheme: Thunderbird's Attach > Webpage accepts
  // them all. Only http(s) links are opened.
  isLink(attachment) {
    return !this.isBinary(attachment) && !!attachment.uri;
  },

  displayName(attachment) {
    if (this.isBinary(attachment)) {
      return this.fileName(attachment);
    }
    const label = this.plainLabel(attachment.getParameter("X-FILENAME")) ||
      this.plainLabel(attachment.getParameter("FILENAME"));
    if (!label || label === attachment.uri.spec) {
      return attachment.uri.spec;
    }
    // The sender of the event chooses the label: always show first where the
    // link really goes, so that "Budget.xlsx" cannot hide a phishing site.
    let host = "";
    try {
      host = attachment.uri.host;
    } catch {
      // No host: show the URL instead.
    }
    return `${host || attachment.uri.spec} — ${label}`;
  },

  // Label without control and formatting characters (bidi overrides and
  // isolates, zero-width...), which could reorder or hide the host shown
  // next to it, and short enough not to push it out of sight.
  plainLabel(value) {
    const label = String(value ?? "").replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ")
      .replace(/\p{Cf}/gu, "").replace(/\s+/g, " ").trim();
    return label.length > 100 ? `${label.slice(0, 99)}…` : label;
  },

  fileName(attachment) {
    return this.safeName(attachment.getParameter("FILENAME") ||
      attachment.getParameter("X-FILENAME") || "attachment.bin");
  },

  // File name without path separators, control characters or formatting
  // characters (bidi overrides and isolates, zero-width...): the sender of
  // the event chooses it, and "report\u202Efdp.exe" would otherwise be shown
  // and proposed for saving as "reportexe.pdf".
  safeName(name) {
    // Trimmed with loops, after the truncation: a /[. ]+$/ pattern is
    // quadratic on a long run of dots or spaces followed by another character.
    const clean = String(name).replace(/[\p{Cc}\p{Zl}\p{Zp}/\\:]/gu, "_")
      .replace(/\p{Cf}/gu, "");
    const trimmed = c => c === "." || c === " ";
    let start = 0;
    while (start < clean.length && trimmed(clean[start])) {
      start++;
    }
    const kept = clean.slice(start, start + 180);
    let end = kept.length;
    while (end > 0 && trimmed(kept[end - 1])) {
      end--;
    }
    return kept.slice(0, end) || "attachment.bin";
  },

  encode(bytes) {
    if (!bytes.length || bytes.length > this.MAX_FILE_BYTES) {
      throw new Error("Choose a non-empty file no larger than 5 MiB.");
    }
    return encodeBase64(bytes);
  },

  base64(attachment) {
    if (attachment.encoding?.toUpperCase() !== "BASE64") {
      throw new Error("This inline attachment does not use BASE64 encoding.");
    }
    const raw = attachment.rawData || "";
    if (raw.length > Math.ceil(this.MAX_EVENT_BYTES / 3) * 4 + 1024) {
      throw new Error("This inline attachment is too large to save (limit: 5 MiB).");
    }
    const encoded = raw.replace(/\s/g, "");
    const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
    const payload = padding ? encoded.slice(0, -padding) : encoded;
    if (encoded.length % 4 !== 0 || /[^A-Za-z0-9+/]/.test(payload)) {
      throw new Error("This attachment contains invalid BASE64 data.");
    }
    if (this.decodedSize(encoded) > this.MAX_FILE_BYTES) {
      throw new Error("This inline attachment is too large to save (limit: 5 MiB).");
    }
    return encoded;
  },

  decodedSize(encoded) {
    return encoded.length * 3 / 4 - (encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0);
  },

  decode(attachment) {
    return decodeBase64(this.base64(attachment));
  },
};

var calendarAttachments = class extends ExtensionAPI {
  getAPI(context) {
    this.windows = new Map();
    this.documents = new Map();
    this.data = CalendarAttachmentData;
    context.callOnClose(this);
    return { calendarAttachments: { start: async () => this.start(context.extension.id) } };
  }

  start(id) {
    if (this.listenerId) {
      return;
    }
    this.listenerId = `${id}-calendar-attachments`;
    this.watchUploadErrors();
    ExtensionSupport.registerWindowListener(this.listenerId, {
      chromeURLs: [
        "chrome://messenger/content/messenger.xhtml",
        "chrome://calendar/content/calendar-event-dialog.xhtml",
        "chrome://calendar/content/calendar-summary-dialog.xhtml",
      ],
      onLoadWindow: win => this.watchWindow(win),
      onUnloadWindow: win => this.forgetWindow(win),
    });
  }

  watchUploadErrors() {
    const { CalDavItemRequest } = ChromeUtils.importESModule("resource:///modules/caldav/CalDavRequest.sys.mjs");
    const { CalDavCalendar } = ChromeUtils.importESModule("resource:///modules/CalDavCalendar.sys.mjs");
    const requests = CalDavItemRequest.prototype;
    const calendars = CalDavCalendar.prototype;
    const commitDescriptor = Object.getOwnPropertyDescriptor(requests, "commit");
    const commit = requests.commit;
    const report = calendars.reportDavError;
    const pending = new WeakSet();
    const owner = this;
    let active = true;

    // Observe the completed PUT before Offline Support converts a 503 into a
    // locally cached save. The HTTP response and retry behaviour stay intact.
    const wrappedCommit = async function (...args) {
      const response = await commit.apply(this, args);
      if (!active || response.status !== 503) {
        return response;
      }
      try {
        if (response.nsirequest.getResponseHeader("X-Twake-Attachment-Error") !== "upload-failed") {
          return response;
        }
      } catch {
        return response;
      }
      const win = Services.wm.getMostRecentWindow("mail:3pane");
      if (win && this.calendar) {
        pending.add(this.calendar);
        win.setTimeout(() => {
          pending.delete(this.calendar);
          if (active && !win.closed) {
            owner.showError(win.document, new Error("Could not upload the attachment. Please try saving the event again."));
          }
        }, 0);
      }
      return response;
    };
    const wrappedReport = function (code, ...args) {
      // Uncached calendars otherwise show a second, technical error dialog.
      if (pending.has(this) && code === Ci.calIErrors.DAV_PUT_ERROR) {
        return;
      }
      return report.call(this, code, ...args);
    };
    requests.commit = wrappedCommit;
    calendars.reportDavError = wrappedReport;
    this.stopWatchingUploadErrors = () => {
      active = false;
      if (requests.commit === wrappedCommit) {
        if (commitDescriptor) {
          Object.defineProperty(requests, "commit", commitDescriptor);
        } else {
          delete requests.commit;
        }
      }
      if (calendars.reportDavError === wrappedReport) {
        calendars.reportDavError = report;
      }
    };
  }

  watchWindow(win) {
    const scan = () => {
      this.discover(win.document);
      for (const frame of win.document.querySelectorAll("iframe, browser")) {
        if (frame.contentDocument) {
          this.discover(frame.contentDocument);
        }
      }
    };
    const onLoad = () => scan();
    win.addEventListener("load", onLoad, true);
    // The event editor can be an asynchronously inserted browser in a tab.
    const timer = win.setInterval(scan, 500);
    this.windows.set(win, { onLoad, timer });
    scan();
  }

  discover(doc) {
    const editor = doc?.documentURI === "chrome://calendar/content/calendar-item-iframe.xhtml";
    const summary = doc?.documentURI === "chrome://calendar/content/calendar-summary-dialog.xhtml";
    if ((!editor && !summary) || this.documents.has(doc)) {
      return;
    }
    const state = { doc, editor, root: null, timer: null, observer: null, hiddenNative: new Map() };
    this.documents.set(doc, state);
    state.unload = () => this.forgetDocument(doc);
    doc.defaultView.addEventListener("unload", state.unload, { once: true });
    // Calendar loads the item asynchronously after its document has loaded.
    const ready = attempts => {
      if (!this.documents.has(doc)) {
        return;
      }
      const win = doc.defaultView;
      if ((editor && win.onLoad?.hasLoaded) || (summary && win.calendarItem)) {
        try {
          this.mount(state);
        } catch (error) {
          console.error("Twake Mail: Cannot initialize calendar attachments", doc.documentURI, error);
        }
      } else if (attempts > 0) {
        state.timer = win.setTimeout(() => ready(attempts - 1), 100);
      } else {
        console.warn("Twake Mail: Calendar item did not initialize", doc.documentURI);
      }
    };
    ready(100);
  }

  element(doc, name, attributes = {}) {
    const node = doc.createXULElement(name);
    for (const [key, value] of Object.entries(attributes)) {
      // Native calendar documents can reject style attributes through their CSP.
      if (key === "style") {
        node.style.cssText = value;
      } else {
        node.setAttribute(key, value);
      }
    }
    return node;
  }

  button(doc, label, action, attributes = {}) {
    const button = this.element(doc, "button", { label, ...attributes });
    button.addEventListener("command", () => {
      Promise.resolve().then(action).catch(error => this.showError(doc, error));
    });
    return button;
  }

  openMenuOnReturn(event, button, popup) {
    if (event.key !== "Enter" || event.target !== button) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (event.type === "keydown" && !button.disabled && popup.state === "closed") {
      popup.openPopup(button, "after_start");
    }
  }

  mount(state) {
    const { doc, editor } = state;
    const win = doc.defaultView;
    const root = doc.createElementNS("http://www.w3.org/1999/xhtml", "div");
    root.id = "twake-inline-attachments";
    root.style.cssText = "display: flex; flex-direction: column; box-sizing: border-box; padding: 8px 4px; margin: 4px 0; min-width: 320px;";
    state.root = root;
    const header = this.element(doc, "hbox", { align: "center", style: "margin-bottom: 4px;" });
    state.heading = doc.createElementNS("http://www.w3.org/1999/xhtml", "span");
    state.heading.style.cssText = "font-weight: 600; flex: 1; margin: 0; padding: 0;";
    header.append(state.heading);
    root.append(header);
    state.rows = this.element(doc, "vbox", { style: "display: flex; flex-direction: column; gap: 2px; margin: 0; padding: 0;" });
    root.append(state.rows);
    if (editor) {
      const toolbar = win.parent.document;
      const add = this.element(doc, "button", {
        label: toolbar.getElementById("button-url")?.getAttribute("label") || "Attach",
        type: "menu",
      });
      const popup = this.element(doc, "menupopup");
      const webpage = this.element(doc, "menuitem", {
        label: toolbar.getElementById("button-attach-url")?.getAttribute("label") ||
          doc.getElementById("attachment-popup-attachPage")?.getAttribute("label") || "Webpage...",
        command: "cmd_attach_url",
      });
      const file = this.element(doc, "menuitem", { label: FILE_FROM_COMPUTER_LABEL });
      file.addEventListener("command", () => this.attachFiles(state).catch(error => this.showError(doc, error)));
      popup.append(webpage, file);
      add.append(popup);
      // A menu button does not consume Return: it would reach the event dialog
      // and save and close it. Open the menu instead, as a click does.
      add.addEventListener("keydown", event => this.openMenuOnReturn(event, add, popup));
      add.addEventListener("keypress", event => this.openMenuOnReturn(event, add, popup));
      header.append(add);
      state.add = add;
      const list = doc.getElementById("attachment-link");
      list.before(root);
      state.observer = new win.MutationObserver(() => this.render(state));
      state.observer.observe(list, { childList: true });
      state.observer.observe(doc.getElementById("item-calendar"), { attributes: true });
      state.menus = [];
      if (toolbar.documentURI === "chrome://calendar/content/calendar-event-dialog.xhtml") {
        for (const id of ["button-attach-menupopup", "options-attachments-menupopup"]) {
          const menu = toolbar.getElementById(id);
          if (menu) {
            const item = this.element(menu.ownerDocument, "menuitem", { label: FILE_FROM_COMPUTER_LABEL });
            item.addEventListener("command", () => {
              doc.getElementById("event-grid-tabs").selectedItem = doc.getElementById("event-grid-tab-attachments");
              this.attachFiles(state).catch(error => this.showError(doc, error));
            });
            menu.append(item);
            state.menus.push(item);
          }
        }
      }
    } else {
      const summary = doc.getElementById("calendar-item-summary");
      const details = summary.querySelector(".calendar-summary-table");
      if (details) {
        details.after(root);
      } else {
        summary.after(root);
        root.style.paddingInline = "24px";
      }
    }
    this.render(state);
    if (!editor) {
      win.sizeToContent();
    }
  }

  attachments(state) {
    const win = state.doc.defaultView;
    return state.editor ? Object.values(win.gAttachMap) : win.calendarItem.getAttachments();
  }

  restoreNative(state) {
    for (const [node, hidden] of state.hiddenNative) {
      node.hidden = hidden;
    }
    state.hiddenNative.clear();
  }

  syncNative(state, attachments) {
    this.restoreNative(state);
    const hide = node => {
      state.hiddenNative.set(node, node.hidden);
      node.hidden = true;
    };
    if (state.editor) {
      const list = state.doc.getElementById("attachment-link");
      const managed = new Set(attachments.map(attachment => attachment.hashId));
      for (const item of list.children) {
        if (item.attachment && managed.has(item.attachment.hashId)) {
          hide(item);
        }
      }
      if (![...list.children].some(item => !item.hidden)) {
        hide(list);
      }
    } else {
      const summary = state.doc.getElementById("calendar-item-summary");
      const urls = new Set(attachments.filter(attachment => this.data.isWebLink(attachment))
        .map(attachment => attachment.uri.spec));
      const items = [...summary.querySelectorAll(".attachment-template")].filter(item => !item.hidden);
      for (const item of items) {
        if (urls.has(item.querySelector("label")?.getAttribute("value"))) {
          hide(item);
        }
      }
      const row = summary.querySelector(".attachments-row");
      if (row && items.length && items.every(item => item.hidden)) {
        hide(row);
      }
    }
  }

  render(state) {
    const { doc, editor } = state;
    const win = doc.defaultView;
    // The editor lists every link, to remove it. The summary leaves a link that
    // is not http(s) in Thunderbird's own row, which opens it as Thunderbird does.
    const attachments = this.attachments(state).filter(att => this.data.isBinary(att) ||
      (editor ? this.data.isLink(att) : this.data.isWebLink(att)));
    this.syncNative(state, attachments);
    const focus = this.focusedRowControl(state);
    state.rows.replaceChildren();
    state.heading.textContent = attachments.length ? `Attachments (${attachments.length})` : "Attachments";
    state.root.hidden = !editor && attachments.length === 0;
    state.root.style.display = state.root.hidden ? "none" : "flex";
    const readOnly = editor && (win.gIsReadOnly || win.calendarItem.calendar.readOnly);
    if (editor) {
      state.add.disabled = readOnly;
      const count = this.attachments(state).length;
      doc.getElementById("event-grid-tab-attachments").label = count
        ? `${win.attachmentTabLabel} (${count})` : win.attachmentTabLabel;
      for (const item of state.menus) {
        item.disabled = readOnly;
      }
    }
    if (editor && !attachments.length) {
      state.rows.append(this.element(doc, "description", { value: "Attach a webpage or choose a file from your computer." }));
    }
    for (const attachment of attachments) {
      const row = this.element(doc, "hbox", { align: "center", style: "display: flex; align-items: center; margin: 0; padding: 0; min-height: 0;" });
      const binary = this.data.isBinary(attachment);
      const name = this.data.displayName(attachment);
      if (binary || this.data.isWebLink(attachment)) {
        const download = doc.createElementNS("http://www.w3.org/1999/xhtml", "a");
        download.textContent = name;
        download.setAttribute("href", binary ? "#" : attachment.uri.spec);
        download.style.cssText = "display: block; color: var(--link-color, #58a6ff); text-decoration: underline; cursor: pointer; overflow-wrap: anywhere; min-width: 0; flex: 1; margin: 0; padding: 2px 0;";
        download.addEventListener("click", event => {
          event.preventDefault();
          Promise.resolve().then(() => binary
            ? this.saveFile(state, attachment)
            : openLinkExternally(attachment.uri, { addToHistory: false }))
            .catch(error => this.showError(doc, error));
        });
        download.setAttribute("title", binary ? "Download attachment" : attachment.uri.spec);
        row.append(download);
      } else {
        // Another scheme (ftp:, mailto:, javascript:...) is listed so that it can be
        // removed, as plain text: it is not opened.
        const text = doc.createElementNS("http://www.w3.org/1999/xhtml", "span");
        text.textContent = name;
        text.setAttribute("title", attachment.uri.spec);
        text.style.cssText = "display: block; overflow-wrap: anywhere; min-width: 0; flex: 1; margin: 0; padding: 2px 0;";
        row.append(text);
      }
      if (editor && !readOnly) {
        row.append(this.button(doc, "Remove", () => {
          const list = doc.getElementById("attachment-link");
          const nativeItem = [...list.children].find(item => item.attachment?.hashId === attachment.hashId);
          if (nativeItem) {
            // Use native deletion to keep its list, save map and cloud-file cleanup in sync.
            list.selectedItem = nativeItem;
            win.deleteAttachment();
          } else {
            delete win.gAttachMap[attachment.hashId];
            win.updateAttachment();
          }
          win.updateAccept();
          // render() moves the focus from this removed button to the Remove button now in its place
          this.render(state);
        }, { "aria-label": `Remove ${name}`, tooltiptext: `Remove ${name}` }));
      }
      state.rows.append(row);
    }
    this.restoreFocus(state, focus);
  }

  /**
   * The position of the focused control of the rows, which render() is about to
   * replace: [row index, index in the row], or null when the focus is elsewhere.
   */
  focusedRowControl(state) {
    const active = state.doc.activeElement;
    const row = [...state.rows.children].find(child => child.contains(active));
    return row ? [[...state.rows.children].indexOf(row), [...row.children].findIndex(child => child.contains(active))] : null;
  }

  /**
   * Keep the focus in the block when render() replaced the focused control: on the
   * control at the same place (the last row when that row is gone, after a Remove),
   * or on Attach when no row is left. The list's observer renders again after a
   * Remove, so a focus set only by the Remove handler would be lost.
   */
  restoreFocus(state, focus) {
    if (!focus) {
      return;
    }
    const rows = [...state.rows.children].filter(row => row.children.length);
    const row = rows[Math.min(focus[0], rows.length - 1)];
    const control = row?.children[Math.min(focus[1], row.children.length - 1)];
    (control || state.add).focus();
  }

  async attachFiles(state) {
    const win = state.doc.defaultView;
    if (win.gIsReadOnly || win.calendarItem.calendar.readOnly) {
      return;
    }
    const picker = Cc["@mozilla.org/filepicker;1"].createInstance(Ci.nsIFilePicker);
    picker.init(win.browsingContext, "Attach files to this event", Ci.nsIFilePicker.modeOpenMultiple);
    picker.appendFilters(Ci.nsIFilePicker.filterAll);
    const result = await new Promise(resolve => picker.open(resolve));
    if (result !== Ci.nsIFilePicker.returnOK || !this.documents.has(state.doc)) {
      return;
    }
    let total = this.attachments(state).filter(att => this.data.isBinary(att))
      .reduce((sum, att) => sum + this.data.decodedSize(this.data.base64(att)), 0);
    const pending = [];
    const hashes = new Set(Object.keys(win.gAttachMap));
    for (const file of picker.files) {
      const bytes = await this.readFile(file);
      const attachment = new CalAttachment();
      attachment.rawData = this.data.encode(bytes);
      attachment.encoding = "BASE64";
      attachment.setParameter("FILENAME", this.data.safeName(file.leafName));
      try {
        attachment.formatType = Cc["@mozilla.org/mime;1"].getService(Ci.nsIMIMEService).getTypeFromFile(file);
      } catch {
        attachment.formatType = "application/octet-stream";
      }
      if (!hashes.has(attachment.hashId)) {
        total += bytes.length;
        hashes.add(attachment.hashId);
        pending.push(attachment);
      }
      if (total > this.data.MAX_EVENT_BYTES) {
        throw new Error("The total size of embedded files must not exceed 10 MiB.");
      }
    }
    if (!this.documents.has(state.doc) || win.gIsReadOnly || win.calendarItem.calendar.readOnly) {
      return;
    }
    // Keep the original binary objects in Thunderbird's save map. A local URI
    // here would replace the bytes when the user saves the event.
    for (const attachment of pending) {
      win.addAttachment(attachment);
    }
    win.updateAccept();
    this.render(state);
  }

  /**
   * The bytes of a picked file. A file that is missing or cannot be read
   * (nsIFile and IOUtils errors) is reported by its name: the raw error only
   * goes to the console.
   */
  async readFile(file) {
    let size;
    let bytes;
    try {
      size = file.fileSize;
      if (size <= this.data.MAX_FILE_BYTES) {
        bytes = await IOUtils.read(file.path, { maxBytes: this.data.MAX_FILE_BYTES + 1 });
      }
    } catch (error) {
      console.error("Twake Mail: Could not read the file to attach", file.path, error);
      throw new Error(`${file.leafName}: the file could not be read.`);
    }
    // The file may have grown since its size was read
    if (size > this.data.MAX_FILE_BYTES || bytes.length > this.data.MAX_FILE_BYTES) {
      throw new Error(`${file.leafName}: choose a file no larger than 5 MiB.`);
    }
    return bytes;
  }

  async saveFile(state, attachment) {
    const win = state.doc.defaultView;
    const bytes = this.data.decode(attachment);
    const picker = Cc["@mozilla.org/filepicker;1"].createInstance(Ci.nsIFilePicker);
    picker.init(win.browsingContext, "Save embedded attachment", Ci.nsIFilePicker.modeSave);
    picker.defaultString = this.data.fileName(attachment);
    picker.appendFilters(Ci.nsIFilePicker.filterAll);
    const result = await new Promise(resolve => picker.open(resolve));
    if (result === Ci.nsIFilePicker.returnOK || result === Ci.nsIFilePicker.returnReplace) {
      await IOUtils.write(picker.file.path, bytes, { mode: result === Ci.nsIFilePicker.returnReplace ? "overwrite" : "create" });
    }
  }

  showError(doc, error) {
    console.error("Twake Mail: Calendar attachment operation failed", doc.defaultView?.calendarItem?.id, error);
    if (!doc.defaultView?.closed) {
      Services.prompt.alert(doc.defaultView, "Calendar attachment", error.message || String(error));
    }
  }

  forgetDocument(doc) {
    const state = this.documents.get(doc);
    if (!state) {
      return;
    }
    doc.defaultView.clearTimeout(state.timer);
    doc.defaultView.removeEventListener("unload", state.unload);
    state.observer?.disconnect();
    this.restoreNative(state);
    state.root?.remove();
    if (state.editor && state.root && !doc.defaultView.closed) {
      doc.defaultView.updateAttachment();
    }
    for (const item of state.menus || []) {
      item.remove();
    }
    this.documents.delete(doc);
  }

  forgetWindow(win) {
    const watcher = this.windows.get(win);
    win.removeEventListener("load", watcher?.onLoad, true);
    win.clearInterval(watcher?.timer);
    this.windows.delete(win);
    for (const doc of this.documents.keys()) {
      if (doc.defaultView.top === win) {
        this.forgetDocument(doc);
      }
    }
  }

  close() {
    this.stopWatchingUploadErrors?.();
    if (this.listenerId) {
      ExtensionSupport.unregisterWindowListener(this.listenerId);
    }
    for (const win of this.windows.keys()) {
      this.forgetWindow(win);
    }
  }
};
