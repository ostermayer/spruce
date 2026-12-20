'use dom';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  useDOMImperativeHandle,
  type DOMImperativeFactory,
  type DOMProps,
} from 'expo/dom';
import {
  EditorContent,
  Extension,
  useEditor,
  useEditorState,
  type Editor,
} from '@tiptap/react';
import { StarterKit } from '@tiptap/starter-kit';
import { Markdown } from '@tiptap/markdown';
import { isSafeNoteLinkUri } from '../../engine/notes/personalNotes';
import { contentAppFactor } from '../../theme/textScale';

export interface RichNotesEditorHandle extends DOMImperativeFactory {
  requestFlush: () => void;
}

export interface RichNotesEditorProps {
  ref?: React.Ref<RichNotesEditorHandle>;
  dom?: DOMProps;
  initialMarkdown: string;
  getLatestMarkdown?: () => Promise<string>;
  accentColor: string;
  accentTextColor: string;
  backgroundColor: string;
  surfaceColor: string;
  textColor: string;
  mutedColor: string;
  borderColor: string;
  destructiveColor: string;
  fontScale: number;
  /**
   * Text Size for notes (All x Notes), uncapped: the editor applies the content cap to its own
   * phone scale. Scales the note text only, not the toolbar.
   */
  textScale: number;
  onChange: (md: string) => Promise<void>;
  onBlur?: () => Promise<void>;
  onFlushComplete?: (md: string | null) => Promise<void>;
}

const EMPTY_DOC = { type: 'doc', content: [{ type: 'paragraph' }] };
/** A list's left padding at 100% Notes size. */
const LIST_INDENT_PX = 22;
// Debounce full-document Markdown serialization & WKWebView postMessage bridge calls while typing.
const MARKDOWN_CHANGE_DEBOUNCE_MS = 300;

/**
 * Intercepts Markdown `link` tokens before TipTap's built-in `Link.parseMarkdown`
 * (which skips `isAllowedUri`) so unsafe schemes such as `javascript:` or `file:`
 * never materialize as a `link` mark or `<a>` element inside WKWebView.
 */
const SafeMarkdownLink = Extension.create({
  name: 'safeMarkdownLink',
  priority: 1001,
  markdownTokenName: 'link',
  parseMarkdown(token, helpers) {
    const href = typeof token.href === 'string' ? token.href : '';
    const inline = helpers.parseInline(token.tokens || []);
    if (!isSafeNoteLinkUri(href)) {
      return inline;
    }
    return helpers.applyMark('link', inline, {
      href,
      title: token.title || null,
    });
  },
});

const RICH_EDITOR_EXTENSIONS = [
  StarterKit.configure({
    underline: false,
    link: {
      openOnClick: false,
      autolink: true,
      defaultProtocol: 'https',
      HTMLAttributes: {
        target: null,
        rel: 'noopener noreferrer nofollow',
        class: null,
      },
      isAllowedUri: (url) => isSafeNoteLinkUri(url),
      shouldAutoLink: (url) => isSafeNoteLinkUri(url),
    },
  }),
  SafeMarkdownLink,
  Markdown,
];

function preventLinkNavigation(_view: unknown, event: MouseEvent): boolean {
  const target = event.target;
  if (target instanceof Element && target.closest('a')) {
    event.preventDefault();
  }
  // Return false so ProseMirror still places the cursor inside the link text for editing/removal.
  return false;
}

const RICH_EDITOR_PROPS = {
  attributes: {
    role: 'textbox',
    'aria-multiline': 'true',
    'aria-label': 'My Notes editor',
    class: 'spruce-rich-content',
  },
  handleDOMEvents: {
    click: preventLinkNavigation,
    auxclick: preventLinkNavigation,
  },
};

function setEditorMarkdownSilently(editor: Editor, markdown: string): void {
  const parsed = markdown.trim() ? editor.markdown?.parse(markdown) : null;
  if (parsed && Array.isArray(parsed.content) && parsed.content.length > 0) {
    editor.commands.setContent(parsed, { emitUpdate: false });
  } else {
    editor.commands.setContent(EMPTY_DOC, { emitUpdate: false });
  }
}

