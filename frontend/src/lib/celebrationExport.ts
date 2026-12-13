import type { CelebrationResponse, UserResponse } from "@/lib/api";

export type ExportFormat = "csv" | "excel" | "pdf" | "word";
export type ExportRow = Record<string, string>;
/** What happened to the pictures, so the page can say when some are missing. */
export interface ExportResult { pictures: number; failed: number }

type Person = { firstName?: string; middleName?: string; lastName?: string };

export function fullName(u?: Person | null) {
  if (!u) return "—";
  return [u.firstName, u.middleName, u.lastName].filter(Boolean).join(" ") || "—";
}

export function monthName(m?: number, style: "short" | "long" = "short") {
  if (!m) return "—";
  return new Date(2000, m - 1, 1).toLocaleDateString("en-US", { month: style });
}

export function fmtDayMonth(day?: number, month?: number, year?: number) {
  if (!day || !month) return "—";
  return `${monthName(month)} ${day}${year ? ` ${year}` : ""}`;
}

export const fmtBirthdayDate = (u: UserResponse) => fmtDayMonth(u.dayOfBirth, u.monthOfBirth, u.yearOfBirth);
export const fmtWeddingDate = (u: UserResponse) => fmtDayMonth(u.dayOfWedding, u.monthOfWedding, u.yearOfWedding);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toDate(s?: any): Date | null {
  if (!s) return null;
  const d = Array.isArray(s) ? new Date(s[0], s[1] - 1, s[2]) : new Date(s as string);
  return isNaN(d.getTime()) ? null : d;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function fmtDate(s?: any): string {
  return toDate(s)?.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" }) ?? "—";
}

/** "John Phillips, December 11, 1998": the name a celebrant's picture is saved under. */
export function pictureName(name: string, day?: number, month?: number, year?: number) {
  const date = day && month ? `${monthName(month, "long")} ${day}${year ? `, ${year}` : ""}` : "";
  // characters that no file system accepts are dropped; everything else is kept as written
  return [name, date].filter(Boolean).join(", ").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "").replace(/\s+/g, " ").trim() || "Celebrant";
}

export function buildBirthdayRows(users: UserResponse[]): ExportRow[] {
  return users.map((u) => ({
    "Full Name": fullName(u),
    "Date of Birth": fmtBirthdayDate(u),
    "Phone Number": u.phoneNumber ?? "—",
    "Email Address": u.email ?? "—",
    "_photoUrl": u.profilePictureUrl ?? "",
    "_pictureName": pictureName(fullName(u), u.dayOfBirth, u.monthOfBirth, u.yearOfBirth),
  }));
}

export function buildAnniversaryRows(users: UserResponse[]): ExportRow[] {
  return users.map((u) => {
    const couple = fullName(u) + (u.spouse ? ` & ${fullName(u.spouse)}` : "");
    return {
      "Full Name": couple,
      "Wedding Anniversary Date": fmtWeddingDate(u),
      "Phone Number": u.phoneNumber ?? "—",
      "Email Address": u.email ?? "—",
      "_photoUrl": u.couplePictureUrl ?? u.profilePictureUrl ?? "",
      "_pictureName": pictureName(couple, u.dayOfWedding, u.monthOfWedding, u.yearOfWedding),
    };
  });
}

export function buildThanksgivingRows(celebrations: CelebrationResponse[]): ExportRow[] {
  return celebrations.map((c) => {
    const r = c.requester;
    const given = toDate(c.date);
    return {
      "Full Name": fullName(r),
      "Thanksgiving Date": fmtDate(c.date),
      "Celebration Type": (c.celebrationType ?? "—").replace(/_/g, " "),
      "Notes": c.notes ?? "—",
      "_photoUrl": r?.profilePictureUrl ?? "",
      // the date of birth when it is known, otherwise the thanksgiving date
      "_pictureName": r?.dayOfBirth && r.monthOfBirth
        ? pictureName(fullName(r), r.dayOfBirth, r.monthOfBirth, r.yearOfBirth)
        : pictureName(fullName(r), given?.getDate(), given ? given.getMonth() + 1 : undefined, given?.getFullYear()),
    };
  });
}

type Photo = { name: string; buffer: ArrayBuffer; ext: string };

/** Pictures are saved as PNG; a format the browser cannot decode is kept as it came. */
async function asPng(blob: Blob): Promise<{ buffer: ArrayBuffer; ext: string }> {
  const original = { buffer: await blob.arrayBuffer(), ext: blob.type.split("/")[1]?.replace("jpeg", "jpg") || "jpg" };
  if (blob.type === "image/png") return original;
  try {
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext("2d")!.drawImage(bitmap, 0, 0);
    bitmap.close();
    const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    return png ? { buffer: await png.arrayBuffer(), ext: "png" } : original;
  } catch {
    return original;
  }
}

async function fetchPicture(url: string) {
  try {
    // The picture storage sends no CORS headers, so the browser reads pictures through this app's own proxy.
    const response = await fetch(`/.netlify/functions/image-proxy?url=${encodeURIComponent(url)}`);
    if (!response.ok) return null;
    const blob = await response.blob();
    return blob.type.startsWith("image/") ? await asPng(blob) : null;
  } catch {
    return null;
  }
}

const AT_ONCE = 4;

