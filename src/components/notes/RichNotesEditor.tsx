'use dom';

import React, { useEffect, useRef } from 'react';
import { EditorContent, useEditor } from '@tiptap/react';
import { StarterKit } from '@tiptap/starter-kit';
import { Link } from '@tiptap/extension-link';
import { Markdown } from '@tiptap/markdown';

export interface RichNotesEditorProps {
  dom?: import('expo/dom').DOMProps;
  initialMarkdown: string;
  dark: boolean;
  accentColor: string;
  backgroundColor: string;
  surfaceColor: string;
  textColor: string;
  mutedColor: string;
  borderColor: string;
  onChange: (md: string) => Promise<void>;
  onBlur?: () => Promise<void>;
}

/**
 * Rich-text personal notes editor running in an Expo SDK 58 DOM component (`@expo/dom-webview`).
 * Uses native system typography (`-apple-system, system-ui, sans-serif`) and TipTap's Markdown
 * extension so Rich Text and Markdown edit the exact same string.
 */
export default function RichNotesEditor({
  initialMarkdown,
  dark,
  accentColor,
  backgroundColor,
  surfaceColor,
  textColor,
  mutedColor,
  borderColor,
  onChange,
  onBlur,
}: RichNotesEditorProps) {
  const onChangeRef = useRef(onChange);
  const onBlurRef = useRef(onBlur);
  useEffect(() => {
    onChangeRef.current = onChange;
    onBlurRef.current = onBlur;
  }, [onChange, onBlur]);

  const editor = useEditor({
    extensions: [
      StarterKit,
      Link.configure({ openOnClick: false, autolink: true }),
      Markdown,
    ],
    content: initialMarkdown,
    contentType: 'markdown',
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

  const handleToggleLink = () => {
    if (!editor) return;
    if (editor.isActive('link')) {
      editor.chain().focus().unsetLink().run();
      return;
    }
    const entered = typeof window !== 'undefined' ? window.prompt('Enter URL (https://...)') : null;
    const trimmed = entered?.trim();
    if (!trimmed) return;
    if (!/^https?:\/\//i.test(trimmed)) return;
    editor.chain().focus().setLink({ href: trimmed }).run();
  };

  const btnStyle = (active: boolean): React.CSSProperties => ({
    minWidth: 44,
    minHeight: 44,
    padding: '0 10px',
    borderRadius: 8,
    border: `1px solid ${active ? accentColor : borderColor}`,
    backgroundColor: active ? accentColor : surfaceColor,
    color: active ? (dark ? '#0B0D10' : '#FFFFFF') : textColor,
    fontFamily: '-apple-system, system-ui, sans-serif',
    fontSize: 14,
    fontWeight: 600,
    cursor: 'pointer',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
  });

  return (
    <div
      style={{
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
      <style>{`
        html, body, #root {
          margin: 0;
          padding: 0;
          height: 100%;
          background: ${backgroundColor};
          color: ${textColor};
          font-family: -apple-system, system-ui, sans-serif;
          -webkit-font-smoothing: antialiased;
        }
        .spruce-rich-content {
          outline: none;
          min-height: 280px;
          padding: 16px;
          font-size: 16px;
          line-height: 1.55;
          color: ${textColor};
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
          color: ${accentColor};
          text-decoration: underline;
        }
        .spruce-rich-content p.is-editor-empty:first-child::before {
          content: 'Add your own notes…';
          color: ${mutedColor};
          float: left;
          height: 0;
          pointer-events: none;
        }
      `}</style>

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
          onClick={() => editor?.chain().focus().toggleBold().run()}
        >
          B
        </button>
        <button
          type="button"
          aria-label="Italic"
          aria-pressed={Boolean(editor?.isActive('italic'))}
          style={{ ...btnStyle(Boolean(editor?.isActive('italic'))), fontStyle: 'italic' }}
          onClick={() => editor?.chain().focus().toggleItalic().run()}
        >
          I
        </button>
        <button
          type="button"
          aria-label="Heading"
          aria-pressed={Boolean(editor?.isActive('heading', { level: 2 }))}
          style={btnStyle(Boolean(editor?.isActive('heading', { level: 2 })))}
          onClick={() => editor?.chain().focus().toggleHeading({ level: 2 }).run()}
        >
          H
        </button>
        <button
          type="button"
          aria-label="Bullet list"
          aria-pressed={Boolean(editor?.isActive('bulletList'))}
          style={btnStyle(Boolean(editor?.isActive('bulletList')))}
          onClick={() => editor?.chain().focus().toggleBulletList().run()}
        >
          • List
        </button>
        <button
          type="button"
          aria-label="Numbered list"
          aria-pressed={Boolean(editor?.isActive('orderedList'))}
          style={btnStyle(Boolean(editor?.isActive('orderedList')))}
          onClick={() => editor?.chain().focus().toggleOrderedList().run()}
        >
          1. List
        </button>
        <button
          type="button"
          aria-label="Link"
          aria-pressed={Boolean(editor?.isActive('link'))}
          style={btnStyle(Boolean(editor?.isActive('link')))}
          onClick={handleToggleLink}
        >
          Link
        </button>
      </div>

      <div style={{ flex: 1, overflowY: 'auto', WebkitOverflowScrolling: 'touch' }}>
        <EditorContent editor={editor} />
      </div>
    </div>
  );
}
