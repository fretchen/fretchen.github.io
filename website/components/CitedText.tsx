import React, { useEffect, useState } from "react";
import { css } from "../styled-system/css";
import { Modal } from "./Modal";
import { isHttpUrl } from "../utils/urlUtils";
import { splitCitations, type CitableEntity } from "../utils/citations";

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

/** Superscript variant for short texts (e.g. tweet previews): a small [n] marker. */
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
  /** The agent-written narrative (plain text with inline citations). */
  text: string;
  /** Lookup map from buildCitationIndex over the full catalog. */
  index: Map<string, T>;
  /** Renders the cited entity inside the overlay (e.g. a finding card). */
  renderEntity: (entity: T) => React.ReactNode;
  /** "chip" shows the id/label inline (digests); "sup" renders a numbered [n] marker (short texts). */
  variant?: "chip" | "sup";
}

/**
 * Renders a narrative with clickable citations: each citation is a button opening the shared
 * Modal with the cited entity (renderEntity) plus a link to the primary source (the entity's
 * url, gated by isHttpUrl). Unresolvable tokens stay plain text, so old artifacts without
 * citations render unchanged. The wrapper keeps whiteSpace: pre-line (set by the caller), so
 * line breaks in the narrative survive.
 */
export function CitedText<T extends CitableEntity>({ text, index, renderEntity, variant = "chip" }: CitedTextProps<T>) {
  const segments = splitCitations(text, index);
  const [open, setOpen] = useState<T | null>(null);
  // KISS focus handling: the shared Modal has ESC + click-outside but no focus trap — move
  // focus to its close button on open so keyboard users land inside the dialog.
  useEffect(() => {
    if (open) {
      const close = document.querySelector('[role="dialog"] button');
      if (close instanceof HTMLElement) close.focus();
    }
  }, [open]);
  return (
    <>
      {segments.map((s, i) => {
        if (s.type === "text") return <React.Fragment key={i}>{s.text}</React.Fragment>;
        if (s.type === "link") {
          return isHttpUrl(s.url) ? (
            <a key={i} href={s.url} target="_blank" rel="noopener noreferrer">
              {s.text}
            </a>
          ) : (
            <React.Fragment key={i}>{`[${s.text}](${s.url})`}</React.Fragment>
          );
        }
        return (
          <button
            key={i}
            type="button"
            className={variant === "sup" ? citeSup : citeChip}
            onClick={() => setOpen(s.entity)}
            title="Show the finding in the catalog"
          >
            {variant === "sup" ? `[${s.n}]` : s.label}
          </button>
        );
      })}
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
