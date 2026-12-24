<div align="center">
  <img src="website/src/assets/suite.svg" width="120" height="120" alt="A gold star on deep indigo, the Magic Apps mark">
  <h1>Magic Apps</h1>
  <p><strong>Mac + Google = 🪄 Magic</strong></p>
  <p>
    Gmail and Google Calendar apps that feel like they came with your Mac. Use all your accounts
    without switching tabs or profiles.
  </p>
  <p><a href="https://macmagic.app">Website</a> &middot; <a href="https://macmagic.app/help/">Help</a> &middot; <a href="docs/">Docs</a></p>
</div>

Both apps are in active development. Requires macOS 14 (Sonoma) or later on Apple silicon.

|                                                                                   **Magimail**                                                                                   |                                                                                          **Magical**                                                                                           |
| :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------: | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------: |
|     <img src="apps/magimail/build/icon.svg" width="96" height="96" alt="The Magimail app icon, a postal envelope rising out of a magician's top hat on an indigo squircle">      |                       <img src="apps/magical/build/icon.svg" width="96" height="96" alt="The Magical app icon, a desk calendar with a magic wand on an indigo squircle">                       |
|                                                                      Tame your inbox with a little sorcery.                                                                      |                                                                                 Put a spell on your calendar.                                                                                  |
| <img src="website/src/assets/shot-window-light.webp" width="380" alt="The Magimail window in light mode, with Personal and Work account tabs in the toolbar and an inbox below"> | <img src="website/src/assets/shot-window-magical-light.webp" width="380" alt="The Magical window in light mode, with Personal and Work account tabs in the toolbar and a week calendar below"> |

## 📦 Installation

Requires macOS 14 (Sonoma) or later on Apple silicon.

### Via Homebrew

Install using our official tap:

```sh
# Tap the Magic Apps repository
brew tap alxhslm/magic-apps

# Install Magimail (Gmail client)
brew install --cask magimail

# Install Magical (Google Calendar client)
brew install --cask magical
```

Or install directly in one command:

```sh
brew install --cask alxhslm/magic-apps/magimail
brew install --cask alxhslm/magic-apps/magical
```

### Direct Download

Download the signed and notarised `.dmg` disk images:

- **Magimail**: [Download Magimail.dmg](https://updates.macmagic.app/magimail/Magimail.dmg) or view [GitHub Releases](https://github.com/alxhslm/magic-apps/releases)
- **Magical**: [Download Magical.dmg](https://updates.macmagic.app/magical/Magical.dmg) or view [GitHub Releases](https://github.com/alxhslm/magic-apps/releases)

## 🧩 Built on the same principles

Both apps are held to the same rules, from how they sign in to what they refuse to add.

- **No servers.** Your mail and calendar move between your Mac and Google, and nowhere else. No account
  system of ours, no telemetry and no relay in the middle.
- **Your own Google sign-in.** Each account is a real Google session in its own partition, not a token
  we hold: no scope is requested and there is nothing to revoke.
- **Every account isolated.** Every account stays sandboxed with its own session and accent colour,
  so switching accounts is instant and there is no signing in and out.
- **The real Gmail and Calendar.** Google's own page is the client, so new features arrive the day
  Google ships them, and nothing of ours is added to it beyond dark mode and hiding clutter.
- **Native wherever Google doesn't draw.** Every surface the app owns is AppKit or SwiftUI, so controls
  track each macOS release instead of ageing with a mockup of the last one.
- **Part of the system.** Menu bar popovers, actionable notifications, widgets, Focus filters and the
  Share Sheet, plus deep links to other apps and default handler for mail and calendar links.
- **Encrypted, with anonymous logs.** Local data is sealed under a key in your login keychain, and the
  few files the extensions read hold only what a widget needs. Logs carry counts, never mail.
- **Mail and calendar, nothing else.** Magimail is a mail client and Magical is a calendar client. No
  contacts, no third-party services, no second product bolted onto the first.

## 🐛 Bugs and feature requests

Both go through [GitHub Issues](https://github.com/alxhslm/magic-apps/issues). Search before
opening one, then use the matching issue template.

A security problem does not go in a public issue. Report it privately; see
[SECURITY.md](SECURITY.md).

## 🛠️ Building from source

The apps build and run locally with `pnpm`. See [CONTRIBUTING.md](CONTRIBUTING.md) for the
prerequisites, the native Swift build and packaging a full `.app`, and the
[developer guidelines](docs/developer-guidelines/README.md) for the architecture and coding rules.

## 📚 Documentation

The documentation is in [`docs/`](docs/). It covers both apps and the shared concepts, and says
which document owns each part.

## 📄 Licence & Distribution

The **source code** for Magic Apps is open-source software under the [Mozilla Public License 2.0](LICENSE). You can clone, inspect, compile, run and modify it locally under MPL 2.0 terms.

Official prebuilt, notarized application packages and releases distributed by Alex Haslam at [macmagic.app](https://macmagic.app) and via app stores may be subject to separate distribution and licensing terms.

"Magic Apps", "Magimail", "Magical", and their respective icons and artwork are trademarks of Alex Haslam.

Magic Apps is an independent project and is not affiliated with, endorsed by, or sponsored by Google LLC. Gmail, Google Calendar, Google Workspace, Google Tasks, Google Meet and Google Drive are trademarks of Google LLC. macOS, Mac, Apple, Finder, Safari, Mail and Messages are trademarks of Apple Inc.
