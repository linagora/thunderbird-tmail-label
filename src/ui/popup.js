/**
 * Twake Mail for Thunderbird - Popup Script
 */

// State
let currentAccountId = null;
let accounts = [];
let labels = [];
let identities = [];
let settings = {};

// Elements
const elements = {
  syncStatus: null,
  statusText: null,
  accountsList: null,
  labelsList: null,
  identitiesList: null,
  syncBtn: null,
  autoSync: null,
  syncInterval: null,
};

/**
 * Initialize the popup
 */
async function init() {
  // Get element references
  elements.syncStatus = document.getElementById("sync-status");
  elements.statusText = document.getElementById("status-text");
  elements.accountsList = document.getElementById("accounts-list");
  elements.labelsList = document.getElementById("labels-list");
  elements.identitiesList = document.getElementById("identities-list");
  elements.syncBtn = document.getElementById("sync-btn");
  elements.autoSync = document.getElementById("auto-sync");
  elements.syncInterval = document.getElementById("sync-interval");

  // Setup event listeners
  setupEventListeners();

  // Localize UI
  localizeUI();

  // Load data: the status first, the placeholder must not stay up while the accounts load
  await Promise.all([updateStatus(), loadAccounts(), loadSettings()]);
}

/**
 * Setup event listeners
 */
function setupEventListeners() {
  elements.syncBtn.addEventListener("click", handleSync);
  elements.autoSync.addEventListener("change", handleSettingsChange);
  elements.syncInterval.addEventListener("change", handleSettingsChange);
}

/**
 * Localize UI elements
 */
function localizeUI() {
  document.querySelectorAll("[data-i18n]").forEach((el) => {
    const key = el.getAttribute("data-i18n");
    const message = browser.i18n.getMessage(key);
    if (message) {
      el.textContent = message;
    }
  });
}

/**
 * Load accounts
 */
async function loadAccounts() {
  try {
    const response = await browser.runtime.sendMessage({ type: "GET_ACCOUNTS" });

    if (response.success) {
      accounts = response.accounts;
      renderAccounts();

      // Select first account if any
      if (accounts.length > 0 && !currentAccountId) {
        selectAccount(accounts[0].id);
      }
    } else {
      elements.accountsList.innerHTML = `<div class="placeholder">${response.error || "Failed to load accounts"}</div>`;
    }
  } catch (error) {
    console.error("Failed to load accounts", error);
    elements.accountsList.innerHTML = '<div class="placeholder">Error loading accounts</div>';
  }
}

/**
 * Render accounts list
 */
function renderAccounts() {
  if (accounts.length === 0) {
    elements.accountsList.innerHTML =
      '<div class="placeholder">No IMAP accounts found</div>';
    return;
  }

  // Buttons, so that the rows can be reached with Tab and activated with
  // Return or Space; aria-current tells screen readers which one is shown.
  elements.accountsList.innerHTML = accounts
    .map(
      (account) => `
    <button type="button" class="list-item ${account.id === currentAccountId ? "selected" : ""}"
         data-account-id="${escapeHtml(account.id)}"
         aria-current="${account.id === currentAccountId}">
      <span class="icon" aria-hidden="true">📧</span>
      <span class="name">${escapeHtml(account.name)}</span>
      <span class="meta">${escapeHtml(account.serverHost)}</span>
    </button>
  `
    )
    .join("");

  // Add click handlers
  elements.accountsList.querySelectorAll(".list-item").forEach((item) => {
    item.addEventListener("click", () => {
      selectAccount(item.dataset.accountId);
    });
  });
}

/**
 * Select an account
 */
async function selectAccount(accountId) {
  const hadFocus = elements.accountsList.contains(document.activeElement);
  currentAccountId = accountId;
  renderAccounts();
  if (hadFocus) {
    // Re-rendering replaced the focused row: keep the focus on it.
    [...elements.accountsList.querySelectorAll(".list-item")]
      .find((item) => item.dataset.accountId === accountId)
      ?.focus();
  }
  await Promise.all([loadLabels(accountId), loadIdentities(accountId)]);
}

/**
 * Load labels for an account
 */
async function loadLabels(accountId) {
  elements.labelsList.innerHTML =
    '<div class="loading">Loading labels...</div>';

  try {
    const response = await browser.runtime.sendMessage({
      type: "GET_LABELS",
      accountId: accountId,
    });

    if (response.success) {
      labels = response.labels;
      renderLabels();
    } else {
      elements.labelsList.innerHTML = `<div class="placeholder">${response.error || "Failed to load labels"}</div>`;
    }
  } catch (error) {
    console.error("Failed to load labels", error);
    elements.labelsList.innerHTML =
      '<div class="placeholder">Error loading labels</div>';
  }
}

/**
 * Render labels list
 */
