import { useEffect, useState } from "react";
import { EditorContent, useEditor, useEditorState, type Editor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import Image from "@tiptap/extension-image";
import { Box, Button, Card, Divider, Image as Picture, Input, Label, Select } from "@dem-ui/core/base";
import { Modal, ModalBody, ModalFooter, ModalHeader } from "@dem-ui/core/functional";
import { Bold, Code, Heading2, Heading3, ImageIcon, Italic, Link2, List, ListOrdered, Minus, Quote, Redo2, SquareCode, Strikethrough, Underline, Undo2 } from "lucide-react";
import { api, apiUrl, publicPath } from "../lib/api";
import { useAsync } from "../lib/ui";

/**
 * Rich text field: a Tiptap editor that reads and writes the ProseMirror JSON document Stingray
 * stores ({ type: "doc", content: [...] }). The nodes and marks match what the API accepts.
 */

/** The document keeps the public address of an image (/media/…); on screen it goes through the panel's own path. */
const MediaImage = Image.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      src: {
        default: null,
        parseHTML: (el: HTMLElement) => publicPath(el.getAttribute("src") ?? "") || null,
        renderHTML: (a: { src?: string | null }) => ({ src: a.src ? apiUrl(a.src) : null }),
      },
    };
  },
});

export type RichDoc = { type: "doc"; content?: any[] };

const isEmptyDoc = (doc: any) => !doc?.content?.length || (doc.content.length === 1 && doc.content[0].type === "paragraph" && !doc.content[0].content?.length);

export function RichTextEditor({ label, value, onChange, minHeight = 160 }: { label: string; value: RichDoc | null | undefined; onChange: (v: RichDoc | null) => void; minHeight?: number }) {
  const [linking, setLinking] = useState(false);
  const [picking, setPicking] = useState(false);
  const editor = useEditor({
    extensions: [StarterKit.configure({ link: { openOnClick: false, autolink: true, protocols: ["mailto"] } }), MediaImage],
    content: value && typeof value === "object" ? value : "",
    editorProps: { attributes: { class: "sr-prose focus:outline-none", style: `min-height:${minHeight}px` } },
    onUpdate: ({ editor: e }) => {
      const doc = e.getJSON() as RichDoc;
      onChange(isEmptyDoc(doc) ? null : doc);
    },
  });

  // A value coming from outside (e.g. the record finished loading) replaces the content.
  useEffect(() => {
    if (!editor) return;
    const current = JSON.stringify(editor.getJSON());
    const next = value && typeof value === "object" ? value : { type: "doc", content: [] };
    if (current !== JSON.stringify(next) && !(isEmptyDoc(next) && isEmptyDoc(editor.getJSON()))) editor.commands.setContent(next, { emitUpdate: false });
  }, [editor, JSON.stringify(value ?? null)]);

  return (
    <Box className="md:col-span-2">
      <Label>{label}</Label>
      <Card variant="inset" className="overflow-hidden focus-within:border-accent/60">
        {editor && <Toolbar editor={editor} onLink={() => setLinking(true)} onImage={() => setPicking(true)} />}
        <Box className="max-h-[480px] overflow-y-auto px-3 py-2.5">
          <EditorContent editor={editor} />
        </Box>
      </Card>
      {editor && linking && <LinkModal editor={editor} onClose={() => setLinking(false)} />}
      {editor && picking && <ImageModal editor={editor} onClose={() => setPicking(false)} />}
    </Box>
  );
}