const STATIC_STYLES = `
  html, body, #root {
    margin: 0;
    padding: 0;
    height: 100%;
    overflow: hidden;
    background: var(--spruce-bg);
    color: var(--spruce-text);
    font-family: -apple-system, system-ui, sans-serif;
    -webkit-text-size-adjust: 100%;
    -webkit-font-smoothing: antialiased;
  }
  .spruce-rich-content {
    outline: none;
    min-height: 280px;
    padding: 16px;
    font-size: var(--spruce-body-size);
    line-height: 1.55;
    color: var(--spruce-text);
    font-family: -apple-system, system-ui, sans-serif;
  }
  .spruce-rich-content p { margin: 0 0 10px 0; }
  .spruce-rich-content h1, .spruce-rich-content h2, .spruce-rich-content h3 {
    margin: 14px 0 8px 0;
    font-weight: 700;
  }
  .spruce-rich-content ul, .spruce-rich-content ol {
    margin: 0 0 10px 0;
    padding-left: var(--spruce-list-indent, 22px);
  }
  .spruce-rich-content a {
    color: var(--spruce-accent);
    text-decoration: underline;
    -webkit-touch-callout: none;
    -webkit-user-drag: none;
  }
  .spruce-rich-content p.is-editor-empty:first-child::before {
    content: 'Add your own notes…';
    color: var(--spruce-muted);
    float: left;
    height: 0;
    pointer-events: none;
  }
`;

/**
 * Rich-text personal notes editor running in an Expo SDK 58 DOM component (`@expo/dom-webview`).
 * Uses native system typography (`-apple-system, system-ui, sans-serif`), Dynamic Type scaling,
 * inline link bar (no `window.prompt`), safe link handling, WKWebView reload re-hydration,
 * and TipTap v3 Markdown round-trip editing.
 */
