"use client";

import "katex/dist/katex.min.css";
import { Check, Copy, FileText } from "@phosphor-icons/react";
import { invoke } from "@tauri-apps/api/core";
import {
  isValidElement,
  type MouseEvent,
  memo,
  type ReactNode,
  useEffect,
  useMemo,
  useState,
} from "react";
import ReactMarkdown, { type Components, type ExtraProps } from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";

interface MarkdownTextProps {
  text: string;
  projectFiles?: string[];
  onFileClick?: (path: string) => void;
}

function extractTextContent(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(extractTextContent).join("");
  }
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractTextContent(node.props.children);
  }
  return "";
}

function containsImage(node: ExtraProps["node"]): boolean {
  return (
    node?.children.some(
      (child) => child.type === "element" && (child.tagName === "img" || containsImage(child)),
    ) ?? false
  );
}

function CodeBlock({ language, code }: { language: string; code: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  return (
    <div className="my-2 rounded-lg border border-border bg-sunken/70 overflow-hidden">
      <div className="flex items-center justify-between px-3 py-1.5 border-b border-border bg-subtle/80">
        <span className="text-[11px] font-mono text-muted">{language || "text"}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[11px] text-muted hover:text-foreground hover:bg-panel transition-colors"
          title="Copy code"
        >
          {copied ? (
            <>
              <Check className="size-3 text-success" aria-hidden="true" />
              <span className="text-success">Copied</span>
            </>
          ) : (
            <>
              <Copy className="size-3" aria-hidden="true" />
              <span>Copy</span>
            </>
          )}
        </button>
      </div>
      <pre className="p-3 overflow-x-auto text-[12px] font-mono leading-relaxed text-foreground">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function RemoteMarkdownImage({ url, alt, title }: { url: URL; alt: string; title?: string }) {
  const [image, setImage] = useState<Blob | null>(null);
  const [src, setSrc] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!image) return;
    const localUrl = URL.createObjectURL(image);
    setSrc(localUrl);
    return () => URL.revokeObjectURL(localUrl);
  }, [image]);

  const load = async (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (!event.nativeEvent.isTrusted) return;
    setLoading(true);
    setError(undefined);
    try {
      const token = await invoke<string>("authorize_agent_image", { url: url.href });
      const response = await invoke<ArrayBuffer | number[]>("load_agent_image", { token });
      const bytes = Array.isArray(response) ? Uint8Array.from(response) : new Uint8Array(response);
      const separator = bytes.indexOf(0);
      if (separator < 1) throw new Error("Invalid image response");
      const type = new TextDecoder().decode(bytes.subarray(0, separator));
      setImage(new Blob([bytes.subarray(separator + 1)], { type }));
    } catch (cause) {
      setError(String(cause));
    } finally {
      setLoading(false);
    }
  };

  if (src) {
    return (
      // biome-ignore lint/performance/noImgElement: User-loaded blob URLs require no image optimizer.
      <img
        src={src}
        alt={alt}
        title={title ? `${title} — ${url.href}` : url.href}
        className="max-w-full rounded-md"
        onError={() => {
          setImage(null);
          setSrc(undefined);
          setError("Could not display the image");
        }}
      />
    );
  }

  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <button
        type="button"
        className="btn btn-secondary btn-sm"
        title={url.href}
        onClick={load}
        disabled={loading}
      >
        {loading ? "Loading image…" : `Load image from ${url.hostname}`}
      </button>
      {(alt || error) && <span className="text-xs text-muted">{error || alt}</span>}
    </span>
  );
}

function MarkdownImage({
  src,
  alt = "",
  title,
}: {
  src?: string | Blob;
  alt?: string;
  title?: string;
}) {
  if (typeof src !== "string" || !src) return alt;

  const normalized = src.trim().replace(/[\t\n\r]/g, "");
  if (/^https?:|^[/\\]{2}/i.test(normalized)) {
    try {
      const url = new URL(normalized, "https://tauri.localhost");
      return url.protocol === "https:" ? (
        <RemoteMarkdownImage key={url.href} url={url} alt={alt} title={title} />
      ) : (
        <span title={url.href}>{alt || "Remote images require HTTPS"}</span>
      );
    } catch {
      return alt;
    }
  }

  // biome-ignore lint/performance/noImgElement: Local Markdown images have intrinsic dimensions and require no image optimizer.
  return <img src={src} alt={alt} title={title} className="max-w-full rounded-md" />;
}