function Toolbar({ editor, onLink, onImage }: { editor: Editor; onLink: () => void; onImage: () => void }) {
  const s = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      bold: e.isActive("bold"),
      italic: e.isActive("italic"),
      underline: e.isActive("underline"),
      strike: e.isActive("strike"),
      code: e.isActive("code"),
      h2: e.isActive("heading", { level: 2 }),
      h3: e.isActive("heading", { level: 3 }),
      bullet: e.isActive("bulletList"),
      ordered: e.isActive("orderedList"),
      quote: e.isActive("blockquote"),
      codeBlock: e.isActive("codeBlock"),
      link: e.isActive("link"),
      undo: e.can().undo(),
      redo: e.can().redo(),
    }),
  });
  const chain = () => editor.chain().focus();
  const items: [boolean | null, string, any, () => void, boolean?][] = [
    [s.h2, "Heading 2", Heading2, () => chain().toggleHeading({ level: 2 }).run()],
    [s.h3, "Heading 3", Heading3, () => chain().toggleHeading({ level: 3 }).run()],
    [null, "", null, () => {}],
    [s.bold, "Bold", Bold, () => chain().toggleBold().run()],
    [s.italic, "Italic", Italic, () => chain().toggleItalic().run()],
    [s.underline, "Underline", Underline, () => chain().toggleUnderline().run()],
    [s.strike, "Strikethrough", Strikethrough, () => chain().toggleStrike().run()],
    [s.code, "Inline code", Code, () => chain().toggleCode().run()],
    [s.link, "Link", Link2, onLink],
    [null, "", null, () => {}],
    [s.bullet, "Bulleted list", List, () => chain().toggleBulletList().run()],
    [s.ordered, "Numbered list", ListOrdered, () => chain().toggleOrderedList().run()],
    [s.quote, "Quote", Quote, () => chain().toggleBlockquote().run()],
    [s.codeBlock, "Code block", SquareCode, () => chain().toggleCodeBlock().run()],
    [false, "Divider", Minus, () => chain().setHorizontalRule().run()],
    [false, "Image", ImageIcon, onImage],
    [null, "", null, () => {}],
    [false, "Undo", Undo2, () => chain().undo().run(), !s.undo],
    [false, "Redo", Redo2, () => chain().redo().run(), !s.redo],
  ];
  return (
    <Box className="flex flex-wrap items-center gap-0.5 border-b border-border bg-white/[0.02] px-1.5 py-1" role="toolbar" aria-label="Formatting">
      {items.map(([active, title, Icon, run, disabled], i) =>
        Icon === null ? (
          <Divider key={i} orientation="vertical" spacing="none" className="mx-1 h-4 self-auto" />
        ) : (
          <Button key={title} variant="tool" size="tool" title={title} aria-label={title} aria-pressed={!!active} disabled={disabled} onMouseDown={(e) => e.preventDefault()} onClick={run} icon={<Icon className="h-3.5 w-3.5" />} />
        ),
      )}
    </Box>
  );
}

function LinkModal({ editor, onClose }: { editor: Editor; onClose: () => void }) {
  const [href, setHref] = useState(() => editor.getAttributes("link").href ?? "");
  const safe = /^(https?:|mailto:|\/(?![\/\\])|#)/.test(href.trim());
  const apply = () => {
    const chain = editor.chain().focus().extendMarkRange("link");
    if (!href.trim()) chain.unsetLink().run();
    else if (safe) chain.setLink({ href: href.trim() }).run();
    onClose();
  };
  return (
    <Modal isOpen onClose={onClose} size="md">
      <ModalHeader>Link</ModalHeader>
      <ModalBody>
        <Input label="URL" value={href} onChange={setHref} placeholder="https://… · /page · mailto:…" error={href.trim() && !safe ? "Use http(s)://, mailto:, / or #" : undefined} autoFocus />
      </ModalBody>
      <ModalFooter>
        {editor.isActive("link") && (
          <Button variant="secondary" onClick={() => (editor.chain().focus().extendMarkRange("link").unsetLink().run(), onClose())}>
            Remove link
          </Button>
        )}
        <Button variant="secondary" onClick={onClose}>
          Cancel
        </Button>
        <Button onClick={apply} disabled={!!href.trim() && !safe}>
          Apply
        </Button>
      </ModalFooter>
    </Modal>
  );
}

function ImageModal({ editor, onClose }: { editor: Editor; onClose: () => void }) {
  const { data } = useAsync(() => api.get<any[]>("/system/media"), []);
  const images = (data ?? []).filter((m) => m.mime?.startsWith("image/"));
  const [id, setId] = useState("");
  const [url, setUrl] = useState("");
  const picked = images.find((m) => String(m.id) === id);
  const src = picked ? picked.url : url.trim();
  const ok = !!src && /^(https?:\/\/|\/media\/)/.test(src);
  return (
    <Modal isOpen onClose={onClose} size="lg">
      <ModalHeader>Image</ModalHeader>
      <ModalBody>
        <Box className="flex flex-col gap-4">
          <Select searchable label="From the media library" placeholder="— choose —" value={id} onChange={setId} options={[{ value: "", label: "— choose —" }, ...images.map((m) => ({ value: String(m.id), label: `${m.original_name} · #${m.id}` }))]} />
          {picked && <Picture src={`${apiUrl(picked.url)}?w=480&format=webp`} alt={picked.alt ?? ""} fit="contain" roundness="control" className="max-h-48 border border-border" />}
          {!picked && <Input label="…or an image URL" value={url} onChange={setUrl} placeholder="https://…" />}
        </Box>
      </ModalBody>
      <ModalFooter>
        <Button variant="secondary" onClick={onClose}>
          Cancel
        </Button>
        <Button
          disabled={!ok}
          onClick={() => {
            editor.chain().focus().setImage({ src, alt: picked?.alt ?? picked?.title ?? "" }).run();
            onClose();
          }}
        >
          Insert
        </Button>
      </ModalFooter>
    </Modal>
  );
}
