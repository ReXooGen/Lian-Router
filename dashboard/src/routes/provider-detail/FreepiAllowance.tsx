import { useState } from "react";
import { Button } from "../../components/ui/button";

interface Snapshot { left: number; cap: number; savedAt: number }

function valid(left: number, cap: number) {
  return Number.isSafeInteger(left) && Number.isSafeInteger(cap) && left >= 0 && cap > 0 && left <= cap;
}

/** Only take named, whole credit counts from the visible usage summary. */
export function parseAllowance(text: string) {
  if (text.length > 16_384) return null;
  const summary = /(?:^|\s)([\d,]+)\s*(?:of|\/)\s*([\d,]+)\s+credits?\s+(?:left|remaining)\b/i.exec(text);
  const leftText = summary?.[1] ?? /\bleft\s*:?\s*([\d,]+)(?=\s|$)/i.exec(text)?.[1];
  const capText = summary?.[2] ?? /\bdaily cap\s*:?\s*([\d,]+)(?=\s|$)/i.exec(text)?.[1];
  const integer = (value?: string) => value && /^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(value)
    ? Number(value.replaceAll(",", "")) : NaN;
  const usedText = /\bused today\s*:?\s*([\d,]+)(?=\s|$)/i.exec(text)?.[1];
  const cap = integer(capText);
  const used = integer(usedText);
  const left = leftText === undefined ? cap - used : integer(leftText);
  if (usedText !== undefined && (!Number.isSafeInteger(used) || left !== cap - used)) return null;
  return valid(left, cap) ? { left, cap } : null;
}

function readSnapshot(key: string): Snapshot | null {
  try {
    const { left, cap, savedAt } = JSON.parse(localStorage.getItem(key) ?? "{}");
    return valid(left, cap) && Number.isSafeInteger(savedAt) && savedAt > 0 && savedAt <= Date.now()
      ? { left, cap, savedAt } : null;
  } catch {
    return null;
  }
}

export function FreepiAllowance({ accountId }: { accountId: string }) {
  const key = `freepi:allowance:${accountId}`;
  const [snapshot, setSnapshot] = useState(() => readSnapshot(key));
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState("");
  function save(next: Snapshot | null) {
    try {
      if (next) localStorage.setItem(key, JSON.stringify(next));
      else localStorage.removeItem(key);
      setSnapshot(next);
      setError("");
      setEditing(false);
    } catch {
      setError("Browser storage is unavailable. Check your site permissions.");
    }
  }
  return <div className="fp-allowance">
    <div className="fp-line">
      <div aria-live="polite">
        <strong>{snapshot ? "Daily allowance" : "Daily allowance unavailable"}</strong>{" "}
        {snapshot ? <>
          <span>{snapshot.left.toLocaleString()} of {snapshot.cap.toLocaleString()} credits left
            {" · "}{(snapshot.cap - snapshot.left).toLocaleString()} used</span>
          <progress aria-label="Credits left" max={snapshot.cap} value={snapshot.left} />
          <div>Manual snapshot, not live · <time dateTime={new Date(snapshot.savedAt).toISOString()}>{new Date(snapshot.savedAt).toLocaleString()}</time></div>
        </> : <>
          <span>No local snapshot</span>
          <div>Manual snapshot only. <a href="https://freepi.ai/docs/models-and-limits" target="_blank"
            rel="noopener noreferrer">Check /usage in the Freepi CLI</a></div>
        </>}
      </div>
      <div className="fp-actions">
        {snapshot && <Button size="sm" variant="ghost" onClick={() => save(null)}>Clear</Button>}
        <Button size="sm" aria-expanded={editing} onClick={() => { setEditing(!editing); setError(""); }}>
          {editing ? "Cancel" : snapshot ? "Update snapshot" : "Add snapshot"}
        </Button>
      </div>
    </div>
    {editing && <form onSubmit={(event) => {
      event.preventDefault();
      const field = event.currentTarget.elements.namedItem("usage") as HTMLTextAreaElement;
      const counts = parseAllowance(field.value);
      field.value = "";
      if (!counts) return setError("Copy the daily cap and credits left or used today from Freepi usage.");
      save({ ...counts, savedAt: Date.now() });
    }}>
      <label>Paste the visible allowance text from Freepi usage. Only the two numbers and save time stay in this browser.
        <textarea name="usage" rows={2} maxLength={16384} autoComplete="off" spellCheck={false} required placeholder="1,250 of 4,000 credits left today" />
      </label>
      <Button size="sm" variant="primary" type="submit">Save snapshot</Button>
    </form>}
    {error && <div role="alert">{error}</div>}
  </div>;
}