/** Fetches every row's picture, a few at a time, and gives people with the same name and date separate files. */
async function collectPhotos(rows: ExportRow[]): Promise<{ photos: Photo[]; failed: number }> {
  const wanted = rows.filter((r) => r["_photoUrl"]);
  const photos: Photo[] = [];
  const used = new Map<string, number>();
  let failed = 0;
  for (let start = 0; start < wanted.length; start += AT_ONCE) {
    const batch = wanted.slice(start, start + AT_ONCE);
    const results = await Promise.all(batch.map((r) => fetchPicture(r["_photoUrl"])));
    results.forEach((picture, i) => {
      if (!picture) { failed += 1; return; }
      const base = batch[i]["_pictureName"];
      const count = (used.get(base.toLowerCase()) ?? 0) + 1;
      used.set(base.toLowerCase(), count);
      photos.push({ name: count > 1 ? `${base} (${count})` : base, ...picture });
    });
  }
  return { photos, failed };
}

function save(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

/** The document and a "photos" folder in one ZIP file. */
async function downloadAsZip(docBlob: Blob, docFilename: string, photos: Photo[]) {
  const JSZip = (await import("jszip")).default;
  const zip = new JSZip();
  zip.file(docFilename, docBlob);
  const folder = zip.folder("photos")!;
  for (const p of photos) folder.file(`${p.name}.${p.ext}`, p.buffer);
  save(await zip.generateAsync({ type: "blob" }), `${docFilename.replace(/\.[^.]+$/, "")}.zip`);
}

export async function exportCelebrants(format: ExportFormat, rows: ExportRow[], filename: string): Promise<ExportResult> {
  if (rows.length === 0) return { pictures: 0, failed: 0 };
  const { photos, failed } = await collectPhotos(rows);
  const finish = async (doc: Blob, extension: string) => {
    if (photos.length > 0) await downloadAsZip(doc, `${filename}.${extension}`, photos);
    else save(doc, `${filename}.${extension}`);
    return { pictures: photos.length, failed };
  };

  const columns = Object.keys(rows[0]).filter((k) => !k.startsWith("_"));

  // ── CSV ──────────────────────────────────────────────────────────────────
  if (format === "csv") {
    const escape = (v: string) => `"${String(v).replace(/"/g, '""')}"`;
    const header = columns.map(escape).join(",");
    const body = rows
      .map((r) => columns.map((c) => escape(r[c] ?? "")).join(","))
      .join("\n");
    return finish(new Blob([`${header}\n${body}`], { type: "text/csv;charset=utf-8;" }), "csv");
  }

  // ── Excel ────────────────────────────────────────────────────────────────
  if (format === "excel") {
    const { utils, write } = await import("xlsx");
    const ws = utils.json_to_sheet(
      rows.map((r) =>
        columns.reduce<Record<string, string>>((acc, c) => { acc[c] = r[c] ?? ""; return acc; }, {})
      ),
      { header: columns }
    );
    const wb = utils.book_new();
    utils.book_append_sheet(wb, ws, "Celebrants");
    const xlsxBuf = write(wb, { bookType: "xlsx", type: "array" }) as ArrayBuffer;
    return finish(new Blob([xlsxBuf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }), "xlsx");
  }

  // ── PDF ──────────────────────────────────────────────────────────────────
  if (format === "pdf") {
    const { default: jsPDF } = await import("jspdf");
    const autoTable = (await import("jspdf-autotable")).default;
    const doc = new jsPDF({ orientation: "landscape" });

    doc.setFontSize(16);
    doc.setTextColor(0, 0, 128);
    doc.text(filename.replace(/_/g, " "), 14, 16);
    doc.setTextColor(0, 0, 0);

    autoTable(doc, {
      startY: 24,
      head: [columns],
      body: rows.map((r) => columns.map((c) => r[c] ?? "")),
      styles: { fontSize: 10, cellPadding: 4, valign: "middle" },
      headStyles: { fillColor: [0, 0, 128], textColor: 255, fontStyle: "bold", fontSize: 11 },
      rowPageBreak: "avoid",
    });

    return finish(doc.output("blob"), "pdf");
  }

  // ── Word ─────────────────────────────────────────────────────────────────
  if (format === "word") {
    const {
      Document, Packer, Paragraph, Table, TableRow, TableCell,
      TextRun, WidthType, AlignmentType, BorderStyle,
    } = await import("docx");

    const borderStyle = { style: BorderStyle.SINGLE, size: 4, color: "E5E7EB" };
    const tableBorders = {
      top: borderStyle, bottom: borderStyle,
      left: borderStyle, right: borderStyle,
      insideHorizontal: borderStyle, insideVertical: borderStyle,
    };

    const headerCells = columns.map(
      (col) =>
        new TableCell({
          shading: { fill: "000080" },
          children: [
            new Paragraph({
              children: [new TextRun({ text: col, bold: true, color: "FFFFFF", size: 18 })],
            }),
          ],
        })
    );

    const dataRows = rows.map((r) => {
      const cells = columns.map((c) =>
        new TableCell({
          children: [
            new Paragraph({
              children: [new TextRun({ text: r[c] ?? "—", size: 18 })],
            }),
          ],
        })
      );
      return new TableRow({ children: cells });
    });

    const table = new Table({
      width: { size: 100, type: WidthType.PERCENTAGE },
      borders: tableBorders,
      rows: [new TableRow({ children: headerCells, tableHeader: true }), ...dataRows],
    });

    const wordDoc = new Document({
      sections: [
        {
          children: [
            new Paragraph({
              children: [
                new TextRun({ text: filename.replace(/_/g, " "), bold: true, size: 32, color: "000080" }),
              ],
              alignment: AlignmentType.CENTER,
              spacing: { after: 300 },
            }),
            table,
          ],
        },
      ],
    });

    return finish(await Packer.toBlob(wordDoc), "docx");
  }

  return { pictures: 0, failed };
}
