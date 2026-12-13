import React, { useEffect, useMemo, useState } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { css } from "../styled-system/css";
import { Modal } from "./Modal";
import { isHttpUrl } from "../utils/urlUtils";
import { linkifyCitations, normalizeUrlKey, type CitableEntity } from "../utils/citations";

// ===== Styles =====
// Panda resolves css({}) statically: token names at the call site, no JS variables (panda skill).

/** Inline citation chip — same look as the page's vendor chip, but a <button>. */
const citeChip = css({
  paddingX: "sm",
  paddingY: "xs",
  marginX: "xs",
  borderRadius: "sm",
  backgroundColor: "surface",
  border: "1px solid token(colors.brand)",
  color: "brand",
  fontSize: "xs",
  fontWeight: "semibold",
  cursor: "pointer",
});

/** Superscript variant for short texts (e.g. tweet previews): a small numbered marker. */
const citeSup = css({
  background: "none",
  border: "none",
  padding: "0",
  marginX: "0",
  color: "brand",
  fontSize: "xs",
  fontWeight: "semibold",
  verticalAlign: "super",
  cursor: "pointer",
});

const sourceLink = css({ marginTop: "sm", fontSize: "sm" });

export interface CitedTextProps<T extends CitableEntity> {
  /** The agent-written narrative (markdown, with inline citations). */
  text: string;
  /** Lookup map from buildCitationIndex over the full catalog. */
  index: Map<string, T>;
  /** Renders the cited entity inside the overlay (e.g. a finding card). */
  renderEntity: (entity: T) => React.ReactNode;
  /** "chip" shows the id/label inline (digests); "sup" renders a numbered marker (short texts). */
  variant?: "chip" | "sup";
}

/**
 * Renders a narrative as markdown (ReactMarkdown + gfm; no rehype-raw, so raw HTML in model
 * output never renders) with its citations as clickable chips: every resolvable citation is
 * rewritten to a `cite:<n>` link by linkifyCitations and rendered as a button opening the
 * shared Modal with the cited entity (renderEntity) plus a link to the primary source
 * (the entity's url, gated by isHttpUrl). Unknown tokens render as ordinary markdown
 * (plain text or external anchor), so old artifacts without citations render unchanged.
 */
export function CitedText<T extends CitableEntity>({ text, index, renderEntity, variant = "chip" }: CitedTextProps<T>) {
  const { md, cites } = useMemo(() => linkifyCitations(text, index, variant === "sup"), [text, index, variant]);
  const [open, setOpen] = useState<T | null>(null);
  // KISS focus handling: the shared Modal has ESC + click-outside but no focus trap — move
  // focus to its close button on open so keyboard users land inside the dialog.
  useEffect(() => {
    if (open) {
      const close = document.querySelector('[role="dialog"] button');
      if (close instanceof HTMLElement) close.focus();
    }
  }, [open]);

  const renderAnchor: Components["a"] = ({ href, children }) => {
    if (href?.startsWith("cite:")) {
      const cite = cites.get(href);
      if (!cite) return <>{children}</>;
      return (
        <button
          type="button"
          className={variant === "sup" ? citeSup : citeChip}
          onClick={() => setOpen(cite.entity)}
          title="Show the finding in the catalog"
        >
          {children}
        </button>
      );
    }
    const entity = href ? index.get(normalizeUrlKey(href)) : undefined;
    if (entity) {
      return (
        <button
          type="button"
          className={variant === "sup" ? citeSup : citeChip}
          onClick={() => setOpen(entity)}
          title="Show the finding in the catalog"
        >
          {children}
        </button>
      );
    }
    // external link: only real web links render as anchors (stored-XSS gate)
    return isHttpUrl(href ?? "") ? (
      <a href={href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    ) : (
      <>{children}</>
    );
  };

  return (
    <>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{ a: renderAnchor }}
        // keep our cite: links intact; everything else goes through the safe default transform
        urlTransform={(url) => (url.startsWith("cite:") ? url : defaultUrlTransform(url))}
      >
        {md}
      </ReactMarkdown>
      {open && (
        <Modal onClose={() => setOpen(null)} title="Finding" lightClose>
          {renderEntity(open)}
          {isHttpUrl(open.url) && (
            <p className={sourceLink}>
              <a href={open.url} target="_blank" rel="noopener noreferrer">
                Open the primary source ↗
              </a>
            </p>
          )}
        </Modal>
      )}
    </>
  );
}
