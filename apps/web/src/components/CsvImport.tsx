import { FileSpreadsheet } from "lucide-react";
import { useId, useMemo, useRef, useState } from "react";
import { CSV_FIELD_LABEL, CSV_FIELDS, type CsvField, type CsvMapping, csvToState, guessMapping, parseCsv } from "../lib/csvImport";
import { mergeStates, STATUS_LABEL, type Status, type UserState } from "../lib/userState";
import { Button } from "./primitives";
import { Card, Select } from "./ui";

/** Biggest file read: a tracker's export is a few hundred KB at most. */
const MAX_BYTES = 5 * 1024 * 1024;
const ORDER: Status[] = ["saved", "applied", "interviewing", "offer", "rejected"];

/**
 * Settings › Data: bring jobs over from another tracker's CSV export (Huntr, Teal, Simplify) or any
 * spreadsheet. Read in the browser; columns are guessed and can be changed; jobs are merged in.
 */
export function CsvImport({ user, onImport }: { user: UserState; onImport: (s: UserState) => void }) {
  const uid = useId();
  const fileRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<{ name: string; rows: string[][] } | null>(null);
  const [mapping, setMapping] = useState<CsvMapping | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const preview = useMemo(() => (file && mapping ? csvToState(file.rows, mapping) : null), [file, mapping]);
  const count = preview ? Object.keys(preview.state).length : 0;

  const pick = async (f: File | undefined) => {
    if (fileRef.current) fileRef.current.value = "";
    if (!f) return;
    setMsg(null);
    if (f.size > MAX_BYTES) return setMsg({ ok: false, text: "That file is too big for a job list. Pick the CSV export of your jobs." });
    const rows = parseCsv(await f.text());
    if (rows.length < 2) return setMsg({ ok: false, text: "That file has no rows under its header. Pick the CSV export of your jobs." });
    setFile({ name: f.name, rows });
    setMapping(guessMapping(rows[0]!));
  };
  const reset = () => {
    setFile(null);
    setMapping(null);
  };
  const run = () => {
    if (!preview || !count) return;
    onImport(mergeStates(user, preview.state));
    setMsg({ ok: true, text: `Imported ${count} job${count === 1 ? "" : "s"} into your Pipeline. Importing the same file again updates them instead of adding them twice.` });
    reset();
  };
  const summary = preview
    ? ORDER.filter((s) => preview.counts[s])
        .map((s) => `${preview.counts[s]} ${STATUS_LABEL[s]}`)
        .join(" · ")
    : "";

  return (
    <Card id="settings-csv-import" className="scroll-mt-32 p-5 sm:p-6 md:scroll-mt-20">
      <h3 className="type-body font-semibold">Bring your jobs from another tracker</h3>
      <p className="mt-0.5 type-small text-muted">
        Export a CSV from Huntr, Teal, Simplify or any spreadsheet, then pick it here. It's read on this computer. From Huntr's download, pick the jobs CSV inside the ZIP.
      </p>
      {!file && (
        <div className="mt-3">
          <Button onClick={() => fileRef.current?.click()}>
            <FileSpreadsheet className="size-4" /> Pick a CSV file
          </Button>
          <input ref={fileRef} type="file" accept=".csv,text/csv" className="hidden" onChange={(e) => void pick(e.target.files?.[0])} />
        </div>
      )}
      {file && mapping && (
        <div className="mt-3 grid gap-3">
          <p className="type-small">
            <span className="font-semibold">{file.name}</span> <span className="text-muted">· {file.rows.length - 1} rows</span>
          </p>
          <div className="grid gap-2 sm:grid-cols-3">
            {CSV_FIELDS.map((f: CsvField) => (
              <label key={f} htmlFor={`${uid}-${f}`} className="grid gap-1 type-meta text-muted">
                {CSV_FIELD_LABEL[f]}
                <Select id={`${uid}-${f}`} value={String(mapping[f])} onChange={(e) => setMapping({ ...mapping, [f]: Number(e.target.value) })}>
                  <option value="-1">Not in this file</option>
                  {file.rows[0]!.map((h, i) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: a column is its position; two may share a name
                    <option key={i} value={i}>
                      {h.trim() || `Column ${i + 1}`}
                    </option>
                  ))}
                </Select>
              </label>
            ))}
          </div>
          <div role="status" className="rounded-md border border-line p-3 type-small">
            {count ? (
              <p>
                <span className="font-semibold">
                  {count} job{count === 1 ? "" : "s"} ready to import.
                </span>{" "}
                {preview?.skipped ? `${preview.skipped} row${preview.skipped === 1 ? "" : "s"} skipped (no title or company).` : ""}
              </p>
            ) : (
              <p className="text-warning-text">No jobs to import yet: pick the columns with the job title and company.</p>
            )}
            {summary && <p className="text-muted">{summary}</p>}
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="quiet" onClick={reset}>
              Cancel
            </Button>
            <Button variant="primary" onClick={run} disabled={!count}>
              Import {count} job{count === 1 ? "" : "s"}
            </Button>
          </div>
        </div>
      )}
      {msg && (
        <p role={msg.ok ? "status" : "alert"} className={`mt-2 type-small ${msg.ok ? "text-success-text" : "text-danger-text"}`}>
          {msg.text}
        </p>
      )}
    </Card>
  );
}
