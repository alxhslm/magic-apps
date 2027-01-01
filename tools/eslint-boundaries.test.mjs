import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const eslint = new ESLint({ cwd: ROOT });

/** Lints one snippet as if it lived at `file`, keeping only boundary-rule findings. */
async function boundaryMessages(file, code) {
  const [result] = await eslint.lintText(code, { filePath: path.join(ROOT, file) });
  return result.messages
    .filter((message) => message.ruleId?.includes('restricted'))
    .map((message) => `${message.ruleId}: ${message.message}`);
}

async function expectRestricted(file, code, ruleId) {
  const messages = await boundaryMessages(file, code);
  expect(messages.length, `${file} should reject ${code}`).toBeGreaterThan(0);
  if (ruleId) {
    expect(messages.join('\n'), `${file} should report ${ruleId} for ${code}`).toContain(ruleId);
  }
}

async function expectAllowed(file, code) {
  expect(await boundaryMessages(file, code), `${file} should allow ${code}`).toEqual([]);
}

describe('lib boundaries', () => {
  const lib = 'apps/magimail/src/lib/dom-labels.ts';

  it.each(['fs', 'path', 'os', 'crypto', 'child_process', 'url', 'util', 'node:fs'])(
    'rejects the Node built-in %s',
    async (builtin) => {
      await expectRestricted(
        lib,
        `import value from '${builtin}';`,
        '@typescript-eslint/no-restricted-imports',
      );
    },
  );

  it('rejects dynamic imports of Node built-ins', async () => {
    await expectRestricted(lib, "const fs = await import('node:fs');", 'no-restricted-syntax');
    await expectRestricted(lib, "const path = await import('path');", 'no-restricted-syntax');
  });

  it('rejects Electron imports, including type-only ones', async () => {
    await expectRestricted(
      lib,
      "import { app } from 'electron';",
      '@typescript-eslint/no-restricted-imports',
    );
    await expectRestricted(
      lib,
      "import type { App } from 'electron';",
      '@typescript-eslint/no-restricted-imports',
    );
  });

  it('rejects main and preload imports at any relative depth', async () => {
    for (const source of [
      '../main/owners/accounts/account-store.js',
      '../../src/main/owners/accounts/account-store.js',
      '../preload/preload.js',
      '../../src/preload/preload.js',
    ]) {
      await expectRestricted(
        lib,
        `import { value } from '${source}';`,
        '@typescript-eslint/no-restricted-imports',
      );
    }
  });

  it('rejects type-only imports from main too, since shared types live in lib', async () => {
    await expectRestricted(
      lib,
      "import type { AccountConfig } from '../main/owners/accounts/account-store.js';",
      '@typescript-eslint/no-restricted-imports',
    );
  });

  it('rejects timers', async () => {
    await expectRestricted(lib, 'setTimeout(() => {}, 1);', 'no-restricted-globals');
    await expectRestricted(lib, 'setInterval(() => {}, 1);', 'no-restricted-globals');
  });
});

describe('preload boundaries', () => {
  const preload = 'apps/magimail/src/preload/preload.ts';

  it('allows only contextBridge, ipcRenderer and webFrame from Electron', async () => {
    await expectAllowed(
      preload,
      "import { contextBridge, ipcRenderer, webFrame } from 'electron';",
    );
    await expectRestricted(preload, "import electron from 'electron';", 'no-restricted-syntax');
    await expectRestricted(
      preload,
      "import * as electron from 'electron';",
      'no-restricted-syntax',
    );
    await expectRestricted(preload, "import { webUtils } from 'electron';", 'no-restricted-syntax');
  });

  it('rejects Node built-ins and dynamic Electron imports', async () => {
    await expectRestricted(
      preload,
      "import fs from 'fs';",
      '@typescript-eslint/no-restricted-imports',
    );
    await expectRestricted(
      preload,
      "import p from 'path';",
      '@typescript-eslint/no-restricted-imports',
    );
    await expectRestricted(
      preload,
      "import fs from 'node:fs';",
      '@typescript-eslint/no-restricted-imports',
    );
    await expectRestricted(preload, "const e = await import('electron');", 'no-restricted-syntax');
  });

  it('rejects main imports at any relative depth', async () => {
    for (const source of [
      '../main/owners/mailbox/atom-poller.js',
      '../../src/main/owners/mailbox/atom-poller.js',
    ]) {
      await expectRestricted(
        preload,
        `import { value } from '${source}';`,
        '@typescript-eslint/no-restricted-imports',
      );
    }
  });

  it('rejects type-only imports from main too, since shared types live in lib', async () => {
    await expectRestricted(
      preload,
      "import type { NotificationCategory } from '../main/owners/mailbox/atom-poller.js';",
      '@typescript-eslint/no-restricted-imports',
    );
  });
});

