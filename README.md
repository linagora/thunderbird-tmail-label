# Twake Mail for Thunderbird

A Thunderbird extension that brings Twake Mail features to Thunderbird. The first feature is label synchronization: labels defined on the Twake Mail server appear as native Thunderbird tags.

## Features

- **Label sync**: Labels from the Twake Mail server appear as Thunderbird tags; a tag created in Thunderbird becomes a Twake Mail label
- **Identity sync (read-only)**: Custom identities (display name, email, HTML signature, reply-to, BCC) are pulled from the server and applied to Thunderbird identities
- **Settings sync (read-only)**: Twake Mail settings (read receipts, remote content, sending anonymously from team mailboxes) apply to Thunderbird
- **Autocomplete**: Recipients are completed from Twake Mail contacts, through a "Twake Mail" address book
- **Native integration**: Uses Thunderbird's built-in tag and identity UIs
- **Auto-sync**: Configurable automatic synchronization on startup and at regular intervals
- **Multi-account**: Supports multiple IMAP accounts simultaneously
- **Calendar attachments (prototype)**: Attach local files, download embedded attachments and open Drive attachment links

> **Note**: Identities are read-only: they are edited in Twake Mail. Labels are created from
> Thunderbird with the Twake Mail IMAP extensions; renaming or deleting them is done in Twake Mail.

## Requirements

- Thunderbird 128 or later
- Twake Mail server with IMAP METADATA support (RFC 5464)

## Installation

### From Source (Development)

1. Clone this repository
2. Open Thunderbird
3. Go to **Add-ons and Themes** (Ctrl+Shift+A)
4. Click the gear icon → **Debug Add-ons**
5. Click **Load Temporary Add-on**
6. Select the `manifest.json` file from this directory

### From XPI (Release)

1. Download the `.xpi` file from releases
2. Open Thunderbird → Add-ons and Themes
3. Click the gear icon → **Install Add-on From File**
4. Select the downloaded `.xpi` file

## How It Works

Both features use IMAP METADATA (RFC 5464) with a `GETMETADATA "INBOX" (DEPTH infinity)` command.

### Labels

```
/private/vendor/tmail/labels/{labelId}/keyword → UUID (IMAP keyword)
/private/vendor/tmail/labels/{labelId}/displayname → Human-readable name
/private/vendor/tmail/labels/{labelId}/color → (optional) Color hex code
```

The extension creates Thunderbird tags whose key matches the Twake Mail keyword UUID. Since the IMAP keyword is shared between the two clients, tagging a message in either app is reflected in the other.

A tag created in Thunderbird becomes a label of every Twake Mail account, with the tag key as keyword, through the
`X-TMAIL-LABEL` IMAP extension of tmail-backend (`ENABLE X-TMAIL`, then `X-TMAIL-LABEL-CREATE name color keyword`).
The label id derives from the keyword, so only tags whose key is made of letters, digits, `-`, `_` and `#` can become
labels: not the default tags (`$label1` to `$label5`), nor tags whose name is not ASCII. Accounts whose server does not
offer the extension are left alone.

The tags that were in Thunderbird before are pushed the same way at each sync: those of no server label (the tags of a
label made from Thunderbird go to every account) whose name no server label has. A same-named tag is taken for a
leftover of an older sync, and replaced by the tag of the label.

### Settings

The settings of each account are read with the `X-TMAIL-SETTINGS` IMAP extension of tmail-backend
(`X-TMAIL-SETTINGS-GET`), and applied one way: they are changed in Twake Mail.

| Twake Mail setting | In Thunderbird |
|---|---|
| `read.receipts.always` | "Request a return receipt" by default on each identity of the account (the identity then uses its own receipt preferences, copied from the global ones unless the account already customised them) |
| `display.remote.images` | Remote content shown or blocked (`mailnews.message_display.disable_remote_image`). One preference for every account: blocked when one account blocks it; shown only when every mail account is a Twake Mail one, and only when the setting changes, so blocking it again in Thunderbird lasts. It is blocked while there is another account |
| `team-mailbox.send.anonymously` | When off, a message sent from a team mailbox identity has a `Sender` header naming the user, like in Twake Mail |

A setting the server does not hold leaves the Thunderbird preference alone; `team-mailbox.send.anonymously` is then off,
as in Twake Mail. The other settings of Twake Mail (`language`, `appearance.theme`, `display.sender.priority`,
`sentry.user-opt-in`, `ai.label-categorization.enabled`, ...) have no Thunderbird counterpart or would change Thunderbird
as a whole, and are not applied.

An identity is a team mailbox's when the account lists its mailbox under `#TeamMailbox` (`LIST "" "#TeamMailbox*"`,
whatever the delimiter): `#TeamMailbox.name` for `name@domain`, `domain` being the user's, or
`#TeamMailbox/name@domain`. The senders are saved, so they apply from startup, before the first sync.

### Autocomplete

The extension adds a "Twake Mail" address book (`addressBooks.provider`) with no card of its own: when Thunderbird
completes a recipient, it asks the Twake Mail autocomplete of every account whose server offers it, with the
`X-TMAIL-AUTOCOMPLETE` IMAP extension of tmail-backend, from 2 characters typed, once the user pauses typing for
300 ms (each search opens an IMAP connection per account). The search text is never logged, even
with the IMAP trace on.

### Identities

```
/private/vendor/tmail/identities/{hash}/id → Identity UUID
/private/vendor/tmail/identities/{hash}/displayname → Display name
/private/vendor/tmail/identities/{hash}/email → Email address
/private/vendor/tmail/identities/{hash}/html → HTML signature
/private/vendor/tmail/identities/{hash}/text → Plain-text signature
/private/vendor/tmail/identities/{hash}/replyto → (optional) Reply-to address
/private/vendor/tmail/identities/{hash}/bcc → (optional) BCC address
```

