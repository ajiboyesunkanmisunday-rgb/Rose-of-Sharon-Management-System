import { getEventFirstTimers, getNotes, type EventFirstTimer, type NoteResponse } from "@/lib/api";
import { fmtDate, monthName, save } from "@/lib/celebrationExport";

export type FirstTimerFormat = "excel" | "pdf";

export interface FirstTimerExportResult {
  count: number;
  /** what the file is missing, ready to show; empty when nothing is missing */
  warnings: string[];
}

type Row = Record<string, string>;

const NOTES_PAGE = 50;
const AT_ONCE = 6;
const NOT_LOADED = "Could not be loaded";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function allNotes(userId: string): Promise<NoteResponse[]> {
  const notes: NoteResponse[] = [];
  for (let page = 0; ; page += 1) {
    const batch = await getNotes(userId, page, NOTES_PAGE);
    notes.push(...batch);
    if (batch.length < NOTES_PAGE) return notes;
  }
}

/** The server now and then fails on a single request, so a person's logs are asked for up to three times. */
async function logsFor(userId: string): Promise<NoteResponse[] | null> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await allNotes(userId);
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  return null;
}

const kind = (n: NoteResponse) => {
  const category = (n.noteCategory ?? n.type ?? n.otherNoteCategory ?? "").toUpperCase();
  return category.includes("CALL") ? "call" : category.includes("VISIT") ? "visit" : "other";
};

function noteLine(n: NoteResponse) {
  const by = typeof n.createdBy === "object" ? [n.createdBy?.firstName, n.createdBy?.lastName].filter(Boolean).join(" ") : "";
  const date = n.createdOn ? fmtDate(n.createdOn) : "";
  const heading = [date, n.officerName || by].filter(Boolean).join(", ");
  return heading ? `${heading}: ${n.content ?? ""}` : (n.content ?? "");
}

const dayMonth = (day?: number, month?: number, year?: number) =>
  day && month ? [`${day} ${monthName(month, "long")}`, year].filter(Boolean).join(" ") : "";

// the server sends null, not a missing field, for a person with no spouse or follow-up officer
const nameOf = (person?: string | { firstName?: string; lastName?: string } | null) => {
  if (!person) return "";
  return typeof person === "string" ? person : [person.firstName, person.lastName].filter(Boolean).join(" ");
};

const words = (value?: string) => (value ? value.charAt(0) + value.slice(1).toLowerCase().replace(/_/g, " ") : "");

function toRow(p: EventFirstTimer, notes: NoteResponse[] | null, serial: number): Row {
  const logs = (wanted: string) => (notes ? notes.filter((n) => kind(n) === wanted).map(noteLine).join("\n") : NOT_LOADED);
  const logged = new Set((notes ?? []).map((n) => n.content?.trim()));
  const written = (p.notes ?? []).filter((text) => !logged.has(text.trim()));
  const otherLogs = (notes ?? []).filter((n) => kind(n) === "other").map(noteLine);
  const code = (p.countryCode ?? "").replace("+", "");
  const followUp = nameOf(p.assignedFollowUp);
  return {
    "S/N": String(serial),
    "First Name": p.firstName ?? "",
    "Middle Name": p.middleName ?? "",
    "Last Name": p.lastName ?? "",
    "Phone": p.phoneNumber ? (code ? `+${code} ${p.phoneNumber}` : p.phoneNumber) : "",
    "Email": p.email ?? "",
    "Sex": words(p.sex),
    "Marital Status": words(p.maritalStatus),
    "Date of Birth": dayMonth(p.dayOfBirth, p.monthOfBirth, p.yearOfBirth),
    "Wedding Anniversary": dayMonth(p.dayOfWedding, p.monthOfWedding, p.yearOfWedding),
    "Spouse": nameOf(p.spouse),
    "Street": p.street ?? "",
    "City": p.city ?? "",
    "State": p.state ?? "",
    "Country": p.country ?? "",
    "Occupation": p.occupation ?? "",
    "Visiting": p.isVisiting == null ? "" : p.isVisiting ? "Yes" : "No",
    "How They Heard": p.mediumOfInvitation ?? "",
    "Joined Online": p.fromOnline == null ? "" : p.fromOnline ? "Yes" : "No",
    "Service Rating": p.serviceRating ? String(p.serviceRating) : "",
    "Favourite Part of Service": p.favouritePartOfService ?? "",
    "Assigned Follow-up": UUID.test(followUp) ? "Assigned (name not provided)" : followUp,
    "Calls Made": String(p.noOfCalls ?? 0),
    "Visits Made": String(p.noOfVisits ?? 0),
    "Notes": [...written, ...otherLogs].join("\n"),
    "Call Log": logs("call"),
    "Visit Log": logs("visit"),
  };
}

