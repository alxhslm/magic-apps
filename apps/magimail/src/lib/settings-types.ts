/**
 * The three readings Magimail's status item can show.
 *
 * Every one draws one mark per account, so the item's width is a function of
 * the account count and this setting, never of the unread counts themselves.
 */
export const MENU_BAR_UNREAD_DISPLAYS = ['nothing', 'dots', 'numbers'] as const;

export type MenuBarUnreadDisplay = (typeof MENU_BAR_UNREAD_DISPLAYS)[number];
