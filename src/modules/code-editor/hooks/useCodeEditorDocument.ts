import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import type { CodeEditorFile } from '@/shared/types';
import { isBinaryFile } from '@/modules/code-editor/utils/binaryFile';
import { getPreviewKind } from '@/modules/code-editor/utils/previewableFile';

type UseCodeEditorDocumentParams = {
  file: CodeEditorFile;
  projectPath?: string;
  // Only the visible tab polls the disk; a tab that becomes visible checks at once.
  watchForExternalChanges?: boolean;
  // The document the file is shown in; its visibility and focus decide when the disk is checked.
  editorDocument?: Document;
};

const EXTERNAL_CHANGE_POLL_MS = 2000;

const getErrorMessage = (error: unknown) => {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
};

// CodeMirror reports its document with LF line endings whatever the file used,
// so a CRLF file would look edited from the first keystroke (and stay "edited"
// after an undo) unless both sides of the comparison are normalised.
const normalizeLineEndings = (text: string) => text.replace(/\r\n?/g, '\n');

export const useCodeEditorDocument = ({ file, projectPath, watchForExternalChanges = false, editorDocument = document }: UseCodeEditorDocumentParams) => {
  const [content, setContent] = useState('');
  // The text as last loaded from disk or written back by a save. The buffer is
  // compared against it to tell whether closing or switching files would
  // discard edits; nothing else in the app knows that baseline.
  const [savedContent, setSavedContent] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [isBinary, setIsBinary] = useState(false);
  // Some binaries (images, PDFs, audio, video) can be rendered natively, so the
  // editor shows an inline preview instead of the generic binary placeholder.
  const previewKind = getPreviewKind(file.name);
  // `fileProjectId` is the DB primary key passed down from the editor sidebar;
  // the fallback to `projectPath` preserves older callers that didn't yet
  // propagate the identifier.
  const fileProjectId = file.projectId ?? projectPath;
  const fileSessionId = file.sessionId ?? null;
  const filePath = file.path;
  const fileName = file.name;
  const fileDiffNewString = file.diffInfo?.new_string;
  const fileDiffOldString = file.diffInfo?.old_string;
  // Counts the loads this editor has performed. A read or save still in flight
  // when another file is opened belongs to the previous file and must not land
  // on the new one's buffer, baseline or save state.
  const loadGenerationRef = useRef(0);
  // The mtime of the disk text `savedContent` was last compared with; null for
  // anything not read from disk (diffs, media, errors), which is never polled.
  const diskModifiedAtRef = useRef<number | null>(null);
  // Disk text that changed under unsaved edits, waiting for the user to pick a side.
  const [externalContent, setExternalContent] = useState<string | null>(null);
  const contentRef = useRef(content);
  contentRef.current = content;
  const savedContentRef = useRef(savedContent);
  savedContentRef.current = savedContent;
  // Set by handleSave itself, so a poll never reads our own write before the baseline catches up with it.
  const savingRef = useRef(false);

  useEffect(() => {
    const loadGeneration = ++loadGenerationRef.current;
    const isStaleLoad = () => loadGenerationRef.current !== loadGeneration;
    diskModifiedAtRef.current = null;
    setExternalContent(null);

    // Every load path resets the saved baseline together with the buffer, so a
    // freshly opened file (or an error placeholder) never counts as dirty.
    const applyLoadedContent = (text: string) => {
      setContent(text);
      setSavedContent(text);
    };

    const loadFileContent = async () => {
      try {
        setLoading(true);
        setIsBinary(false);
        // Any save still in flight or failed belongs to the previous file.
        setSaving(false);
        setSaveError(null);

        // Natively previewable media (image/pdf/audio/video) is rendered by
        // CodeEditorMediaPreview, so there is nothing to read as text here.
        // Clear any buffer left over from a previously opened text file so a
        // stray save can't write stale content over the binary file.
        if (getPreviewKind(file.name)) {
          applyLoadedContent('');
          setLoading(false);
          return;
        }

        // Check if file is binary by extension
        if (isBinaryFile(file.name)) {
          applyLoadedContent('');
          setIsBinary(true);
          setLoading(false);
          return;
        }

        // Diff payload may already include full old/new snapshots, so avoid disk read.
        if (file.diffInfo && fileDiffNewString !== undefined && fileDiffOldString !== undefined) {
          applyLoadedContent(fileDiffNewString);
          setLoading(false);
          return;
        }

        if (!fileProjectId) {
          throw new Error('Missing project identifier');
        }

        const response = await api.readFile(fileProjectId, filePath, fileSessionId);
        // Read through readApiJson so the API's own explanation reaches the
        // pane — a directory, a path outside the project root, a missing file.
        // The bare status showed all of those as an opaque "403 Forbidden".
        const data = await readApiJson<{ content: string; modifiedAt: number }>(response);
        if (isStaleLoad()) {
          return;
        }
        applyLoadedContent(data.content);
        diskModifiedAtRef.current = data.modifiedAt;
      } catch (error) {
        if (isStaleLoad()) {
          return;
        }
        const message = getErrorMessage(error);
        console.error('Error loading file:', error);
        applyLoadedContent(`// Error loading file: ${message}\n// File: ${fileName}\n// Path: ${filePath}`);
      } finally {
        if (!isStaleLoad()) {
          setLoading(false);
        }
      }
    };

    loadFileContent();
  }, [file.diffInfo, file.name, fileDiffNewString, fileDiffOldString, fileName, filePath, fileProjectId, fileSessionId]);

  useEffect(() => {
    if (!watchForExternalChanges || loading || !fileProjectId) return undefined;
    const loadGeneration = loadGenerationRef.current;
    let checking = false;

    const checkDisk = async () => {
      if (checking || editorDocument.hidden || savingRef.current || diskModifiedAtRef.current === null) return;
      checking = true;
      try {
        const stat = await readApiJson<{ modifiedAt: number }>(await api.statFile(fileProjectId, filePath, fileSessionId));
        if (stat.modifiedAt === diskModifiedAtRef.current) return;
        const data = await readApiJson<{ content: string; modifiedAt: number }>(await api.readFile(fileProjectId, filePath, fileSessionId));
        // A save that started meanwhile moves the baseline itself; the next poll looks again.
        if (loadGenerationRef.current !== loadGeneration || savingRef.current) return;
        diskModifiedAtRef.current = data.modifiedAt;

        const diskText = normalizeLineEndings(data.content);
        // A touch, or our own save, leaves the text as the baseline already has it.
        if (diskText === normalizeLineEndings(savedContentRef.current)) return;
        const bufferText = normalizeLineEndings(contentRef.current);
        if (bufferText === diskText) {
          setSavedContent(data.content);
          setExternalContent(null);
        } else if (bufferText === normalizeLineEndings(savedContentRef.current)) {
          setContent(data.content);
          setSavedContent(data.content);
          setExternalContent(null);
        } else {
          setExternalContent(data.content);
        }
      } catch (error) {
        // A file deleted or briefly locked mid-write; the editor keeps its text and the next poll retries.
        console.warn('Could not check the open file for outside changes:', error);
      } finally {
        checking = false;
      }
    };

    void checkDisk();
    const interval = window.setInterval(checkDisk, EXTERNAL_CHANGE_POLL_MS);
    const editorWindow = editorDocument.defaultView ?? window;
    editorWindow.addEventListener('focus', checkDisk);
    editorDocument.addEventListener('visibilitychange', checkDisk);
    return () => {
      window.clearInterval(interval);
      editorWindow.removeEventListener('focus', checkDisk);
      editorDocument.removeEventListener('visibilitychange', checkDisk);
    };
  }, [editorDocument, fileProjectId, filePath, fileSessionId, loading, watchForExternalChanges]);

  // Both take the disk text the dialog was shown for. Keeping the editor leaves
  // the buffer unsaved, so saving it then overwrites the outside change.
  const keepEditorContent = useCallback((diskContent: string) => {
    setSavedContent(diskContent);
    setExternalContent(null);
  }, []);

  const keepFileContent = useCallback((diskContent: string) => {
    setContent(diskContent);
    setSavedContent(diskContent);
    setExternalContent(null);
  }, []);

  const handleSave = useCallback(async () => {
    // Preview-only and binary files have no editable text buffer; never write
    // them back (e.g. via Cmd/Ctrl+S) or we'd corrupt the file on disk.
    if (previewKind || isBinaryFile(fileName)) {
      return;
    }

    const saveGeneration = loadGenerationRef.current;
    const isStaleSave = () => loadGenerationRef.current !== saveGeneration;

    setSaving(true);
    savingRef.current = true;
    setSaveError(null);

    try {
      if (!fileProjectId) {
        throw new Error('Missing project identifier');
      }

      const response = await api.saveFile(fileProjectId, filePath, content, fileSessionId);

      if (!response.ok) {
        const contentType = response.headers.get('content-type');
        if (contentType?.includes('application/json')) {
          const errorData = await response.json();
          throw new Error(errorData.error || `Save failed: ${response.status}`);
        }

        const textError = await response.text();
        console.error('Non-JSON error response:', textError);
        throw new Error(`Save failed: ${response.status} ${response.statusText}`);
      }

      await response.json();

      // Another file loaded while this write was in flight: it owns the buffer,
      // the baseline and the save state now.
      if (isStaleSave()) {
        return;
      }

      // Baseline is the text that was actually sent: anything typed while the
      // request was in flight is still unsaved.
      setSavedContent(content);
      // Ahead of the re-render, for a poll that runs as soon as savingRef clears.
      savedContentRef.current = content;
      // The save overwrote any outside change the dialog was asking about.
      setExternalContent(null);
    } catch (error) {
      const message = getErrorMessage(error);
      console.error('Error saving file:', error);
      if (!isStaleSave()) {
        setSaveError(message);
      }
    } finally {
      savingRef.current = false;
      if (!isStaleSave()) {
        setSaving(false);
      }
    }
  }, [content, filePath, fileProjectId, previewKind, fileName]);

  const updateQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  /**
   * Changes the file as it is on disk now and writes it back at once, for views whose controls save themselves while
   * an agent edits the same file. Calls run one after another. With unsaved text edits it changes only the buffer.
   * Resolves with the resulting text.
   */
  const updateContent = useCallback((transform: (text: string) => string): Promise<string> => {
    const update = async () => {
      if (normalizeLineEndings(contentRef.current) !== normalizeLineEndings(savedContentRef.current)) {
        const buffer = transform(contentRef.current);
        contentRef.current = buffer;
        setContent(buffer);
        return buffer;
      }
      if (!fileProjectId) throw new Error('Missing project identifier');
      const updateGeneration = loadGenerationRef.current;
      savingRef.current = true;
      try {
        const disk = await readApiJson<{ content: string }>(await api.readFile(fileProjectId, filePath, fileSessionId));
        const next = transform(disk.content);
        if (next !== disk.content) await readApiJson(await api.saveFile(fileProjectId, filePath, next, fileSessionId));
        if (loadGenerationRef.current === updateGeneration) {
          contentRef.current = next;
          savedContentRef.current = next;
          setContent(next);
          setSavedContent(next);
        }
        return next;
      } finally {
        savingRef.current = false;
      }
    };
    const result = updateQueueRef.current.then(update);
    updateQueueRef.current = result.catch(() => undefined);
    return result;
  }, [filePath, fileProjectId, fileSessionId]);

  const handleDownload = useCallback(() => {
    const blob = new Blob([content], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');

    anchor.href = url;
    anchor.download = file.name;

    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);

    URL.revokeObjectURL(url);
  }, [content, file.name]);

  // The baseline only changes on load and save, so it is not re-normalised on
  // every keystroke.
  const normalizedSavedContent = useMemo(() => normalizeLineEndings(savedContent), [savedContent]);

  // Preview and binary files have no editable buffer, and while a file loads
  // the buffer still belongs to the previous one. Memoised so renders that do
  // not change the buffer (a save's spinner and tick) skip the comparison.
  const hasUnsavedChanges = useMemo(
    () => (
      !loading
      && !previewKind
      && !isBinary
      && content !== savedContent
      && normalizeLineEndings(content) !== normalizedSavedContent
    ),
    [content, isBinary, loading, normalizedSavedContent, previewKind, savedContent],
  );

  return {
    content,
    setContent,
    updateContent,
    loading,
    saving,
    saveError,
    isBinary,
    previewKind,
    fileProjectId,
    hasUnsavedChanges,
    handleSave,
    handleDownload,
    externalContent,
    keepEditorContent,
    keepFileContent,
  };
};