Only custom identities (`maydelete: true`) are synced. The extension matches server identities to Thunderbird identities by UUID (stored mapping) or email (first-sync fallback), then updates name, signature, reply-to, and BCC.

HTML signatures are sanitised before they are applied: only `http(s):`, `cid:` and `data:image/` resources and `http(s):`, `mailto:`, `tel:` and `cid:` links are kept, so that a signature can not name local files. `srcset`, scripts, event handlers, frames and inline SVG are removed. The plain-text signature is used when nothing is left of the HTML one.

Labels and identities can only be created or deleted on the server side (e.g. via Twake Mail Admin).

## Testing with Docker

Start a Twake Mail test server:

```bash
docker run -p 8000:8000 -p 993:993 -d chibenwa/tmail-backend:memory-imap-label

# Get container ID
CONTAINER_ID=$(docker ps -q --filter ancestor=chibenwa/tmail-backend:memory-imap-label)

# Create test user
docker exec -ti $CONTAINER_ID james-cli addUser alice@localhost 123456
```

Provision labels using Twake Mail Admin, then verify via IMAP:

```bash
openssl s_client -connect 127.0.0.1:993
# Then type:
a0 login alice@localhost 123456
A1 GETMETADATA "INBOX" (DEPTH infinity) /private/vendor/tmail/labels
a2 logout
```

Configure Thunderbird:
1. Add account: alice@localhost / 123456, IMAP server: 127.0.0.1:993 (SSL)
2. Install the extension
3. Click the extension icon → Sync Labels

## QA environment

`scripts/qa-environment/` starts a disposable environment for manual or agent driven QA, in Docker only (Linux or any
Docker host): tmail-backend (in memory, IMAP METADATA, JMAP) and Thunderbird on a virtual X display, the extension
built from the working tree installed, the accounts `alice@example.com` and `bob@example.com` (password `secret`)
configured, each with labels, a custom identity (HTML signature, reply-to, bcc) and mails tagged with them.

```bash
scripts/qa-environment/build.sh                                 # the Thunderbird of Debian trixie (an ESR)
THUNDERBIRD_VERSION=128.5.0esr scripts/qa-environment/build.sh  # or any version of Mozilla; esr, latest, beta
scripts/qa-environment/start.sh                                 # then a VNC viewer on 127.0.0.1:15900
scripts/qa-environment/stop.sh
```

The Thunderbird of Mozilla is its Linux build from archive.mozilla.org, checked against the release's SHA512SUMS.
Change the server side with JMAP (`http://127.0.0.1:18900/jmap`, basic authentication, `Label/set`, `Identity/set`)
or the WebAdmin (`http://127.0.0.1:18901`). Agents drive the desktop through its MCP server (stdio,
`docker exec -i tmail-label-qa-thunderbird /opt/desktop/desktop-mcp.py`): screenshots, mouse, keyboard, the AT-SPI
accessibility tree (accessible names and roles, as screen readers get them) and Thunderbird's console.

## Project Structure

```
thunderbird-tmail-label/
├── manifest.json                           # Extension manifest
├── experiment-apis/
│   └── imap-metadata/
│       ├── api.js                          # IMAP METADATA privileged API
│       └── schema.json                     # API schema
├── src/
│   ├── background.js                       # Background service worker
│   ├── core/
│   │   ├── constants.js                    # Configuration constants
│   │   └── label-sync.js                   # Label synchronization service
│   └── ui/
│       ├── popup.html                      # Popup UI
│       ├── popup.css                       # Popup styles
│       └── popup.js                        # Popup logic
├── icons/                                  # Extension icons
└── _locales/
    ├── en/messages.json                    # English translations
    └── fr/messages.json                    # French translations
```

## Development

### Calendar attachments (prototype)

1. In the toolbar or the event's **Attachments** tab, choose **Attach > Webpage…** to attach a URL or **Attach > File from computer...** to attach a local file
2. Save the event, then click an attachment's filename to download an embedded file or open a Drive link in your browser
3. Use **Remove** in the editor to remove an attachment

Files are stored in the ICS as `ATTACH;ENCODING=BASE64;VALUE=BINARY` and decoded locally when downloaded.
HTTP/HTTPS attachments, including Drive sharing links with `X-FILENAME`, appear in the same list and keep their original URI.

- **Server**: Set `CALDAV_BINARY_ATTACHMENT_MODE=allow` for esn-sabre; the default `filter` removes inline attachments
- **Limits**: 5 MiB per file, 10 MiB per event; empty files are rejected. Server and proxy request limits must account for BASE64 overhead (about 33%)
- **Compatibility**: Tested on Thunderbird 158.0.1 on macOS; other versions and operating systems are not yet verified

Run attachment tests:

```bash
node --test tests/calendar-attachment-data.test.cjs
```

### Debugging

1. Open Thunderbird → Tools → Developer Tools → Error Console
2. Filter by "Twake Mail" to see extension logs

The IMAP commands and responses of the label and identity sync are not logged by default: they hold
signatures and Bcc addresses. To log them, set `extensions.twake-mail.imap-trace` to `true` in
Settings → General → Config Editor. Credentials are never logged, even then; review the trace before
sharing it, since it still contains the account's metadata.

### Creating XPI

```bash
zip -r ../twake-mail-thunderbird.xpi . -x "*.git*" -x "*.DS_Store"
```

## License

AGPL v3

## Contributing

Issues and pull requests welcome.
