'use dom';

import React, { useEffect, useRef, useState } from 'react';
import { EditorContent, useEditor } from '@tiptap/react';
import { StarterKit } from '@tiptap/starter-kit';
import { Link } from '@tiptap/extension-link';
import { Markdown } from '@tiptap/markdown';

export interface RichNotesEditorProps {
  dom?: import('expo/dom').DOMProps;
  initialMarkdown: string;
  accentColor: string;
  accentTextColor: string;
  backgroundColor: string;
  surfaceColor: string;
  textColor: string;
  mutedColor: string;
  borderColor: string;
  destructiveColor: string;
  fontScale: number;
  onChange: (md: string) => Promise<void>;
  onBlur?: () => Promise<void>;
}

const STATIC_STYLES = `
  html, body, #root {
    margin: 0;
    padding: 0;
    height: 100%;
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
    padding-left: 22px;
  }
  .spruce-rich-content a {
    color: var(--spruce-accent);
    text-decoration: underline;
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
 * inline link bar (no `window.prompt`), and TipTap v3 Markdown round-trip editing.
 */
export default function RichNotesEditor({
  initialMarkdown,
  accentColor,
  accentTextColor,
  backgroundColor,
  surfaceColor,
  textColor,
  mutedColor,
  borderColor,
  destructiveColor,
  fontScale,
  onChange,
  onBlur,
}: RichNotesEditorProps) {
  const onChangeRef = useRef(onChange);
  const onBlurRef = useRef(onBlur);
  useEffect(() => {
    onChangeRef.current = onChange;
    onBlurRef.current = onBlur;
  }, [onChange, onBlur]);

  const [linkBarOpen, setLinkBarOpen] = useState(false);
  const [linkUrlInput, setLinkUrlInput] = useState('');
  const [linkError, setLinkError] = useState<string | null>(null);

  const editor = useEditor({
    extensions: [
      StarterKit,
      Link.configure({ openOnClick: false, autolink: true }),
      Markdown,
    ],
    content: initialMarkdown,
    contentType: 'markdown',
    shouldRerenderOnTransaction: true,
    editorProps: {
      attributes: {
        role: 'textbox',
        'aria-multiline': 'true',
        'aria-label': 'My Notes editor',
        class: 'spruce-rich-content',
      },
    },
    onUpdate: ({ editor: ed }) => {
      onChangeRef.current(ed.getMarkdown()).catch(() => {});
    },
    onBlur: () => {
      onBlurRef.current?.().catch(() => {});
    },
  });

  const safeScale = Math.min(2.2, Math.max(0.85, fontScale || 1));

  const openOrRemoveLink = () => {
    if (!editor) return;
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
    if (!editor) return;
    const trimmed = linkUrlInput.trim();
    if (!/^https?:\/\/\S+$/i.test(trimmed)) {
      setLinkError('Enter a link starting with https:// or http://');
      return;
    }
    const { empty } = editor.state.selection;
    const chain = editor.chain().focus();
    if (empty) {
      chain
        .insertContent({
          type: 'text',
          text: trimmed,
          marks: [{ type: 'link', attrs: { href: trimmed } }],
        })
        .run();
    } else {
      chain.setLink({ href: trimmed }).run();
    }
    setLinkBarOpen(false);
    setLinkError(null);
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
    '--spruce-body-size': `${Math.round(16 * safeScale)}px`,
  } as React.CSSProperties;

  return (
    <div
      style={{
        ...rootVars,
        display: 'flex',
        flexDirection: 'column',
        height: '100vh',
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
          aria-pressed={Boolean(editor?.isActive('bold'))}
          style={btnStyle(Boolean(editor?.isActive('bold')))}
          onMouseDown={keepFocus}
          onPointerDown={keepFocus}
          onClick={() => editor?.chain().focus().toggleBold().run()}
        >
          B
        </button>
        <button
          type="button"
          aria-label="Italic"
          aria-pressed={Boolean(editor?.isActive('italic'))}
          style={{ ...btnStyle(Boolean(editor?.isActive('italic'))), fontStyle: 'italic' }}
          onMouseDown={keepFocus}
          onPointerDown={keepFocus}
          onClick={() => editor?.chain().focus().toggleItalic().run()}
        >
          I
        </button>
        <button
          type="button"
          aria-label="Heading"
          aria-pressed={Boolean(editor?.isActive('heading', { level: 2 }))}
          style={btnStyle(Boolean(editor?.isActive('heading', { level: 2 })))}
          onMouseDown={keepFocus}
          onPointerDown={keepFocus}
          onClick={() => editor?.chain().focus().toggleHeading({ level: 2 }).run()}
        >
          H
        </button>
        <button
          type="button"
          aria-label="Bullet list"
          aria-pressed={Boolean(editor?.isActive('bulletList'))}
          style={btnStyle(Boolean(editor?.isActive('bulletList')))}
          onMouseDown={keepFocus}
          onPointerDown={keepFocus}
          onClick={() => editor?.chain().focus().toggleBulletList().run()}
        >
          • List
        </button>
        <button
          type="button"
          aria-label="Numbered list"
          aria-pressed={Boolean(editor?.isActive('orderedList'))}
          style={btnStyle(Boolean(editor?.isActive('orderedList')))}
          onMouseDown={keepFocus}
          onPointerDown={keepFocus}
          onClick={() => editor?.chain().focus().toggleOrderedList().run()}
        >
          1. List
        </button>
        <button
          type="button"
          aria-label={editor?.isActive('link') ? 'Remove link' : 'Add link'}
          aria-pressed={Boolean(editor?.isActive('link') || linkBarOpen)}
          style={btnStyle(Boolean(editor?.isActive('link') || linkBarOpen))}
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
                fontSize: 15,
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

      <div style={{ flex: 1, overflowY: 'auto', WebkitOverflowScrolling: 'touch' }}>
        <EditorContent editor={editor} />
      </div>
    </div>
  );
}
