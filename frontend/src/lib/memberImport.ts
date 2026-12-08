import type { CreateMemberRequest } from "@/lib/api";

/*
 * Turns rows of the members CSV into create requests. Nothing is guessed: a row that lacks something the server
 * requires is reported with the reason instead of being sent.
 */
export const MEMBER_CSV_HEADERS = ["firstName", "middleName", "lastName", "email", "countryCode", "phone", "gender", "dateOfBirth", "maritalStatus"];
export const MEMBER_CSV_SAMPLE = ["Grace", "", "Adewale", "grace.adewale@example.com", "234", "08012345678", "Female", "05/03/1990", "Single"];

const COLUMNS: Record<string, string> = {
  firstname: "firstName", middlename: "middleName", lastname: "lastName", surname: "lastName",
  email: "email", emailaddress: "email", countrycode: "countryCode",
  phone: "phone", phonenumber: "phone", mobile: "phone",
  gender: "gender", sex: "gender",
  dateofbirth: "dateOfBirth", dob: "dateOfBirth", birthday: "dateOfBirth",
  maritalstatus: "maritalStatus",
};

const MARITAL: Record<string, string> = {
  single: "SINGLE", "single parent": "SINGLE", married: "MARRIED", widow: "WIDOWED", widower: "WIDOWED",
  widowed: "WIDOWED", separated: "SEPARATED", divorced: "DIVORCED", engaged: "ENGAGED", remarried: "REMARRIED",
};

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Reads day-first dates: 5/3, 05/03/1990, 5-Mar, 5 March 1990, or 1990-03-05. The year is optional. */
export function parseBirthDate(value: string): { day: number; month: number; year?: number } | null {
  const text = value.trim().toLowerCase();
  let day: number, month: number, year: number | undefined;
  let m = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) {
    [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  } else if ((m = text.match(/^(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{4}))?$/))) {
    [day, month, year] = [Number(m[1]), Number(m[2]), m[3] ? Number(m[3]) : undefined];
  } else if ((m = text.match(/^(\d{1,2})[- ]([a-z]{3,9})(?:[- ](\d{4}))?$/))) {
    [day, month, year] = [Number(m[1]), MONTHS.indexOf(m[2].slice(0, 3)) + 1, m[3] ? Number(m[3]) : undefined];
  } else {
    return null;
  }
  // 2000 is a leap year, so 29 February is accepted when no year is given.
  if (month < 1 || month > 12 || day < 1 || day > new Date(year ?? 2000, month, 0).getDate()) return null;
  if (year !== undefined && (year < 1900 || year > new Date().getFullYear())) return null;
  return { day, month, year };
}

export interface ImportRow {
  /** line number in the file; the header is line 1 */
  line: number;
  source: Record<string, string>;
  request?: CreateMemberRequest;
  problem?: string;
}

export function readMemberRow(source: Record<string, string>, line: number): ImportRow {
  const row: Record<string, string> = {};
  for (const [header, value] of Object.entries(source)) {
    const column = COLUMNS[header.toLowerCase().replace(/[^a-z]/g, "")];
    if (column && !row[column]) row[column] = value.trim();
  }

  const problems: string[] = [];
  if (!row.firstName) problems.push("first name is missing");
  if (!row.lastName) problems.push("last name is missing");

  const countryCode = (row.countryCode ?? "").replace(/\D/g, "").replace(/^0+/, "") || "234";
  let phone = (row.phone ?? "").replace(/\D/g, "");
  if (phone.startsWith(countryCode) && phone.length > 10) phone = phone.slice(countryCode.length);
  phone = phone.replace(/^0+/, "");
  if (phone.length < 7) problems.push("phone number is missing or too short");

  const gender = (row.gender ?? "").toLowerCase();
  const sex = gender === "male" || gender === "m" ? "MALE" : gender === "female" || gender === "f" ? "FEMALE" : "";
  if (!sex) problems.push("gender must be Male or Female");

  const maritalStatus = MARITAL[(row.maritalStatus ?? "").toLowerCase()];
  if (!maritalStatus) problems.push(row.maritalStatus ? `marital status "${row.maritalStatus}" is not recognised` : "marital status is missing");

  const birth = row.dateOfBirth ? parseBirthDate(row.dateOfBirth) : null;
  if (!birth) problems.push(row.dateOfBirth ? `date of birth "${row.dateOfBirth}" cannot be read` : "date of birth is missing");

  if (row.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(row.email)) problems.push("email address is not valid");

  if (problems.length > 0 || !birth) return { line, source, problem: problems.join("; ") };
  return {
    line,
    source,
    request: {
      firstName: row.firstName,
      middleName: row.middleName || undefined,
      lastName: row.lastName,
      email: row.email || undefined,
      countryCode,
      phoneNumber: phone,
      sex,
      maritalStatus,
      dayOfBirth: birth.day,
      monthOfBirth: birth.month,
      yearOfBirth: birth.year,
    } as CreateMemberRequest,
  };
}
