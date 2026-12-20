import type { CustomPageResponse, UserResponse } from "@/lib/api";

/*
 * Searching and filtering across a whole list. The API's search misses recently added people and cannot match a full
 * name, and it has no filters for service, date or class, so whenever any of these is in use the whole list is read
 * and narrowed down here.
 */
const FETCH_SIZE = 200;

type Page<T> = Promise<CustomPageResponse<T>>;

export async function fetchEveryPage<T>(load: (pageNo: number, pageSize: number) => Page<T>): Promise<T[]> {
  const first = await load(0, FETCH_SIZE);
  const all = [...(first.content ?? [])];
  for (let page = 1; page < (first.totalPages ?? 1); page += 1) {
    all.push(...((await load(page, FETCH_SIZE)).content ?? []));
  }
  return all;
}

const words = (text: string) => text.toLowerCase().split(/\s+/).filter(Boolean);
/** Phone numbers are stored without the leading zero, so a typed "080..." has to match "80...". */
const searchable = (word: string) => (/^0\d+$/.test(word) ? word.slice(1) : word);

export type SearchablePerson = Partial<Pick<UserResponse, "firstName" | "middleName" | "lastName" | "email" | "phoneNumber" | "countryCode">>;

/** True when every typed word appears somewhere in the person's name, email or phone number. */
export function matchesText(person: SearchablePerson, text: string): boolean {
  const haystack = [person.firstName, person.middleName, person.lastName, person.email, person.phoneNumber, `${person.countryCode ?? ""}${person.phoneNumber ?? ""}`]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return words(text).every((word) => haystack.includes(searchable(word)));
}

export function pageOf<T>(items: T[], page: number, size: number) {
  return { items: items.slice((page - 1) * size, page * size), totalPages: Math.max(1, Math.ceil(items.length / size)), totalItems: items.length };
}
