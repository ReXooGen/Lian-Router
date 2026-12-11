import type { ReactElement } from "react";

const RELEASES_URL = "https://github.com/ReXooGen/Lian-Router/releases";

function releaseLink(value: string | null | undefined): string {
  if (value) {
    try {
      const url = new URL(value);
      if (url.protocol === "https:" && url.hostname === "github.com") return url.href;
    } catch {
      // A malformed metadata link must not become an executable browser URL.
    }
  }
  return RELEASES_URL;
}

/** Release bodies are untrusted plain text, never HTML or rendered Markdown. */
export function ReleaseNotes({ notes, notesUrl }: {
  readonly notes?: string | null;
  readonly notesUrl?: string | null;
}): ReactElement {
  return (
    <section className="update-release-notes" aria-label="Release notes">
      <h3>What changed</h3>
      {notes?.trim() ? (
        <p className="update-release-notes-text" tabIndex={0} aria-label="Release notes text">{notes}</p>
      ) : (
        <p>Release notes are unavailable for this release.</p>
      )}
      <a href={releaseLink(notesUrl)} target="_blank" rel="noopener noreferrer">View release on GitHub</a>
    </section>
  );
}
