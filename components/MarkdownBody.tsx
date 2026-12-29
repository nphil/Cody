"use client";

import { Children, cloneElement, isValidElement, useMemo, type ComponentProps, type MouseEvent, type ReactElement, type ReactNode } from "react";
import ReactMarkdown, { type Components, type ExtraProps } from "react-markdown";
import { useMoreSideways } from "@/hooks/useMoreSideways";
import { resolveLocalFileHref } from "@/lib/file-links";
import { encodeFilePathForApi } from "@/lib/file-paths";
import { normalizeDisplayMath, useMarkdownPlugins } from "../lib/markdown";
import { markdownCodeRenderer } from "./MarkdownCode";
import { ClickableImage } from "./ImageLightbox";

interface MarkdownBodyProps {
  children: string;
  className?: string;
  isStreaming?: boolean;
  cwd?: string;
  onOpenFile?: (filePath: string) => void;
}

type Element = NonNullable<ExtraProps["node"]>;

function cellText(node: Element["children"][number]): string {
  if (node.type === "text") return node.value;
  if (node.type !== "element") return "";
  return node.tagName === "br" ? " " : node.children.map(cellText).join("");
}

/** A column is as wide as its text, but this many characters are enough for a line. */
const CELL_LINE = 18;
/** Words up to this long never break; paths and hashes may. */
const CELL_WORD = 24;
/** A first column up to this wide leaves room beside it on a phone, so it stays in place while the others scroll. */
const ROW_NAME = 16;

/**
 * The least width of a table cell, in characters. The chat's text may break
 * inside words, so a table that does not fit would be squeezed to one letter
 * per line; with this it scrolls sideways instead.
 */
function cellCharacters(node: Element | undefined): number {
  const text = node?.children.map(cellText).join("").trim();
  if (!text) return 0;
  const longestWord = text.split(/\s+/).reduce((longest, word) => Math.max(longest, word.length), 0);
  return Math.max(Math.min(text.length, CELL_LINE), Math.min(longestWord + 1, CELL_WORD));
}

function cellMinWidth(node: Element | undefined): string | undefined {
  const characters = cellCharacters(node);
  return characters > 0 ? `calc(${characters}ch + 20px)` : undefined;
}

function hasRowNames(node: Element | undefined): boolean {
  const elements = (parent: Element | undefined) => (parent?.children ?? []).filter((child): child is Element => child.type === "element");
  return elements(node).flatMap(elements).every((row) => cellCharacters(elements(row)[0]) <= ROW_NAME);
}

function MarkdownTable({ rowNames, children }: { rowNames: boolean; children?: ReactNode }) {
  const wrap = useMoreSideways<HTMLDivElement>();
  return (
    <div ref={wrap} className={rowNames ? "markdown-table-wrap markdown-table-names" : "markdown-table-wrap"}>
      <table>{children}</table>
    </div>
  );
}

