// Review comments anchored to passages of a document. Used by the chat's plan card and the code editor's audit view; written to work on any rendered text.
export { CommentThreadList } from '@/modules/comments/CommentThreadList';
export { SelectionCommentButton } from '@/modules/comments/SelectionCommentButton';
export { useCommentHighlights } from '@/modules/comments/hooks/useCommentHighlights';
export { isAwaitingClaude, useCommentThreads } from '@/modules/comments/hooks/useCommentThreads';
export type { CommentThreadsApi } from '@/modules/comments/hooks/useCommentThreads';
