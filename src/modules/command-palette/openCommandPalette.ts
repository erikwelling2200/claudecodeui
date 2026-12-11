export const OPEN_COMMAND_PALETTE_EVENT = 'cloudcli:open-command-palette';

/** Opens the palette from elsewhere in the app, the way Ctrl+K does. */
export function openCommandPalette() {
  window.dispatchEvent(new Event(OPEN_COMMAND_PALETTE_EVENT));
}