export function MarkdownBody({ children, className, isStreaming, cwd, onOpenFile }: MarkdownBodyProps) {
  const normalizedMarkdown = useMemo(() => normalizeDisplayMath(children), [children]);
  const { remarkPlugins, rehypePlugins } = useMarkdownPlugins(normalizedMarkdown);

  // Rebuilt only when its captured props change, not on every render.
  const components = useMemo<Components>(() => {
    const imgComponent = ({ src, alt, ...imgProps }: ComponentProps<"img"> & { node?: unknown }) => {
      // `node` is react-markdown metadata, not a DOM attribute.
      delete (imgProps as { node?: unknown }).node;
      const filePath = typeof src === "string" ? resolveLocalFileHref(src, cwd) : null;
      const imageSrc = filePath
        ? `/api/files/${encodeFilePathForApi(filePath)}?type=read`
        : src;
      // Dynamic local paths are served directly by the file API.
      return <ClickableImage src={imageSrc} alt={alt ?? ""} loading="lazy" {...imgProps} />;
    };

    /**
     * Split link children into linked text and previewable images. Images may
     * sit directly or wrapped in formatting (`[**![img](x)**](url)`); a
     * <button> can never nest inside an <a>, so image content is extracted
     * while text (with its formatting) stays linked.
     */
    const isElementWithChildren = (value: unknown): value is ReactElement<{ children?: ReactNode }> => isValidElement(value);
    const partitionLinkContent = (node: ReactNode): { textParts: ReactNode[]; imageParts: ReactNode[] } => {
      const textParts: ReactNode[] = [];
      const imageParts: ReactNode[] = [];
      for (const child of Children.toArray(node)) {
        if (!isElementWithChildren(child)) {
          textParts.push(child);
          continue;
        }
        if (child.type === imgComponent) {
          imageParts.push(child);
          continue;
        }
        const sub = partitionLinkContent(child.props.children);
        if (sub.imageParts.length === 0) {
          textParts.push(child);
        } else if (sub.textParts.length === 0) {
          // Formatting wrapper containing only images moves to the previews.
          imageParts.push(child);
        } else {
          // Mixed wrapper: keep the wrapper with its text, extract the images.
          textParts.push(cloneElement(child, undefined, sub.textParts));
          imageParts.push(...sub.imageParts);
        }
      }
      return { textParts, imageParts };
    };
    /** True when any text part carries non-whitespace content. */
    const hasMeaningfulText = (parts: ReactNode[]): boolean =>
      parts.some((part) => {
        if (typeof part === "string") return part.trim().length > 0;
        if (typeof part === "number") return true;
        if (isElementWithChildren(part)) return hasMeaningfulText(Children.toArray(part.props.children));
        return false;
      });

    return {
      code: markdownCodeRenderer({ isStreaming, inlineClassName: "markdown-inline-code" }),
      pre({ children }) {
        return <>{children}</>;
      },
      a({ href, children, ...props }) {
        // `node` is react-markdown metadata, not a DOM attribute.
        delete props.node;
        const { textParts, imageParts } = partitionLinkContent(children);
        // A <button> cannot nest inside an <a>. Pure image links (direct or
        // wrapped in formatting, possibly with surrounding whitespace) render
        // only the previews — the lightbox supersedes the link. Mixed links
        // keep their text linked and render image previews beside the anchor.
        if (imageParts.length > 0 && !hasMeaningfulText(textParts)) {
          return <>{children}</>;
        }
        const filePath = onOpenFile ? resolveLocalFileHref(href, cwd) : null;
        const openFile = onOpenFile;
        if (filePath && openFile) {
          const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
            if (event.defaultPrevented || event.button !== 0) return;
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            const target = event.currentTarget.getAttribute("target");
            if (target && target !== "_self") return;
            event.preventDefault();
            openFile(filePath);
          };
          const anchor = <a href={href} {...props} onClick={handleClick}>{textParts}</a>;
          return imageParts.length > 0 ? <>{anchor}{imageParts}</> : anchor;
        }

        const anchor = (
          <a href={href} {...props} target="_blank" rel="noopener noreferrer">
            {textParts}
          </a>
        );
        return imageParts.length > 0 ? <>{anchor}{imageParts}</> : anchor;
      },
      img: imgComponent,
      table({ node, children }) {
        return <MarkdownTable rowNames={hasRowNames(node)}>{children}</MarkdownTable>;
      },
      th({ node, children, style }) {
        return <th style={{ ...style, minWidth: cellMinWidth(node) }}>{children}</th>;
      },
      td({ node, children, style }) {
        return <td style={{ ...style, minWidth: cellMinWidth(node) }}>{children}</td>;
      },
    };
  }, [isStreaming, cwd, onOpenFile]);

  // Held by identity so a re-render that changed nothing the parse depends on
  // skips the whole markdown subtree instead of re-parsing and re-reconciling it.
  const parsed = useMemo(() => (
    <ReactMarkdown
      remarkPlugins={remarkPlugins}
      rehypePlugins={rehypePlugins}
      components={components}
    >
      {normalizedMarkdown}
    </ReactMarkdown>
  ), [remarkPlugins, rehypePlugins, components, normalizedMarkdown]);

  return (
    <div className={["markdown-body", className].filter(Boolean).join(" ")}>
      {parsed}
    </div>
  );
}
