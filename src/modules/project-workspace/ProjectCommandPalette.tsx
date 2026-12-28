import { memo } from 'react';

import { CommandPalette } from '@/modules/command-palette';

/** Rendered by ProjectWorkspaceShell so the palette lives inside the router and can open a chat. */
function ProjectCommandPalette() {
  return <CommandPalette />;
}

export default memo(ProjectCommandPalette);