describe('dock, network and BrowserWindow boundaries', () => {
  const mainFile = 'apps/magimail/src/main/surfaces/menu.ts';

  it('rejects every spelling of the Electron dock', async () => {
    await expectRestricted(mainFile, "app.dock.setBadge('1');", 'no-restricted-syntax');
    await expectRestricted(mainFile, "electron.app.dock.setBadge('1');", 'no-restricted-syntax');
    await expectRestricted(mainFile, 'const { dock } = app;', 'no-restricted-syntax');
  });

  it('allows the dock owner to use the dock but not net.fetch', async () => {
    const dock = 'apps/magimail/src/main/owners/dock/dock.ts';
    await expectAllowed(dock, "app.dock.setBadge('1');");
    await expectRestricted(
      dock,
      "electron.net.fetch('https://example.test');",
      'no-restricted-syntax',
    );
  });

  it('rejects net.fetch and global fetch while allowing ses.fetch', async () => {
    await expectRestricted(
      mainFile,
      "electron.net.fetch('https://example.test');",
      'no-restricted-syntax',
    );
    await expectRestricted(mainFile, "net.fetch('https://example.test');", 'no-restricted-syntax');
    await expectRestricted(
      mainFile,
      "globalThis.fetch('https://example.test');",
      'no-restricted-syntax',
    );
    await expectRestricted(mainFile, "fetch('https://example.test');", 'no-restricted-globals');
    await expectAllowed(mainFile, "ses.fetch('https://example.test');");
  });

  it('rejects BrowserWindow in main.ts by named or default import', async () => {
    await expectRestricted(
      'apps/magimail/src/main.ts',
      "import { BrowserWindow } from 'electron';",
      '@typescript-eslint/no-restricted-imports',
    );
    await expectRestricted(
      'apps/magimail/src/main.ts',
      "import electron from 'electron';\nnew electron.BrowserWindow({});",
      'no-restricted-syntax',
    );
  });
});