async function excelFile(rows: Row[]) {
  const { utils, write } = await import("xlsx");
  const sheet = utils.json_to_sheet(rows);
  sheet["!cols"] = Object.keys(rows[0]).map((column) => ({
    wch: ["Notes", "Call Log", "Visit Log"].includes(column) ? 60 : column === "S/N" ? 6 : 22,
  }));
  const book = utils.book_new();
  utils.book_append_sheet(book, sheet, "First Timers");
  return new Blob([write(book, { bookType: "xlsx", type: "array" }) as ArrayBuffer], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
}

/** One block for each person: the number of fields is too large for a single wide table. */
async function pdfFile(rows: Row[], title: string) {
  const { default: jsPDF } = await import("jspdf");
  const autoTable = (await import("jspdf-autotable")).default;
  const doc = new jsPDF();
  doc.setFontSize(14);
  doc.setTextColor(0, 0, 128);
  doc.text(doc.splitTextToSize(title, 180), 14, 16);
  let startY = 26;
  for (const row of rows) {
    autoTable(doc, {
      startY,
      head: [[{ content: `${row["S/N"]}. ${[row["First Name"], row["Middle Name"], row["Last Name"]].filter(Boolean).join(" ")}`, colSpan: 2 }]],
      body: Object.entries(row).filter(([label, value]) => label !== "S/N" && value !== ""),
      styles: { fontSize: 9, cellPadding: 2, valign: "top" },
      headStyles: { fillColor: [0, 0, 128], textColor: 255, fontStyle: "bold", fontSize: 11 },
      columnStyles: { 0: { cellWidth: 45, fontStyle: "bold" } },
    });
    startY = (doc as unknown as { lastAutoTable: { finalY: number } }).lastAutoTable.finalY + 8;
  }
  return doc.output("blob");
}

/**
 * Saves every first timer of one event, with their notes, call log and visit log.
 * `onScreen`, the list that came with the event, is used when the server cannot give its first-timer list.
 */
export async function exportEventFirstTimers(
  format: FirstTimerFormat,
  event: { id: string; title: string; date: string },
  onScreen: EventFirstTimer[],
): Promise<FirstTimerExportResult> {
  const warnings: string[] = [];
  let people: EventFirstTimer[];
  try {
    const list = await getEventFirstTimers(event.id);
    people = list.people;
    if (people.length < list.total) warnings.push(`Only ${people.length} of ${list.total} first timers could be loaded.`);
  } catch (error) {
    const status = (error as { status?: number }).status ?? 0;
    // 404: this server has no such list. 500 and above: the list exists but is failing.
    if (status !== 404 && status < 500) throw error;
    people = onScreen;
    if (status >= 500) {
      warnings.push("The server could not give its first-timer list, so the file was made from the event's own list. It has no typed notes, visiting status, how they heard about the church or service feedback. Please report this to the backend team.");
    }
  }
  if (people.length === 0) return { count: 0, warnings };

  const rows: Row[] = [];
  let withoutLogs = 0;
  for (let start = 0; start < people.length; start += AT_ONCE) {
    const batch = people.slice(start, start + AT_ONCE);
    const logs = await Promise.all(batch.map((p) => logsFor(p.id)));
    batch.forEach((p, i) => {
      if (!logs[i]) withoutLogs += 1;
      rows.push(toRow(p, logs[i], start + i + 1));
    });
  }
  if (withoutLogs > 0) warnings.push(`Call and visit logs could not be loaded for ${withoutLogs} of ${rows.length}. Try the export again.`);

  const title = `${event.title} - First Timers${event.date ? ` (${fmtDate(event.date)})` : ""}`;
  const name = `${event.title}_first_timers`.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "").replace(/\s+/g, "_");
  if (format === "excel") save(await excelFile(rows), `${name}.xlsx`);
  else save(await pdfFile(rows, title), `${name}.pdf`);
  return { count: rows.length, warnings };
}
