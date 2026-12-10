import { createContext, useContext } from 'react';

// The document an editor tab is currently shown in: the main page's, or an editor window's. A tab moved between
// windows keeps its React tree, so anything bound to a document (listeners, CodeMirror's root, dialogs) reads it here.
const EditorDocumentContext = createContext<Document>(document);

export const EditorDocumentProvider = EditorDocumentContext.Provider;

export const useEditorDocument = (): Document => useContext(EditorDocumentContext);
