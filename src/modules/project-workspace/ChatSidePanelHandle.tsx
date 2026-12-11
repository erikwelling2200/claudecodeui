import type { MouseEvent as ReactMouseEvent } from 'react';
import { ChevronLeft, ChevronRight, GripVertical } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useSidePanelHandleDrag } from '@/modules/project-workspace/hooks/useSidePanelHandleDrag';

type ChatSidePanelHandleProps = {
  isOpen: boolean;
  isMobile: boolean;
  onToggle: () => void;
};

/**
 * Rendered by WorkspaceMain as the edge tab that shows and hides the chat's side panel; it can be dragged along
 * the edge. On desktop it sits on the chat column's right edge, so it follows the panel and the editor; on mobile
 * the panel is an overlay, so the tab is fixed to the screen edge and moves out with the panel.
 */
export default function ChatSidePanelHandle({ isOpen, isMobile, onToggle }: ChatSidePanelHandleProps) {
  const { t } = useTranslation();
  const { isDragging, handleStyle, startDrag, consumeSuppressedClick } = useSidePanelHandleDrag({ isMobile });

  const handleClick = (event: ReactMouseEvent<HTMLButtonElement>) => {
    // A drag releases a click as well; this keeps it from toggling the panel.
    if (consumeSuppressedClick()) {
      event.preventDefault();
      return;
    }
    onToggle();
  };

  const placementClass = isMobile ? `fixed ${isOpen ? 'right-64' : 'right-0'}` : 'absolute right-0';
  const borderClass = isDragging ? 'border-blue-500 dark:border-blue-400' : 'border-border';
  const label = isOpen ? t('chatSidePanel.hide') : t('chatSidePanel.show');

  return (
    <button
      type="button"
      onClick={handleClick}
      onMouseDown={startDrag}
      onTouchStart={startDrag}
      className={`${placementClass} z-50 rounded-l-md border border-r-0 bg-background p-1.5 shadow-md hover:bg-accent ${borderClass} ${isDragging ? 'cursor-grabbing' : 'cursor-pointer transition-[right] duration-150 ease-out'} touch-none`}
      style={{ ...handleStyle, touchAction: 'none', WebkitTouchCallout: 'none', WebkitUserSelect: 'none' }}
      aria-label={label}
      aria-expanded={isOpen}
      title={label}
    >
      {isDragging ? (
        <GripVertical className="h-4 w-4 text-blue-500 dark:text-blue-400" />
      ) : isOpen ? (
        <ChevronRight className="h-4 w-4 text-muted-foreground" />
      ) : (
        <ChevronLeft className="h-4 w-4 text-muted-foreground" />
      )}
    </button>
  );
}