const REMARK_PLUGINS = [remarkGfm, remarkMath];
const REHYPE_PLUGINS = [rehypeKatex];

export const MarkdownText = memo(function MarkdownText({
  text,
  projectFiles = [],
  onFileClick,
}: MarkdownTextProps) {
  const fileSet = useMemo(() => new Set(projectFiles), [projectFiles]);

  const components = useMemo<Components>(() => {
    const matchProjectFile = (token: string): string | null => {
      const clean = token.trim().replace(/^`|`$/g, "").replace(/^\.\//, "");
      if (!clean) return null;
      if (fileSet.has(clean)) return clean;
      const withoutLine = clean.replace(/:\d+(?::\d+)?$/, "");
      if (withoutLine !== clean && fileSet.has(withoutLine)) return withoutLine;
      // Match basename if unambiguous or looks like project TeX/Bib file
      if (/\.(tex|bib|cls|sty|md|txt|json|py|rs|ts|tsx)$/i.test(withoutLine)) {
        if (fileSet.size === 0) return withoutLine;
        for (const f of fileSet) {
          if (f === withoutLine || f.endsWith(`/${withoutLine}`)) {
            return f;
          }
        }
      }
      return null;
    };

    return {
      img: MarkdownImage,
      pre({ children }: { children?: ReactNode }) {
        let lang = "text";
        if (isValidElement<{ className?: string }>(children)) {
          const cls = children.props.className ?? "";
          const m = cls.match(/language-([^\s]+)/);
          if (m?.[1]) lang = m[1];
        }
        const code = extractTextContent(children).replace(/\n$/, "");
        return <CodeBlock language={lang} code={code} />;
      },
      code({ className, children, ...rest }: { className?: string; children?: ReactNode }) {
        const isBlock = Boolean(className && /language-/.test(className));
        if (isBlock) {
          return (
            <code className={className} {...rest}>
              {children}
            </code>
          );
        }
        const raw = extractTextContent(children);
        const matchedFile = onFileClick ? matchProjectFile(raw) : null;
        if (matchedFile && onFileClick) {
          return (
            <button
              type="button"
              onClick={() => onFileClick(matchedFile)}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 mx-0.5 rounded-md text-[12px] font-mono bg-accent-soft text-accent hover:brightness-95 transition-all align-baseline"
              title={`Open ${matchedFile}`}
            >
              <FileText className="size-3 shrink-0" aria-hidden="true" />
              <span>{raw}</span>
            </button>
          );
        }
        return (
          <code
            className="px-1.5 py-0.5 rounded-md text-[12px] font-mono bg-sunken text-foreground-strong"
            {...rest}
          >
            {children}
          </code>
        );
      },
      p({ children }: { children?: ReactNode }) {
        return <p className="leading-relaxed">{children}</p>;
      },
      ul({ children }: { children?: ReactNode }) {
        return <ul className="list-disc pl-5 space-y-1">{children}</ul>;
      },
      ol({ children }: { children?: ReactNode }) {
        return <ol className="list-decimal pl-5 space-y-1">{children}</ol>;
      },
      blockquote({ children }: { children?: ReactNode }) {
        return (
          <blockquote className="border-l-2 border-accent pl-3 py-0.5 text-muted italic">
            {children}
          </blockquote>
        );
      },
      table({ children }: { children?: ReactNode }) {
        return (
          <div className="overflow-x-auto my-2 border border-border">
            <table className="w-full text-xs border-collapse">{children}</table>
          </div>
        );
      },
      th({ children }: { children?: ReactNode }) {
        return (
          <th className="text-left px-2.5 py-1.5 border-b border-border bg-surface-secondary font-mono text-[11px] uppercase tracking-wider">
            {children}
          </th>
        );
      },
      td({ children }: { children?: ReactNode }) {
        return <td className="px-2.5 py-1.5 border-b border-border/60">{children}</td>;
      },
      a({ href, children, node }) {
        const hasImage = containsImage(node);
        const link = (
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="text-accent underline underline-offset-2 hover:text-accent-hover"
          >
            {hasImage ? "Open image link" : children}
          </a>
        );
        return hasImage ? (
          <span className="inline-flex flex-wrap items-center gap-2">
            {children}
            {link}
          </span>
        ) : (
          link
        );
      },
    };
  }, [fileSet, onFileClick]);

  return (
    <div className="agent-markdown text-sm leading-relaxed text-foreground break-words space-y-2">
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={REHYPE_PLUGINS}
        components={components}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});