function renderLabels() {
  if (labels.length === 0) {
    elements.labelsList.innerHTML = `<div class="placeholder">${browser.i18n.getMessage("noLabels") || "No labels found on server"}</div>`;
    return;
  }

  elements.labelsList.innerHTML = labels
    .map(
      (label) => `
    <div class="list-item">
      <div class="label-color" style="background: ${label.color || "#999"}"></div>
      <div class="name">${escapeHtml(label.displayName)}</div>
    </div>
  `
    )
    .join("");
}

/**
 * Load identities for an account
 */
async function loadIdentities(accountId) {
  elements.identitiesList.innerHTML =
    '<div class="loading">Loading identities...</div>';

  try {
    const response = await browser.runtime.sendMessage({
      type: "GET_IDENTITIES",
      accountId,
    });

    if (response.success) {
      identities = response.identities;
      renderIdentities();
    } else {
      elements.identitiesList.innerHTML = `<div class="placeholder">${response.error || "Failed to load identities"}</div>`;
    }
  } catch (error) {
    console.error("Failed to load identities", error);
    elements.identitiesList.innerHTML =
      '<div class="placeholder">Error loading identities</div>';
  }
}

/**
 * Render identities list
 */
function renderIdentities() {
  if (identities.length === 0) {
    elements.identitiesList.innerHTML = `<div class="placeholder">${browser.i18n.getMessage("noIdentities") || "No custom identities on server"}</div>`;
    return;
  }

  elements.identitiesList.innerHTML = identities
    .map(
      (identity) => `
    <div class="list-item identity-item">
      <div class="identity-info">
        <div class="name">${escapeHtml(identity.displayName)}</div>
        <div class="meta">${escapeHtml(identity.email)}</div>
      </div>
      ${identity.replyTo ? `<div class="identity-replyto">${escapeHtml(identity.replyTo)}</div>` : ""}
    </div>
  `
    )
    .join("");
}

/**
 * Handle sync button click
 */
async function handleSync() {
  elements.syncBtn.disabled = true;
  elements.syncBtn.classList.add("syncing");
  setStatus("syncing", browser.i18n.getMessage("syncing") || "Syncing...");

  try {
    const response = await browser.runtime.sendMessage({ type: "SYNC_ALL" });

    if (response.success) {
      setStatus("success", browser.i18n.getMessage("syncSuccess") || "Sync complete");

      // Reload labels and identities for current account
      if (currentAccountId) {
        await Promise.all([
          loadLabels(currentAccountId),
          loadIdentities(currentAccountId),
        ]);
      }
    } else {
      setStatus(
        "error",
        browser.i18n.getMessage("syncError", response.error) ||
          `Error: ${response.error}`
      );
    }
  } catch (error) {
    setStatus("error", `Error: ${error.message}`);
  } finally {
    elements.syncBtn.disabled = false;
    elements.syncBtn.classList.remove("syncing");
  }
}

/**
 * Handle settings change
 */
async function handleSettingsChange() {
  settings.autoSyncOnStartup = elements.autoSync.checked;
  settings.syncIntervalMinutes = TWAKE_MAIL.normalizeSyncInterval(elements.syncInterval.value);
  // Show the value actually applied, e.g. 60 for 100 or 2 for 2.5.
  elements.syncInterval.value = settings.syncIntervalMinutes;

  try {
    await browser.runtime.sendMessage({
      type: "SAVE_SETTINGS",
      settings: settings,
    });
  } catch (error) {
    console.error("Failed to save settings", error);
  }
}

/**
 * Load settings
 */
async function loadSettings() {
  try {
    const response = await browser.runtime.sendMessage({ type: "GET_SETTINGS" });

    if (response.success) {
      settings = response.settings;
      elements.autoSync.checked = settings.autoSyncOnStartup;
      elements.syncInterval.value = settings.syncIntervalMinutes;
    }
  } catch (error) {
    console.error("Failed to load settings", error);
  }
}

/**
 * Update sync status
 */
async function updateStatus() {
  try {
    const response = await browser.runtime.sendMessage({ type: "GET_STATUS" });

    if (response.success) {
      const status = response.syncing ? "syncing" : response.status;
      let text;

      if (status === "error" && response.error) {
        text =
          browser.i18n.getMessage("syncError", response.error) ||
          `Error: ${response.error}`;
      } else if (response.lastSyncTime) {
        const date = new Date(response.lastSyncTime);
        text =
          browser.i18n.getMessage("lastSync", date.toLocaleTimeString()) ||
          `Last sync: ${date.toLocaleTimeString()}`;
      } else {
        text = browser.i18n.getMessage("neverSynced") || "Never synced";
      }

      setStatus(status, text);
    }
  } catch (error) {
    console.error("Failed to get status", error);
  }
}

/**
 * Set status display
 */
function setStatus(status, text) {
  elements.syncStatus.className = `status ${status}`;
  elements.statusText.textContent = text;
  // The text is cut to one line: the tooltip shows all of it.
  elements.syncStatus.title = text;
}

/**
 * Escape HTML
 */
function escapeHtml(text) {
  const div = document.createElement("div");
  div.textContent = text;
  return div.innerHTML;
}

// Initialize when DOM is ready
document.addEventListener("DOMContentLoaded", init);