export default function RichNotesEditor({
  ref,
  initialMarkdown,
  getLatestMarkdown,
  accentColor,
  accentTextColor,
  backgroundColor,
  surfaceColor,
  textColor,
  mutedColor,
  borderColor,
  destructiveColor,
  fontScale,
  textScale,
  onChange,
  onBlur,
  onFlushComplete,
}: RichNotesEditorProps) {
  const initialMarkdownRef = useRef(initialMarkdown);
  const getLatestMarkdownRef = useRef(getLatestMarkdown);
  const onChangeRef = useRef(onChange);
  const onBlurRef = useRef(onBlur);
  const onFlushCompleteRef = useRef(onFlushComplete);
  const isHydratedRef = useRef(!getLatestMarkdown);
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const changeDebounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hasPendingChangeRef = useRef(false);

  const cancelPendingChangeTimer = useCallback(() => {
    if (changeDebounceTimerRef.current !== null) {
      clearTimeout(changeDebounceTimerRef.current);
      changeDebounceTimerRef.current = null;
    }
  }, []);

  const flushPendingChangeNow = useCallback(
    (ed: Editor | null | undefined): Promise<void> => {
      cancelPendingChangeTimer();
      // Preserve Carbon #76 hydration gate: never emit before `getLatestMarkdown()` completes.
      if (!hasPendingChangeRef.current || !isHydratedRef.current || !ed || ed.isDestroyed) {
        return Promise.resolve();
      }
      try {
        const view = ed.view as unknown as {
          domObserver?: { flush?: () => void };
        };
        view.domObserver?.flush?.();
      } catch {
        // Ignore if the ProseMirror view is already detached.
      }
      hasPendingChangeRef.current = false;
      return onChangeRef.current(ed.getMarkdown()).catch(() => {});
    },
    [cancelPendingChangeTimer]
  );

  useEffect(() => {
    getLatestMarkdownRef.current = getLatestMarkdown;
    onChangeRef.current = onChange;
    onBlurRef.current = onBlur;
    onFlushCompleteRef.current = onFlushComplete;
  }, [getLatestMarkdown, onChange, onBlur, onFlushComplete]);

  const [hydrated, setHydrated] = useState(() => !getLatestMarkdown);
  const [linkBarOpen, setLinkBarOpen] = useState(false);
  const [linkUrlInput, setLinkUrlInput] = useState('');
  const [linkError, setLinkError] = useState<string | null>(null);

  const editor = useEditor({
    extensions: RICH_EDITOR_EXTENSIONS,
    content: initialMarkdown,
    contentType: 'markdown',
    editable: hydrated,
    shouldRerenderOnTransaction: false,
    editorProps: RICH_EDITOR_PROPS,
    onUpdate: ({ editor: ed }) => {
      if (!isHydratedRef.current) return;
      hasPendingChangeRef.current = true;
      cancelPendingChangeTimer();
      changeDebounceTimerRef.current = setTimeout(() => {
        changeDebounceTimerRef.current = null;
        if (!isHydratedRef.current || ed.isDestroyed || !hasPendingChangeRef.current) {
          return;
        }
        hasPendingChangeRef.current = false;
        onChangeRef.current(ed.getMarkdown()).catch(() => {});
      }, MARKDOWN_CHANGE_DEBOUNCE_MS);
    },
    onBlur: ({ editor: ed }) => {
      if (!isHydratedRef.current) return;
      flushPendingChangeNow(ed)
        .finally(() => {
          onBlurRef.current?.().catch(() => {});
        })
        .catch(() => {});
    },
  });

  // Pull the latest authoritative draft from native on mount (including after an iOS
  // WKWebView content-process termination reload that restores frozen mount-time props)
  // before enabling user edits or `onUpdate` persistence.
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const pullLatest = getLatestMarkdownRef.current;
    if (!pullLatest) {
      isHydratedRef.current = true;
      editor.setEditable(true, false);
      setHydrated(true);
      return;
    }

    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const retryDelaysMs = [50, 150];

    const hydrate = (attempt: number) => {
      pullLatest()
        .then((latest) => {
          if (cancelled || editor.isDestroyed) return;
          if (typeof latest === 'string' && latest !== initialMarkdownRef.current) {
            setEditorMarkdownSilently(editor, latest);
          }
          isHydratedRef.current = true;
          editor.setEditable(true, false);
          setHydrated(true);
        })
        .catch(() => {
          if (cancelled || editor.isDestroyed) return;
          if (attempt < retryDelaysMs.length) {
            retryTimer = setTimeout(() => hydrate(attempt + 1), retryDelaysMs[attempt]);
          }
        });
    };

    hydrate(0);

    return () => {
      cancelled = true;
      if (retryTimer !== null) clearTimeout(retryTimer);
    };
  }, [editor]);

  // Keep TipTap's editable flag locked in sync with `hydrated` even if useEditor's
  // internal 1ms mount-check timer runs before React commits `setHydrated(true)`.
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    if (editor.isEditable !== hydrated) {
      editor.setEditable(hydrated, false);
    }
  }, [editor, hydrated]);

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        flushPendingChangeNow(editor).catch(() => {});
      }
    };
    const handlePageHide = () => {
      flushPendingChangeNow(editor).catch(() => {});
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageHide);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handlePageHide);
      // Synchronously flush any pending <=300ms debounced edits before unmount/teardown
      // (strictly gated on `isHydratedRef.current`, preserving Carbon #76).
      flushPendingChangeNow(editor).catch(() => {});
      if (flushTimerRef.current !== null) {
        clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
    };
  }, [editor, flushPendingChangeNow]);

  const requestFlush = useCallback(() => {
    cancelPendingChangeTimer();
    if (flushTimerRef.current !== null) {
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }

    const emitFinal = () => {
      cancelPendingChangeTimer();
      flushTimerRef.current = null;
      if (!isHydratedRef.current || !editor || editor.isDestroyed) {
        hasPendingChangeRef.current = false;
        onFlushCompleteRef.current?.(null).catch(() => {});
        return;
      }
      try {
        const view = editor.view as unknown as {
          domObserver?: { flush?: () => void };
        };
        view.domObserver?.flush?.();
      } catch {
        // Ignore if the ProseMirror view is already detached.
      }
      const finalMarkdown = editor.getMarkdown();
      const hadPendingChange = hasPendingChangeRef.current;
      hasPendingChangeRef.current = false;
      if (hadPendingChange) {
        onChangeRef.current(finalMarkdown).catch(() => {});
      }
      onFlushCompleteRef.current?.(finalMarkdown).catch(() => {});
    };

    if (!isHydratedRef.current || !editor || editor.isDestroyed) {
      emitFinal();
      return;
    }

    try {
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
      editor.commands.blur();
    } catch {
      // Ignore blur errors on detached elements.
    }

    // Give WebKit time to commit pending iOS autocorrect / IME / dictation text on blur.
    flushTimerRef.current = setTimeout(emitFinal, 40);
  }, [editor, cancelPendingChangeTimer]);

  useDOMImperativeHandle(
    ref ?? null,
    () => ({
      requestFlush,
    }),
    [requestFlush]
  );

  // Only re-render when toolbar active states actually change, avoiding per-keystroke re-renders.
  const toolbarState = useEditorState({
    editor,
    selector: ({ editor: ed }) => ({
      bold: Boolean(ed?.isActive('bold')),
      italic: Boolean(ed?.isActive('italic')),
      heading: Boolean(ed?.isActive('heading', { level: 2 })),
      bulletList: Boolean(ed?.isActive('bulletList')),
      orderedList: Boolean(ed?.isActive('orderedList')),
      link: Boolean(ed?.isActive('link')),
    }),
  });

  const safeScale = Math.min(2.2, Math.max(0.85, fontScale || 1));
  // A new Text Size only changes this CSS variable: no reload, the caret stays. Never under
  // 16 px, or iOS zooms into the editor when it gets focus. The content cap is applied to the
  // phone scale this editor uses (clamped), so the body never passes the cap.
  const notesFactor = Number.isFinite(textScale) && textScale > 0 ? textScale : 1;
  const noteScale = contentAppFactor(notesFactor, safeScale);
  const bodyFontSizePx = Math.max(16, Math.round(16 * safeScale * noteScale));
  // List markers ("10.") sit in the indent: it grows with Text Size's part of the body size,
  // so numbers stay inside the editor; clamped at LIST_INDENT_PX (22 px) so Text Size under 100%
  // on large phone text never clips two-digit markers. 22 px at 100%, as before.
  const listIndentPx = Math.max(
    LIST_INDENT_PX,
    Math.round((LIST_INDENT_PX * bodyFontSizePx) / Math.max(16, Math.round(16 * safeScale)))
  );

  const openOrRemoveLink = () => {
    if (!editor || !isHydratedRef.current) return;
    if (editor.isActive('link')) {
      editor.chain().focus().unsetLink().run();
      setLinkBarOpen(false);
      setLinkError(null);
      return;
    }
    setLinkUrlInput('https://');
    setLinkError(null);
    setLinkBarOpen((prev) => !prev);
  };

  const applyLink = () => {
    if (!editor || !isHydratedRef.current) return;
    const trimmed = linkUrlInput.trim();
    if (!/^https?:\/\/\S+$/i.test(trimmed) || !isSafeNoteLinkUri(trimmed)) {
      setLinkError('Enter a link starting with https:// or http://');
      return;
    }
    const { empty } = editor.state.selection;
    const chain = editor.chain().focus();
    const applied = empty
      ? chain
          .insertContent({
            type: 'text',
            text: trimmed,
            marks: [{ type: 'link', attrs: { href: trimmed } }],
          })
          .run()
      : chain.setLink({ href: trimmed }).run();
    if (!applied) {
      setLinkError('Enter a link starting with https:// or http://');
      return;
    }
    setLinkBarOpen(false);
    setLinkError(null);
    cancelPendingChangeTimer();
    hasPendingChangeRef.current = false;
    onChangeRef.current(editor.getMarkdown()).catch(() => {});
  };

  const keepFocus = (e: React.MouseEvent | React.PointerEvent) => {
    e.preventDefault();
  };

  const btnStyle = (active: boolean): React.CSSProperties => ({
    minWidth: 44,
    minHeight: 44,
    padding: '0 10px',
    borderRadius: 8,
    border: `1px solid ${active ? accentColor : borderColor}`,
    backgroundColor: active ? accentColor : surfaceColor,
    color: active ? accentTextColor : textColor,
    fontFamily: '-apple-system, system-ui, sans-serif',
    fontSize: Math.round(14 * Math.min(1.4, safeScale)),
    fontWeight: 600,
    cursor: 'pointer',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
  });

  const rootVars = {
    '--spruce-bg': backgroundColor,
    '--spruce-surface': surfaceColor,
    '--spruce-text': textColor,
    '--spruce-muted': mutedColor,
    '--spruce-accent': accentColor,
    '--spruce-body-size': `${bodyFontSizePx}px`,
    '--spruce-list-indent': `${listIndentPx}px`,
  } as React.CSSProperties;

  return (
    <div
      style={{
        ...rootVars,
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        overflow: 'hidden',
        margin: 0,
        backgroundColor,
        color: textColor,
        fontFamily: '-apple-system, system-ui, sans-serif',
        boxSizing: 'border-box',
      }}
    >
      <style>{STATIC_STYLES}</style>

      <div
        role="toolbar"
        aria-label="Formatting toolbar"
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: 6,
          padding: '8px 12px',
          backgroundColor: surfaceColor,
          borderBottom: `1px solid ${borderColor}`,
          flexShrink: 0,
        }}
      >
        <button
          type="button"
          aria-label="Bold"
          aria-pressed={Boolean(toolbarState?.bold)}
          disabled={!hydrated}
          style={btnStyle(Boolean(toolbarState?.bold))}
          onMouseDown={keepFocus}
          onPointerDown={keepFocus}
          onClick={() => {
            if (!editor || !isHydratedRef.current) return;
            editor.chain().focus().toggleBold().run();
          }}
        >
          B
        </button>
        <button
          type="button"
          aria-label="Italic"
          aria-pressed={Boolean(toolbarState?.italic)}
          disabled={!hydrated}
          style={{ ...btnStyle(Boolean(toolbarState?.italic)), fontStyle: 'italic' }}
          onMouseDown={keepFocus}
          onPointerDown={keepFocus}
          onClick={() => {
            if (!editor || !isHydratedRef.current) return;
            editor.chain().focus().toggleItalic().run();
          }}
        >
          I
        </button>
        <button
          type="button"
          aria-label="Heading"
          aria-pressed={Boolean(toolbarState?.heading)}
          disabled={!hydrated}
          style={btnStyle(Boolean(toolbarState?.heading))}
          onMouseDown={keepFocus}
          onPointerDown={keepFocus}
          onClick={() => {
            if (!editor || !isHydratedRef.current) return;
            editor.chain().focus().toggleHeading({ level: 2 }).run();
          }}
        >
          H
        </button>
        <button
          type="button"
          aria-label="Bullet list"
          aria-pressed={Boolean(toolbarState?.bulletList)}
          disabled={!hydrated}
          style={btnStyle(Boolean(toolbarState?.bulletList))}
          onMouseDown={keepFocus}
          onPointerDown={keepFocus}
          onClick={() => {
            if (!editor || !isHydratedRef.current) return;
            editor.chain().focus().toggleBulletList().run();
          }}
        >
          • List
        </button>
        <button
          type="button"
          aria-label="Numbered list"
          aria-pressed={Boolean(toolbarState?.orderedList)}
          disabled={!hydrated}
          style={btnStyle(Boolean(toolbarState?.orderedList))}
          onMouseDown={keepFocus}
          onPointerDown={keepFocus}
          onClick={() => {
            if (!editor || !isHydratedRef.current) return;
            editor.chain().focus().toggleOrderedList().run();
          }}
        >
          1. List
        </button>
        <button
          type="button"
          aria-label={toolbarState?.link ? 'Remove link' : 'Add link'}
          aria-pressed={Boolean(toolbarState?.link || linkBarOpen)}
          disabled={!hydrated}
          style={btnStyle(Boolean(toolbarState?.link || linkBarOpen))}
          onMouseDown={keepFocus}
          onPointerDown={keepFocus}
          onClick={openOrRemoveLink}
        >
          Link
        </button>
      </div>

      {linkBarOpen ? (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            padding: '8px 12px',
            backgroundColor: surfaceColor,
            borderBottom: `1px solid ${borderColor}`,
            flexShrink: 0,
          }}
        >
          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <input
              type="url"
              value={linkUrlInput}
              onChange={(e) => {
                setLinkUrlInput(e.target.value);
                setLinkError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  applyLink();
                }
              }}
              aria-label="Link URL"
              placeholder="https://example.com"
              style={{
                flex: 1,
                minHeight: 40,
                padding: '6px 10px',
                borderRadius: 8,
                border: `1px solid ${borderColor}`,
                backgroundColor,
                color: textColor,
                fontSize: 16,
                fontFamily: '-apple-system, system-ui, sans-serif',
              }}
            />
            <button type="button" style={btnStyle(true)} onClick={applyLink}>
              Apply
            </button>
            <button
              type="button"
              style={btnStyle(false)}
              onClick={() => {
                setLinkBarOpen(false);
                setLinkError(null);
              }}
            >
              Cancel
            </button>
          </div>
          {linkError ? (
            <span style={{ color: destructiveColor, fontSize: 12, fontWeight: 600 }}>
              {linkError}
            </span>
          ) : null}
        </div>
      ) : null}

      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
          WebkitOverflowScrolling: 'touch',
          overscrollBehavior: 'contain',
        }}
      >
        <EditorContent editor={editor} />
      </div>
    </div>
  );
}
