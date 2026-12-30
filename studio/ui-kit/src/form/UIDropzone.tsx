/**
 * UIDropzone wraps content with file drop and an accessible file picker action.
 *
 * The overlay follows the wrapped content while files are dragged over it.
 * The caller owns validation and handling of selected files.
 *
 * @example
 * ```tsx
 * <UIDropzone onFiles={files => attach(files)} accept="text/plain" multiple>
 *   {({ openFilePicker }) => <UIButton onClick={openFilePicker}>Attach</UIButton>}
 * </UIDropzone>
 * ```
 */
import * as React from 'react';
import { createPortal } from 'react-dom';
import { autoUpdate, offset, size, useFloating } from '@floating-ui/react-dom';
import { useUITheme } from '../core/useUiTheme';

export interface UIDropzoneActions {
  openFilePicker: () => void;
}

export interface UIDropzoneProps {
  /** Content receiving file drops. A render function can expose a picker button. */
  children: React.ReactNode | ((actions: UIDropzoneActions) => React.ReactNode);
  /** Called once for each nonempty selection or drop. */
  onFiles: (files: File[]) => void;
  /** Text displayed while files are dragged over the content. */
  label?: string;
  /** Disable file drops and the picker action. */
  disabled?: boolean;
  /** Native file picker hint. The caller validates both picked and dropped files. */
  accept?: string;
  /** Allow selecting multiple files in the native picker. */
  multiple?: boolean;
  /** Additional class on the wrapper. */
  className?: string;
  /** Additional styles on the wrapper. */
  style?: React.CSSProperties;
}

function hasFiles(event: DragEvent): boolean {
  const transfer = event.dataTransfer;
  return !!transfer && (Array.from(transfer.types ?? []).includes('Files') || (transfer.files?.length ?? 0) > 0);
}

const overlayPosition = [
  offset(({ rects }) => -rects.reference.height),
  size({ apply({ rects, elements }) {
    Object.assign(elements.floating.style, { width: `${rects.reference.width}px`, height: `${rects.reference.height}px` });
  } }),
];

export function UIDropzone({ children, onFiles, label = 'Drop files here', disabled = false, accept, multiple = false, className, style }: UIDropzoneProps) {
  const { token } = useUITheme();
  const [dragging, setDragging] = React.useState(false);
  const wrapper = React.useRef<HTMLDivElement | null>(null);
  const picker = React.useRef<HTMLInputElement>(null);
  const filesCallback = React.useRef(onFiles);
  filesCallback.current = onFiles;
  const { refs, floatingStyles } = useFloating({
    open: dragging && !disabled,
    placement: 'bottom-start',
    strategy: 'fixed',
    middleware: overlayPosition,
    whileElementsMounted: autoUpdate,
  });
  const { setReference } = refs;
  const setWrapper = React.useCallback((node: HTMLDivElement | null) => {
    wrapper.current = node;
    setReference(node);
  }, [setReference]);

  React.useEffect(() => {
    if (disabled) { setDragging(false); return; }
    let depth = 0;
    const reset = () => { depth = 0; setDragging(false); };
    const inside = (target: EventTarget | null): boolean => {
      const element = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
      return !!element && element.closest('[data-ui-dropzone]') === wrapper.current;
    };
    const enter = (event: DragEvent) => {
      if (!hasFiles(event)) { return; }
      if (!inside(event.target)) { reset(); return; }
      depth++;
      setDragging(true);
    };
    const over = (event: DragEvent) => {
      if (!hasFiles(event)) { return; }
      if (!inside(event.target)) { reset(); return; }
      event.preventDefault();
      if (event.dataTransfer) { event.dataTransfer.dropEffect = 'copy'; }
      setDragging(true);
    };
    const leave = (event: DragEvent) => {
      if (!inside(event.target)) { return; }
      depth = Math.max(0, depth - 1);
      if (event.relatedTarget) {
        if (!inside(event.relatedTarget)) { reset(); }
        return;
      }
      if (depth === 0) { setDragging(false); }
    };
    const drop = (event: DragEvent) => {
      const receive = hasFiles(event) && inside(event.target);
      reset();
      if (!receive) { return; }
      event.preventDefault();
      const files = Array.from(event.dataTransfer?.files ?? []);
      if (files.length) { filesCallback.current(files); }
    };
    window.addEventListener('dragenter', enter, true);
    window.addEventListener('dragover', over, true);
    window.addEventListener('dragleave', leave, true);
    window.addEventListener('drop', drop, true);
    window.addEventListener('dragend', reset);
    window.addEventListener('blur', reset);
    return () => {
      window.removeEventListener('dragenter', enter, true);
      window.removeEventListener('dragover', over, true);
      window.removeEventListener('dragleave', leave, true);
      window.removeEventListener('drop', drop, true);
      window.removeEventListener('dragend', reset);
      window.removeEventListener('blur', reset);
    };
  }, [disabled]);

  const openFilePicker = React.useCallback(() => { if (!disabled) { picker.current?.click(); } }, [disabled]);
  return <div ref={setWrapper} data-ui-dropzone="" className={className} style={{ position: 'relative', ...style }}>
    {typeof children === 'function' ? children({ openFilePicker }) : children}
    <input ref={picker} type="file" hidden tabIndex={-1} disabled={disabled} accept={accept} multiple={multiple}
      onChange={event => {
        const files = Array.from(event.currentTarget.files ?? []);
        event.currentTarget.value = '';
        if (!disabled && files.length) { filesCallback.current(files); }
      }} />
    {dragging && !disabled && typeof document !== 'undefined' && createPortal(
      <div ref={refs.setFloating} role="status" style={{ ...floatingStyles, boxSizing: 'border-box', zIndex: 'var(--z-top, 900)' as unknown as React.CSSProperties['zIndex'],
        pointerEvents: 'none', display: 'flex', alignItems: 'center', justifyContent: 'center',
        border: `2px dashed ${token.colorPrimary}`, borderRadius: token.borderRadiusLG,
        background: token.colorBgElevated, color: token.colorText, fontSize: 14, fontWeight: 500 }}>
        {label}
      </div>, document.body)}
  </div>;
}
