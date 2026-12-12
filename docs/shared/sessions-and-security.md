# Session isolation, partitions and browser identity

## Multi-partition session sandboxing

Every account runs in its own Chromium session partition. `account-store.ts` names partitions
`persist:magimail_<accountId>`; the default account uses `persist:magimail_personal`
(`DEFAULT_PARTITION` in `apps/magimail/src/constants.ts`). A new account's id comes from
`newAccountId()` in `packages/core`, shared by both apps: `account_` plus a random uuid, so it is
unique across the two apps without coordination and carries neither the created time nor the order.
Accounts already on disk keep the id they were saved with.

```mermaid
graph TD
    subgraph Storage["~/Library/Application Support/Magimail/Partitions/"]
        P1["Partitions/magimail_work/"]
        P2["Partitions/magimail_personal/"]
    end

    subgraph Sessions["Electron Chromium Sessions"]
        S1["session.fromPartition('persist:magimail_work')"]
        S2["session.fromPartition('persist:magimail_personal')"]
    end

    subgraph Views["WebContentsViews"]
        W1["Work Inbox (Always /u/0/)"]
        W2["Personal Inbox (Always /u/0/)"]
    end

    P1 <--> S1 <--> W1
    P2 <--> S2 <--> W2
```

Within its own `persist:` partition, every account is always `/u/0/`. Sharing one session, as
ordinary Chrome does, makes Google index accounts `/u/0/`, `/u/1/` and so on by login order; a
session expiring reorders them and breaks the mapping from tab to account. A partition also carries
its own authentication lifecycle, so logging out of one Google account leaves the others signed in.

### Each app holds its own accounts

Magimail and Magical keep separate accounts files and separate partition prefixes,
`persist:magimail_<accountId>` and `persist:magical_<accountId>`. Signing into an account in one app
leaves the other signed out of it, so the user signs in twice.

### Cookie encryption at rest

Session cookies on disk are encrypted using macOS Keychain. Packaged builds flip the
`enableCookieEncryption` Electron build fuse in `electron-builder.json`, which activates Chromium's
OSCrypt layer.

Chromium derives an encryption key from an entry in the user's login keychain named
`<Product Name> Safe Storage` (`Magimail Safe Storage` and `Magical Safe Storage`). Cookie values in
the SQLite `Cookies` database are stored encrypted in the `encrypted_value` column, leaving the
plaintext `value` column empty.

