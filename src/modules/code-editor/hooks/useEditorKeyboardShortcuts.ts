import { useEffect } from 'react';

type UseEditorKeyboardShortcutsParams = {
  onSave: () => void;
  dependency: string;
  // False for an editor tab that is mounted but hidden, so only the visible one saves.
  enabled?: boolean;
  // The document the editor is shown in, which is an editor window's once the tab moved there.
  editorDocument?: Document;
};

export const useEditorKeyboardShortcuts = ({
  onSave,
  dependency,
  enabled = true,
  editorDocument = document,
}: UseEditorKeyboardShortcutsParams) => {
  useEffect(() => {
    if (!enabled) return undefined;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey)) {
        return;
      }

      if (event.key.toLowerCase() === 's') {
        event.preventDefault();
        onSave();
      }
    };

    editorDocument.addEventListener('keydown', handleKeyDown);
    return () => {
      editorDocument.removeEventListener('keydown', handleKeyDown);
    };
  }, [dependency, editorDocument, enabled, onSave]);
};