describe('owner boundaries', () => {
  it('keeps a file exempt from one selector restricted by the others', async () => {
    const accountStore = 'apps/magimail/src/main/owners/accounts/account-store.ts';
    await expectRestricted(
      accountStore,
      "const settings = 'settings.json';",
      'no-restricted-syntax',
    );
    await expectRestricted(
      accountStore,
      'context.menuBar.updateTrayData([], 0);',
      'no-restricted-syntax',
    );
    await expectRestricted(
      'apps/magical/src/main/owners/accounts/accounts.ts',
      "const settings = 'settings.json';",
      'no-restricted-syntax',
    );
  });

  it('keeps the smaller owners as the only writers of their persisted files', async () => {
    const menu = 'apps/magimail/src/main/surfaces/menu.ts';
    for (const literal of [
      'default-client-preference.json',
      'theme-preference.json',
      'focus-filter.json',
      'delivered-banners',
    ]) {
      await expectRestricted(menu, `const path = '${literal}';`, 'no-restricted-syntax');
    }
    await expectAllowed(
      'apps/magimail/src/main/owners/default-client/default-client.ts',
      "const path = 'default-client-preference.json';",
    );
    await expectAllowed(
      'apps/magimail/src/main/owners/theme/theme-manager.ts',
      "const path = 'theme-preference.json';",
    );
    await expectAllowed(
      'apps/magimail/src/main/owners/focus-filter/focus-filter-manager.ts',
      "const path = 'focus-filter.json';",
    );
    await expectAllowed(
      'apps/magimail/src/main/owners/delivered-banners/delivered-banners.ts',
      "const dir = 'delivered-banners';",
    );
    await expectRestricted(
      'apps/magimail/src/main/owners/theme/theme-manager.ts',
      "const path = 'focus-filter.json';",
      'no-restricted-syntax',
    );
    await expectRestricted(
      'apps/magical/src/main/surfaces/menu.ts',
      "const path = 'focus-filter.json';",
      'no-restricted-syntax',
    );
    await expectAllowed(
      'apps/magical/src/main/owners/focus-filter/focus-filter-manager.ts',
      "const path = 'focus-filter.json';",
    );
  });

  it('restricts the stateful owners to the module that constructs them', async () => {
    await expectRestricted(
      'apps/magical/src/main/owners/calendar/calendar-identity.ts',
      "import { CalendarService } from './calendar-service.js';",
      '@typescript-eslint/no-restricted-imports',
    );
    await expectRestricted(
      'apps/magical/src/main/owners/calendar/calendar-service.ts',
      "import { AccountStore } from '../accounts/account-store.js';",
      '@typescript-eslint/no-restricted-imports',
    );
    await expectRestricted(
      'apps/magimail/src/main.ts',
      "import { AtomFeedPoller } from './main/owners/mailbox/atom-poller.js';",
      '@typescript-eslint/no-restricted-imports',
    );
    await expectRestricted(
      'apps/magimail/src/main/owners/mailbox/hybrid-feed-source.ts',
      "import { AccountStore } from '../accounts/account-store.js';",
      '@typescript-eslint/no-restricted-imports',
    );
    await expectRestricted(
      'apps/magimail/src/main/owners/mailbox/hybrid-feed-source.ts',
      "import { MailboxSources } from './mailbox-sources.js';",
      '@typescript-eslint/no-restricted-imports',
    );
    await expectAllowed(
      'apps/magimail/src/main/owners/mailbox/hybrid-feed-source.ts',
      "import { AtomFeedPoller } from './atom-poller.js';",
    );
  });
});

describe('surface-writer boundaries', () => {
  it('keeps Magimail surface writers with their owners', async () => {
    const menu = 'apps/magimail/src/main/surfaces/menu.ts';
    for (const [name, source] of [
      ['updateDockBadge', '../owners/dock/dock.js'],
      ['refreshDockBadge', '../owners/dock/dock.js'],
      ['refreshWidgetCacheSnapshot', '../owners/widgets/widget-cache.js'],
      ['writeWidgetCache', '../owners/widgets/widget-cache.js'],
    ]) {
      await expectRestricted(menu, `import { ${name} } from '${source}';`, 'no-restricted-imports');
    }
    await expectAllowed(
      'apps/magimail/src/main.ts',
      "import { refreshDockBadge } from './main/owners/dock/dock.js';",
    );
    await expectAllowed(
      'apps/magimail/src/main/surfaces/account-surfaces.ts',
      "import { updateDockBadge } from '../owners/dock/dock.js';",
    );
    await expectAllowed(
      'apps/magimail/src/main/surfaces/account-surfaces.ts',
      "import { refreshWidgetCacheSnapshot } from '../owners/widgets/widget-cache.js';",
    );
  });

  it('keeps the unread total summed in account-surfaces alone', async () => {
    for (const file of [
      'apps/magimail/src/main.ts',
      'apps/magimail/src/main/surfaces/menu.ts',
      'apps/magimail/src/main/owners/mailbox/mailbox-sources.ts',
    ]) {
      await expectRestricted(
        file,
        "import { calculateAggregateUnread } from '@magic-apps/core';",
        'no-restricted-imports',
      );
    }
    await expectAllowed(
      'apps/magimail/src/main/surfaces/account-surfaces.ts',
      "import { calculateAggregateUnread } from '@magic-apps/core';",
    );
  });

  it('keeps Magical surface writers with their owners', async () => {
    await expectRestricted(
      'apps/magical/src/main/surfaces/menu.ts',
      "import { writeWidgetCache } from '../owners/widgets/widget-cache.js';",
      'no-restricted-imports',
    );
    await expectAllowed(
      'apps/magical/src/main.ts',
      "import { writeWidgetCache } from './main/owners/widgets/widget-cache.js';",
    );
    await expectAllowed(
      'apps/magical/src/main/surfaces/account-surfaces.ts',
      "import { updateDockBadge } from '../owners/dock/dock.js';",
    );
  });
});