Chromium seals the cookies. The apps seal the JSON files they write themselves, under a key of their
own; see [Local cache files](#local-cache-files).

## Browser identity and authentication

Google refuses sign-in from browsers it regards as insecure, with _"This browser or app may not be
secure"_. What it checks is consistency: the header, the JavaScript and the engine name have to
agree, or the page will not load.

The apps present one identity on every surface Google can observe: branded Chrome, at the version of
the Chromium the app ships. Sending a Safari User-Agent to the accounts hosts and Chrome everywhere
else does not work: the split lives only in the request headers while the page's JavaScript reports
Chrome, and feature detection, error-stack formats, `window.chrome` and Client Hints support all
identify Blink, which no header work settles.

```mermaid
flowchart TD
    Chromium["process.versions.chrome<br/>(the engine actually running)"] --> Lists["chromeBrands() / chromeFullVersionBrands()<br/>browser-identity.ts"]
    Chromium --> UA["CHROME_USER_AGENT<br/>constants.ts"]

    UA --> Header["Request headers<br/>session.ts"]
    Lists --> Header
    UA --> Partition["ses.setUserAgent()<br/>→ navigator.userAgent in the page"]
    Lists --> MainWorld["navigator.userAgentData<br/>preload.ts → executeInMainWorld"]

    Header --> Google["Google sees one browser"]
    Partition --> Google
    MainWorld --> Google
```

### Version derivation

Every version is read from `process.versions.chrome`, which Electron exposes in the main process and
in preloads alike. Nothing has to be updated when Electron is upgraded, and there is no second copy
to fall out of step with the first.

Outside Electron there is no Chromium to read, so `NO_CHROMIUM_VERSION` stands in. It is a
placeholder rather than a version: nothing renders it, and it cannot be mistaken for a real build, so
no dependency bump needs a matching edit here. `packages/core/tests/browser-identity.test.ts`
re-imports the constants with and without a `process.versions.chrome` to check both paths.

### Where the session comes from

`configureGoogleSession` takes the `Session` to configure rather than resolving a partition name
itself, so a test hands it a stub instead of mocking the module. Magimail passes
`session.defaultSession` at startup and `session.fromPartition(name)` per account; Magical passes
`session.fromPartition(name)`. Core imports only the `Session` type here, which erases at compile
time.

### What is sent, and what is deliberately not

| Surface                                                           | Value                                                                                  | Source                          |
| :---------------------------------------------------------------- | :------------------------------------------------------------------------------------- | :------------------------------ |
| `User-Agent` header                                               | `Chrome/<major>.0.0.0`, platform frozen at `10_15_7` as Chrome's UA reduction requires | `CHROME_USER_AGENT`             |
| `navigator.userAgent`                                             | identical: `ses.setUserAgent()` governs both                                           | `CHROME_USER_AGENT`             |
| `Sec-CH-UA`, `Sec-CH-UA-Full-Version-List`                        | GREASE + `Chromium` + `Google Chrome`, on HTTPS only                                   | `chromeBrands()`                |
| `navigator.userAgentData`                                         | the same two lists, installed in the page's main world                                 | `chromeBrands()`                |
| `Sec-CH-UA-Mobile`, `-Platform`                                   | `?0`, `"macOS"`                                                                        | fixed; true of every build      |
| `Sec-CH-UA-Platform-Version`                                      | **not sent**                                                                           | None                            |
| `navigator.vendor`, `.webdriver`, `platformVersion`, architecture | **not touched**                                                                        | Chromium's own, already correct |

Two values are left out on purpose:

- **`Sec-CH-UA-Platform-Version` is not sent.** It is high-entropy, so Chrome states it only when a
  server asks via `Accept-CH`, and the main process has no honest value for it. Saying nothing cannot
  contradict the real value the page reports.
- **`navigator.vendor` and `navigator.webdriver` are not overridden.** Chromium already reports
  `"Google Inc."` and `false`. Patching a property that is already right only creates a new
  opportunity to disagree with it.

Electron's Chromium sends no `Sec-CH-UA` headers at all while still exposing
`navigator.userAgentData` to pages, so the low-entropy hints have to be supplied. It also advertises
itself as bare `Chromium` with no `Google Chrome` brand, which contradicts a Chrome User-Agent; both
lists add that entry at the engine's own version.

### Main-world identity patch

Account views run with `contextIsolation: true`. Anything a preload defines on `navigator` lands in
the isolated world, and the page never sees it. The identity patch therefore goes through
`contextBridge.executeInMainWorld`, which serialises the function and calls it in the page.
`applyMainWorldIdentity` consequently may not reference imports, module constants or any closure.
The brand lists are passed in as `args`, and a test asserts the function's source contains no such
reference.

### Verifying a change

Check anything that touches this file against a real page: compare the request headers with the main
world's values for the same load. Unit tests cover the brand lists and the version derivation, but
they cannot see what a page receives, and the failure is the two sides disagreeing, which no
single-sided assertion catches.

## Why neither app holds an OAuth client

The apps use no OAuth:

- **Magimail** reads unread counts and snippets from the authenticated feed
  (`/mail/u/X/feed/atom`) and triggers mutations through page actions.
- **Magical** reads events from the authenticated web endpoint (`sync.prefetcheventrange`) and
  dispatches RSVPs through response URLs.

So there is no OAuth client, no Google Cloud project, no consent screen and no API quota. Sign-in is
the user's ordinary Google sign-in, happening in Google's own pages, and no token ever reaches the
app. Nothing to leak, nothing to rotate, no quota to exhaust, and no verification to pass before
shipping a feature.

Using standard web sign-in aligns the client directly with standard web browser access. Rather than requiring OAuth consent and custom API token management, authentication happens directly within Google's standard first-party web login flows, inheriting the user's existing browser session security policies.

### What having no contract costs

If embedded sign-in is blocked, or the feed is retired, every install stops working at once and
there is nobody to appeal to. The only mitigation is speed: the User-Agent and partition strategy
stay documented where they can be changed quickly.

Adopting OAuth would move the risk rather than remove it. A verified client can have its verification
reviewed again, its scopes reclassified, or its consent screen rejected on a branding change, and an
administrator can still restrict embedded sign-in.

### Naming

Describe the apps as "a Mac client for Gmail" and "a Mac client for Google Calendar". Descriptive
use of the product name is fine. Use no Google logos or marks anywhere in the apps, the site or a
store listing.

## Local cache files

Every file an app writes and reads back on its own is encrypted under a key in the login keychain.
These files hold meeting titles, message subjects and snippets; as plaintext JSON, any process
running as the user could read them.

Three files are also read by an app extension, a separate sandboxed binary, so sealing those means a
key both bundles can reach, which is a keychain access group. macOS honours one only on a bundle that
embeds a provisioning profile issued by Apple. `widget-cache.json` is therefore sealed on a profiled
build and plaintext on every other one: the widget has to be able to read its snapshot, and a key it
cannot reach would leave it permanently empty. `accounts.json` and `focus-filter.json` stay plaintext
on every build, for a different reason: the App Intents extension reads them to build the Focus
Filter picker, and a persistent settings file that fails closed would leave a build without a profile
unable to offer one at all.

App Group entitlements are a different case and need no profile, which is why all three live in the
group container. [`building-and-signing.md`](building-and-signing.md) covers the profile itself.

### Sealed file format

`packages/core/src/secret-file.ts` reads and writes the format in the Electron process, and
`packages/swift-secret-file` does the same in Swift. The layout is pinned, because both sides open
the same files:

```plain text
0    "MAGBOX"     6 bytes, ASCII
6    0x01         format version
7    nonce        12 random bytes
19   ciphertext   AES-256-GCM over the UTF-8 JSON
-16  tag          16 bytes
```

The file's own basename is the additional authenticated data, so one file's ciphertext cannot be
dropped into another's place and still open. A file that does not start with the header is legacy
plaintext JSON and is returned as it stands; every write is encrypted, so an existing install
converts each file the first time it writes it. Reading a legacy file needs no key, so a build that
cannot reach the keychain still starts.

The Swift half is `packages/swift-secret-file`, one copy for both apps. It is consumed by path
dependency from `apps/*/native/Package.swift` and `apps/*/swift/Package.swift`, and by each widget
extension's Xcode target, which links it as a local package the way it already links
`packages/swift-brand`. The only part that differs between the apps is the keychain service name, and
that stays in the app. The app's own item is named in `native/Sources/KeychainBridge.swift`; the
snapshot's is `WidgetCache.keychainService`, in `Widgets/WidgetCache.swift`, which the native addon
reads for Node and the widget extension compiles for itself.

The App Intents extension compiles no part of this. It reads `accounts.json` and `focus-filter.json`,
which are plaintext on every build, so it needs neither the format nor a key.

One test suite seals and opens the pinned vector, in `packages/swift-secret-file`, sealed under the
name `settings.json` with a key of the bytes `0x00` to `0x1f`, so the Swift implementation cannot
drift from the Node one without a test failing. CI runs `swift test` for it and for both apps.

### Which files are sealed

| File                             | App      | What it holds                                                                |
| :------------------------------- | :------- | :--------------------------------------------------------------------------- |
| `settings.json`                  | both     | every preference the user has set                                            |
| `event-cache.json`               | Magical  | three days of meetings, tens of kilobytes of titles                          |
| `alert-state.json`               | Magical  | which alerts have already fired                                              |
| `atom-state/<accountId>.json`    | Magimail | the message ids the poller has already announced                             |
| `theme-preference.json`          | Magimail | the theme choice                                                             |
| `default-client-preference.json` | Magimail | whether the `mailto` prompt was dismissed for good                           |
| `unread-counts.json`             | Magimail | the last known unread counts, so a launch starts at the real number          |
| `widget-cache.json`              | both     | the widget snapshot: senders, subjects, snippets, meeting titles, join links |

`widget-cache.json` is in that table because it is sealed on a build that embeds a provisioning
profile, and plaintext otherwise; `accounts.json` and `focus-filter.json` are plaintext on every
build. [Local cache files](#local-cache-files) says why.

The unread counts are sealed in their own file rather than kept in `accounts.json` for the same
reason: the App Intents extension reads the account list for the Focus Filter picker and cannot
decrypt, so the shared copy carries the account list and nothing else, and counts left in an older
copy are stripped on load.

### Key and where it lives

The key is 32 bytes in a generic password item in the login keychain, created on first use. Magimail
names its item `com.alexhaslam.magimail.localcache` and Magical `com.alexhaslam.magical.localcache`,
both under account `v1`. `CacheKeyItem` in `packages/swift-secret-file` describes the item itself, so
both sides build the same query from the same code; only the name is per app.

Node cannot call `SecItem`, so the Electron process reaches the key through a
`@_cdecl("localcache_key")` bridge in each app's native addon. It crosses base64-encoded, because
the bridge returns a C string and a random key contains NUL bytes.

The widget snapshot has a second item, `com.alexhaslam.magimail.widgetcache` and
`com.alexhaslam.magical.widgetcache`, under the same account. It lives in a keychain access group,
`<TEAM_ID>.<app-id>.widgetcache`, and in the data protection keychain, because the file-based one has
no notion of a group. The group itself is in no source file: it is resolved from the signing
certificate into the entitlements at build time, so both sides read their own
`keychain-access-groups` entitlement at runtime and take the first entry. The service name is
written once per app, on `WidgetCache.keychainService`, which the app's native addon and the
widget extension both compile. The app's own item
deliberately names no group, and moving it into one would orphan every file already sealed under it,
`settings.json` included.

Every process fetches the key once and holds it for its life. The call crosses into `securityd`, a
settings write happens on every keystroke in the settings window, and WidgetKit gives a timeline
provider a few seconds in total. When two processes race to create the item, the one already on
disk wins: `SecItemAdd` reports `errSecDuplicateItem` and the loser re-reads rather than keeping the
key it just generated.

### Unpackaged builds write plaintext

`app.isPackaged` decides, and each app's `main.ts` passes it to `configureSecretFiles` before
anything reads a file. An unpackaged build writes plaintext and asks for no key unless it meets a
sealed file. A dev run shares `userData` with the installed app, so this is also what stops it
writing factory-fresh plaintext defaults over the packaged build's settings.

A second condition covers the widget snapshot: it is sealed only when the process reports a keychain
access group, which it answers from its own entitlements. A packaged build with no provisioning
profile is therefore sealed everywhere except `widget-cache.json`, and says so once at startup with
a `[SecretFile]` warning naming that file. Nothing is lost when it flips either way, because the
snapshot is rebuilt on every sync and the reader accepts a plaintext file as it stands.

### When a file will not decrypt

A file that carries the `MAGBOX` header but does not decrypt is never read as plaintext, because a
file someone replaced would then open exactly as they intended. `readSecretFile` keeps the two cases
apart: it returns `null` when the file is absent, and throws `SecretFileUnreadableError` when the
file is present but yields nothing. What happens next depends on the file.

- **`settings.json` is neither read nor rewritten for the rest of the session.** Both apps fall back
  to defaults and log on every save that the file is left alone. The unreadable file still holds
  every preference the user set, and replacing it with defaults is the one outcome nothing recovers
  from.
- **Every other file is discarded and rebuilt**, each with a log line: the event cache refills on the
  next poll, an empty alert record risks repeating one banner, the poller takes the next feed as its
  baseline and announces nothing from it, the theme falls back to `system`, the `mailto` prompt
  returns once, and the unread counts fall back to zero until the first poll answers.
- **`widget-cache.json` is written by the app and read by the widget**, and each side decides for
  itself. The app rewrites it on the next sync. The widget renders its placeholder, and logs why: a
  snapshot it cannot open, which is what a build that lost its profile leaves behind, is
  distinguishable in `main.log` from one that was never written.

## Removing an app

macOS runs no code when a bundle is deleted and never clears an app's `~/Library` files, so an install
dragged to the Bin leaves its Google sessions, caches, preferences and login item on the machine for
good. The cleanup therefore runs from inside the app, before it is gone: **Remove All App Data and
Quit…** in the app menu, on its own above Quit.

`packages/core/src/app-removal.ts` holds the target list and the script; each app's
`src/remove-all-data.ts` supplies the paths, confirms first, and quits. The item is offered only on a
normal installed launch — `app.isPackaged`, default userData, not demo mode — because the files it
removes belong to the installed app, and a `--profile`, `--user-data-dir`, `<APP>_USER_DATA_DIR` or
demo run would be deleting the default install's accounts from the menu of a throwaway one.
`MAGIMAIL_REMOVE_ALL=1` and `MAGICAL_REMOVE_ALL=1` bypass the gate so an end-to-end test can drive
the flow from an unpackaged build.

### What is removed

`removalTargets` returns the paths in this order, dropping the ones that do not apply and any
repeat:

- `app.getPath('userData')`, holding `accounts.json`, the sealed cache files and `Partitions/`.
- `app.getPath('logs')`, which is `~/Library/Logs/<AppName>`; see [`logging.md`](logging.md).
- The App Group container, when the app resolves one: the widget snapshot, the extension logs, and
  the plaintext `accounts.json` and `focus-filter.json` the extensions read.
- `~/Library/Preferences/<bundleId>.plist`.
- `~/Library/Caches/<bundleId>`, `~/Library/WebKit/<bundleId>` and
  `~/Library/HTTPStorages/<bundleId>`, which Chromium keys by bundle id rather than by userData.
- `~/Library/Saved Application State/<bundleId>.savedState`.

The extension sandboxes are their own case. Each `.appex` writes inside
`~/Library/Containers/<bundleId>.<extension>`, and the app finds them by glob at the moment it
schedules the removal rather than listing known names: an extension creates its container only once
macOS has launched it, so a build whose Share extension has never run has none.

The removal empties each container: the staged share files, the extension's copy of the widget
snapshot and the timelines `chronod` writes all go. The container itself survives, because
`containermanagerd` owns `.com.apple.containermanagerd.metadata.plist` and denies its removal to
every other process. The empty skeleton outlives the removal, and a reinstall reuses it.

WidgetKit keeps a relevance index of its own under `~/Library/Caches/com.apple.chrono`, and that one is
left alone. Each file there mixes the widget kinds and usage scores of every app on the machine rather
than one, and holds no user content, so deleting an app's entries alone would damage the others'.

The login item is turned off (`setOpenAtLogin(false)`) before the shell starts. It is a registration
rather than a file, and one left in place has macOS launching a path that no longer exists.

### Deletion runs after the quit

`deferredRemovalShell` builds a `/bin/sh -c` body that takes the app's pid as `$1` and the paths as
`$2…`, polls `kill -0 "$1"` until it fails, then `shift`s and runs `rm -rf --` on each remaining
positional. The app schedules it and quits at once, and the child is spawned `detached` and `unref`ed
so it outlives the parent.

The wait is the point. Chromium flushes `Local State` and its singleton files _during_ shutdown, so a
delete in process races a browser still writing to the userData directory. Nothing is interpolated
into the script text either: the paths arrive as positional arguments and the preferences domain in
`REMOVAL_PREFS_DOMAIN`, so a path holding a space, a quote or `$(…)` is removed as itself and cannot
change what the shell runs.

`/usr/bin/defaults delete <bundleId>` follows the `rm`s, guarded by a non-empty
`REMOVAL_PREFS_DOMAIN` and with its failure ignored. Removing the plist alone is not enough, because
`cfprefsd` holds the domain in memory and writes it back; by the time this runs the file is already
gone, which is why the error is dropped rather than reported.

### The keychain is left alone

No keychain item is deleted. Clearing the bundle removes nothing from the login keychain, so the
items the apps put there already outlive an install — the `<Product Name> Safe Storage` cookie key
and each app's local cache key ([Key and where it lives](#key-and-where-it-lives)) — and a removal is
not the moment to guess at a list. `removalTargets` carries `keychainServicesToPreserve`, which names
the keychain services a removal leaves in place. No keychain item is deleted today.

### Notifications are cleared, not revoked

The main process calls `clearAllNotifications` before the shell is spawned, so no banner survives
pointing at an account whose data has gone. macOS offers no API to revoke the authorisation itself, so
the app's row in System Settings outlives the removal; see [`notifications.md`](notifications.md).
