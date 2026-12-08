"use client";

import { useEffect, useRef, useState } from "react";
import Modal from "@/components/ui/Modal";
import Button from "@/components/ui/Button";
import { parseCSV } from "@/components/user-management/BulkImportModal";
import { createEMember, createMember } from "@/lib/api";
import { toCSV, downloadCSV } from "@/lib/csv";
import { MEMBER_CSV_HEADERS, MEMBER_CSV_SAMPLE, readMemberRow, type ImportRow } from "@/lib/memberImport";

interface Props {
  isOpen: boolean;
  kind: "Members" | "E-Members";
  onClose: () => void;
  /** called after an import so the list can be reloaded */
  onImported: () => void;
}

/** People are created one request at a time; a few run side by side to keep a large file reasonably quick. */
const PARALLEL = 3;

function downloadRows(rows: ImportRow[], filename: string) {
  const headers = [...Object.keys(rows[0].source), "line", "reason"].map((h) => ({ key: h, label: h }));
  const data: Record<string, string>[] = rows.map((r) => ({ ...r.source, line: String(r.line), reason: r.problem ?? "" }));
  downloadCSV(toCSV(data, headers), filename);
}

export default function MemberImportModal({ isOpen, kind, onClose, onImported }: Props) {
  const [rows, setRows] = useState<ImportRow[]>([]);
  const [fileError, setFileError] = useState("");
  const [running, setRunning] = useState(false);
  const [done, setDone] = useState(0);
  const [created, setCreated] = useState(0);
  const [refused, setRefused] = useState<ImportRow[] | null>(null);
  const stop = useRef(false);

  const ready = rows.filter((r) => r.request);
  const skipped = rows.filter((r) => !r.request);
  const married = ready.filter((r) => r.request?.maritalStatus === "MARRIED").length;

  useEffect(() => {
    if (!running) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [running]);

  const reset = () => {
    setRows([]);
    setFileError("");
    setDone(0);
    setCreated(0);
    setRefused(null);
  };

  const close = () => {
    if (running) return;
    reset();
    onClose();
  };

  const readFile = async (file: File | undefined) => {
    reset();
    if (!file) return;
    const grid = parseCSV((await file.text()).replace(/^﻿/, ""));
    if (grid.length < 2) {
      setFileError("The file has no rows under the header line.");
      return;
    }
    const headers = grid[0].map((h) => h.trim());
    setRows(grid.slice(1).map((cells, i) => readMemberRow(Object.fromEntries(headers.map((h, c) => [h, (cells[c] ?? "").trim()])), i + 2)));
  };

  const run = async () => {
    const create = kind === "Members" ? createMember : createEMember;
    const failures: ImportRow[] = [];
    let next = 0;
    let ok = 0;
    stop.current = false;
    setRunning(true);
    const worker = async () => {
      while (next < ready.length && !stop.current) {
        const row = ready[next++];
        try {
          await create(row.request!);
          setCreated(++ok);
        } catch (e) {
          failures.push({ ...row, problem: e instanceof Error ? e.message : "The server refused this row." });
        }
        setDone((n) => n + 1);
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, worker));
    setRefused(failures.sort((a, b) => a.line - b.line));
    setRunning(false);
    if (ok > 0) onImported();
  };

  const reasons = Object.entries(
    (refused ?? []).reduce<Record<string, number>>((all, r) => ({ ...all, [r.problem ?? ""]: (all[r.problem ?? ""] ?? 0) + 1 }), {}),
  ).sort((a, b) => b[1] - a[1]);

  const note = "text-sm text-[#6B7280] dark:text-slate-400";

  return (
    <Modal isOpen={isOpen} onClose={close} title={`Bulk Import ${kind}`} size="md">
      <div className="space-y-4">
        {refused === null && !running && (
          <>
            <p className={note}>
              Each row needs a first name, last name, phone number, gender, marital status and date of birth. Write the date of birth day first:
              05/03/1990, 5/3 or 5-Mar.
            </p>
            <Button variant="secondary" onClick={() => downloadCSV(toCSV([Object.fromEntries(MEMBER_CSV_HEADERS.map((h, i) => [h, MEMBER_CSV_SAMPLE[i]]))], MEMBER_CSV_HEADERS.map((h) => ({ key: h, label: h }))), `${kind.toLowerCase()}-template.csv`)}>
              Download Template
            </Button>
            <input type="file" accept=".csv,text/csv" aria-label="CSV file" onChange={(e) => void readFile(e.target.files?.[0])}
              className="block w-full cursor-pointer rounded-lg border border-[#E5E7EB] dark:border-slate-700 p-2 text-sm text-[#374151] dark:text-slate-300" />
            {fileError && <p className="text-sm text-red-600">{fileError}</p>}
          </>
        )}

        {rows.length > 0 && refused === null && !running && (
          <div className="space-y-2 rounded-lg border border-[#E5E7EB] dark:border-slate-700 p-3 text-sm text-[#374151] dark:text-slate-300">
            <p><strong>{ready.length}</strong> of {rows.length} rows are ready to import.</p>
            {skipped.length > 0 && (
              <p>
                <strong>{skipped.length}</strong> rows will be left out because something is missing.{" "}
                <button type="button" className="font-semibold underline" onClick={() => downloadRows(skipped, "rows-left-out.csv")}>Download them with the reasons</button>
              </p>
            )}
            {married > 0 && (
              <p className="text-[#B45309]">{married} of the ready rows are married. The server currently refuses a married person without a wedding date, so those may be refused.</p>
            )}
          </div>
        )}

        {running && (
          <div className="space-y-2" role="status">
            <div className="h-2 overflow-hidden rounded-full bg-[#E5E7EB] dark:bg-slate-700">
              <div className="h-full bg-[#000080] dark:bg-indigo-500" style={{ width: `${ready.length ? (done / ready.length) * 100 : 0}%` }} />
            </div>
            <p className={note}>Importing {done} of {ready.length}. {created} added. Keep this page open.</p>
          </div>
        )}

        {refused !== null && (
          <div className="space-y-2 text-sm text-[#374151] dark:text-slate-300">
            <p><strong>{created}</strong> {created === 1 ? "person was" : "people were"} added.</p>
            {refused.length > 0 && (
              <>
                <p><strong>{refused.length}</strong> were refused by the server:</p>
                <ul className="list-inside list-disc">{reasons.slice(0, 5).map(([reason, n]) => <li key={reason}>{reason} ({n})</li>)}</ul>
                <button type="button" className="font-semibold underline" onClick={() => downloadRows(refused, "rows-refused.csv")}>Download the refused rows with the reasons</button>
              </>
            )}
            {done < ready.length && <p className={note}>The import was stopped. Running the same file again adds only the people who are not yet there.</p>}
          </div>
        )}

        <div className="flex justify-end gap-3 pt-2">
          {running ? (
            <Button variant="secondary" onClick={() => { stop.current = true; }}>Stop</Button>
          ) : (
            <>
              <Button variant="secondary" onClick={close}>{refused === null ? "Cancel" : "Close"}</Button>
              {refused === null && (
                <Button variant="primary" onClick={() => void run()} disabled={ready.length === 0}>
                  {ready.length ? `Import ${ready.length}` : "Import"}
                </Button>
              )}
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}
