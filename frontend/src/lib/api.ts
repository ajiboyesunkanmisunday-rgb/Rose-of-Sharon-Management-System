/**
 * ROSMS API Service
 * Base URL: https://api.rccgros.org
 */
import { fetchEveryPage, matchesText, pageOf, type SearchablePerson } from "@/lib/listSearch";
import { shrinkImage } from "./shrinkImage";

// In production (Netlify), NEXT_PUBLIC_API_BASE_URL is set to "" so all API
// calls use relative paths (/api/v1/...) and route through the Netlify proxy
// (netlify.toml: /api/* → https://api.rccgros.org/api/:splat) — this avoids
// CORS preflight failures for PATCH/POST/DELETE from the browser.
// In local dev the env var is unset so it falls back to the direct backend URL.
const BASE_URL = process.env.NEXT_PUBLIC_API_BASE_URL ?? "https://api.rccgros.org";

// ─── Token helpers ─────────────────────────────────────────────────────────────

const TOKEN_KEY = "rosms_token";
const USER_KEY = "rosms_user";

export function getToken(): string | null {
  if (typeof window === "undefined") return null;
  return localStorage.getItem(TOKEN_KEY);
}

export function setToken(token: string): void {
  localStorage.setItem(TOKEN_KEY, token);
}

export function removeToken(): void {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
}

export interface StoredUser {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  userType?: string;
  profilePictureUrl?: string;
}

export function getStoredUser(): StoredUser | null {
  if (typeof window === "undefined") return null;
  const raw = localStorage.getItem(USER_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as StoredUser;
  } catch {
    return null;
  }
}

export function setStoredUser(user: StoredUser): void {
  localStorage.setItem(USER_KEY, JSON.stringify(user));
}

export function isAuthenticated(): boolean {
  return !!getToken();
}

/**
 * True when the stored token is a JWT we can prove is expired.
 * Returns false when there is no token, or when the token is opaque
 * (non-JWT) — those cases are handled elsewhere (apiFetchRaw / login flow).
 */
export function isSessionExpired(): boolean {
  const token = getToken();
  if (!token) return false;
  return isTokenExpired(token);
}

// ─── GET cache (in-memory, 30 s TTL) ────────────────────────────────────────────
// Avoids redundant network calls when the user navigates back to a list page or
// when multiple components on the same page request the same endpoint.

const GET_CACHE_TTL = 30_000; // ms

interface CacheEntry<T> {
  data: T;
  headers: Headers;
  expiresAt: number;
}

const getCache = new Map<string, CacheEntry<unknown>>();
const inFlight = new Map<string, Promise<ApiFetchResult<unknown>>>();

function cacheGet<T>(key: string): ApiFetchResult<T> | null {
  const entry = getCache.get(key) as CacheEntry<T> | undefined;
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) { getCache.delete(key); return null; }
  return { data: entry.data, headers: entry.headers };
}

function cacheSet<T>(key: string, result: ApiFetchResult<T>): void {
  getCache.set(key, { data: result.data, headers: result.headers, expiresAt: Date.now() + GET_CACHE_TTL });
}

export function invalidateCache(prefix?: string): void {
  if (!prefix) { getCache.clear(); inFlight.clear(); return; }
  for (const key of getCache.keys()) { if (key.includes(prefix)) getCache.delete(key); }
}

// ─── Core fetch wrapper ─────────────────────────────────────────────────────────

interface ApiFetchResult<T> {
  data: T;
  headers: Headers;
}

/**
 * Decode a JWT payload. Returns the claims object, or null if the token is
 * not a structurally valid JWT (wrong number of segments or non-base64 data).
 * JWTs use base64url (no padding, `-` and `_` instead of `+` and `/`).
 */
function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    // base64url → base64, then add `=` padding so atob() doesn't throw
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    return JSON.parse(atob(padded)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Returns true only when we can confirm the token is an expired JWT.
 * Non-JWT session tokens issued by the backend are passed through — the
 * backend decides if they are valid or not.
 */
function isTokenExpired(token: string): boolean {
  if (!token) return true;
  const payload = decodeJwtPayload(token);
  if (!payload) return false; // not a JWT — let the backend decide
  if (typeof payload.exp === "number") {
    return payload.exp * 1000 < Date.now();
  }
  return false;
}

async function apiFetchNetwork<T>(
  path: string,
  options: RequestInit,
  token: string | null,
  method: string,
): Promise<ApiFetchResult<T>> {
  // Only include Content-Type for requests that have a body.
  // GET/HEAD with Content-Type causes browsers to add Content-Length: 0,
  // which confuses Netlify's function body parsing.
  const headers: Record<string, string> = {
    ...(method !== "GET" && method !== "HEAD"
      ? { "Content-Type": "application/json" }
      : {}),
    ...(options.headers as Record<string, string>),
  };

  if (token) {
    // If we can confirm the token is expired, clear it and redirect now
    // rather than letting the backend crash with 500.
    if (isTokenExpired(token)) {
      removeToken();
      if (typeof window !== "undefined") {
        window.location.href = "/login";
      }
      throw new Error("Session expired. Please log in again.");
    }
    headers["Authorization"] = `Bearer ${token}`;
  }

  const fetchUrl = `${BASE_URL}${path}`;
  const fetchMethod = method;

  const response = await fetch(fetchUrl, {
    ...options,
    method: fetchMethod,
    headers,
  });

  if (response.status === 401) {
    removeToken();
    if (typeof window !== "undefined") {
      window.location.href = "/login";
    }
    throw new Error("Session expired. Please log in again.");
  }

  if (!response.ok) {
    const status = response.status;
    let errorMessage = ""; // empty = no specific message yet
    let backendMessage = ""; // what the backend actually said

    try {
      const errBody = await response.json();
      // Log the full error body so developers can see the exact backend response.
      console.error(`[api] ${status} on ${path} — full error body:`, errBody);

      // Spring Boot can return validation errors in several formats:
      // 1. { "message": "..." }
      // 2. { "error": "Bad Request", "message": "..." }
      // 3. { "errors": [{ "defaultMessage": "..." }] }  ← Spring @Valid
      // 4. { "fieldErrors": [{ "message": "..." }] }
      const springErrors: string[] = [];
      if (Array.isArray(errBody?.errors)) {
        for (const e of errBody.errors) {
          const msg = e?.defaultMessage ?? e?.message ?? JSON.stringify(e);
          if (msg) springErrors.push(msg);
        }
      }
      if (Array.isArray(errBody?.fieldErrors)) {
        for (const e of errBody.fieldErrors) {
          const msg = e?.message ?? e?.defaultMessage ?? JSON.stringify(e);
          if (msg) springErrors.push(msg);
        }
      }
      if (springErrors.length > 0) {
        backendMessage = springErrors.join("; ");
      } else {
        backendMessage =
          errBody?.message ?? errBody?.error ?? errBody?.detail ?? "";
      }
    } catch {
      // non-JSON error body — ignore
    }

    // Log the extracted message for quick scanning.
    console.error(
      `[api] ${status} on ${path} — backend said:`,
      backendMessage || "(no message)",
    );

    const raw = backendMessage.toLowerCase();

    // Backend sometimes returns session-expiry messages with a non-401 status.
    // Treat any such message as an auth failure: clear the token and send the
    // user to the login page immediately.
    const isSessionExpired =
      (raw.includes("session") &&
        (raw.includes("expired") || raw.includes("login again"))) ||
      raw.includes("please login") ||
      raw.includes("please log in");
    if (isSessionExpired) {
      removeToken();
      if (typeof window !== "undefined") {
        window.location.href = "/login";
      }
      throw new Error("Session expired. Please log in again.");
    }

    // Always keep a meaningful backend message when the server provides one.
    // Only fall back to generic text when the backend gives us nothing useful,
    // or when the message is just a raw HTTP phrase (e.g. "Bad Request").
    const isGenericPhrase =
      !backendMessage ||
      raw === "bad request" ||
      raw === "not found" ||
      raw === "forbidden" ||
      raw === "internal server error" ||
      raw === "method not allowed" ||
      raw === "bad gateway" ||
      raw === "service unavailable";

    if (!isGenericPhrase) {
      // Backend gave a real message — use it as-is
      errorMessage = backendMessage;
    } else if (status === 405 || raw.includes("method not allowed")) {
      errorMessage =
        "This action is not yet supported by the server. Please contact the backend team.";
    } else if (
      status === 502 ||
      status === 503 ||
      raw.includes("bad gateway") ||
      raw.includes("service unavailable")
    ) {
      errorMessage =
        "Server is temporarily unavailable. Please try again in a moment.";
    } else if (status === 404 || raw.includes("not found")) {
      errorMessage =
        "Record not found. It may have been deleted or the ID is incorrect.";
    } else if (status === 500 || raw.includes("internal server error")) {
      errorMessage = "Server error. Please try again or contact support.";
    } else if (status === 400 || raw.includes("bad request")) {
      errorMessage = "Invalid request. Please check the form and try again.";
    } else if (status === 403 || raw.includes("forbidden")) {
      errorMessage = "You don't have permission to perform this action.";
    } else {
      errorMessage = `Request failed (${status})`;
    }

    throw Object.assign(new Error(errorMessage), { status });
  }

  // Some endpoints return empty body on success; some return malformed JSON
  // even on a successful 2xx. Guard so a bad response body never masks a
  // successful operation.
  const text = await response.text();
  let data: T;
  try {
    // Spring Boot serialization bug: null LocalDateTime values are emitted as
    // "field":] (the [ that opens the array was dropped), leaving one orphaned ].
    // Fix in two passes:
    // 1. "key":] — the ] is the orphaned bracket; replace with "key":null
    //    (consuming the ] so bracket counts stay balanced).
    // 2. "key": followed by , or } — missing value entirely; inject null.
    const safeText = text
      ? text
          .replace(/("[^"\\]+")\s*:\s*\]/g, "$1:null")
          .replace(/("[^"\\]+")\s*:\s*(?=[,}])/g, "$1:null")
      : "";
    data = safeText ? (JSON.parse(safeText) as T) : ({} as T);
  } catch {
    // Backend returned 2xx but non-parseable body — treat as success
    data = {} as T;
  }

  // Extract token from Authorization header if present and not already in body.
  // The backend often returns the JWT in the header only.
  if (data && typeof data === "object" && !("token" in data)) {
    const authHeader = response.headers.get("authorization");
    if (authHeader) {
      (data as any).token = authHeader.replace(/^Bearer\s+/i, "").trim();
    }
  }

  return { data, headers: response.headers };
}

async function apiFetchRaw<T>(
  path: string,
  options: RequestInit = {},
): Promise<ApiFetchResult<T>> {
  const token = getToken();
  const method = (options.method ?? "GET").toUpperCase();

  if (method === "GET") {
    const cacheKey = `${token?.slice(-8) ?? "anon"}:${path}`;
    const cached = cacheGet<T>(cacheKey);
    if (cached) return cached;
    const existing = inFlight.get(cacheKey) as Promise<ApiFetchResult<T>> | undefined;
    if (existing) return existing;
    const promise = apiFetchNetwork<T>(path, options, token, method)
      .then((result) => { cacheSet(cacheKey, result); inFlight.delete(cacheKey); return result; })
      .catch((err) => { inFlight.delete(cacheKey); throw err; });
    inFlight.set(cacheKey, promise as Promise<ApiFetchResult<unknown>>);
    return promise;
  }

  // Mutating requests: bust cache for the affected resource path.
  const basePath = path.split("?")[0];
  invalidateCache(basePath.split("/").slice(0, 4).join("/"));

  return apiFetchNetwork<T>(path, options, token, method);
}

async function apiFetch<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const { data } = await apiFetchRaw<T>(path, options);
  return data;
}

// ─── API Response Types ─────────────────────────────────────────────────────────

export interface UserResponse {
  id: string;
  firstName: string;
  middleName?: string;
  lastName: string;
  email: string;
  phoneNumber: string;
  countryCode?: string;
  sex?: string;
  dayOfBirth?: number;
  monthOfBirth?: number;
  yearOfBirth?: number;
  street?: string;
  city?: string;
  state?: string;
  country?: string;
  maritalStatus?: string;
  profilePictureUrl?: string;
  occupation?: string;
  userType?: string;
  groups?: GroupResponse[];
  serviceAttended?: string;
  token?: string;
  // Follow-up tracking fields
  noOfCalls?: number;
  noOfVisits?: number;
  assignedFollowUp?: UserResponse;
  // Visitor / first-timer specific fields
  howDidYouHear?: string;
  howWasService?: string;
  favouriteParts?: string;
  isVisiting?: boolean;
  worshippedOnline?: boolean;
  // New convert specific
  believersClass?: string;
  // Service history
  firstTimeService?: EventResponse;
  secondTimeService?: EventResponse;
  // WhatsApp contact
  whatsappNumber?: string;
  // Wedding date
  dayOfWedding?: number;
  monthOfWedding?: number;
  yearOfWedding?: number;
  // Reason for leaving / stopping attendance
  reasonForLeaving?: string;
  // Last service attended
  lastServiceAttendedDate?: string;
  // Spouse / couple info
  spouse?: UserBasicResponse;
  couplePictureUrl?: string;
  // Record timestamps
  createdOn?: string;
}

export interface CustomPageResponse<T> {
  content: T[];
  totalPages: number;
  size: number;
  totalElements: number;
  hasNext: boolean;
  hasPrevious: boolean;
}

export interface OperationalResponse {
  message: string;
  success: boolean;
}

export interface EventFormField {
  id: string;
  label: string;
  type:
    | "TEXTFIELD"
    | "TEXTAREA"
    | "SINGLE_SELECT"
    | "MULTI_SELECT"
    | "RADIO"
    | "FILE"
    | "EMAIL";
  required?: boolean;
  options?: string[];
}

export interface EventResponse {
  id: string;
  title: string;
  preacher?: string;
  topic?: string;
  eventCategory?: string;
  date: string;
  startTime?: number;
  endTime?: number;
  locationType?: string;
  virtualMeetingLink?: string;
  street?: string;
  city?: string;
  state?: string;
  country?: string;
  additionalInstructions?: string;
  requiresRegistration?: boolean;
  isCanceled?: boolean;
  eflyer?: string;
  createdOn?: string;
  // Embedded attendee data (returned by detail endpoints)
  firstTimers?: UserResponse[];
  secondTimers?: UserResponse[];
  newConverts?: NewConvertResponse[];
  eventForms?: EventFormField[];
}

// ─── Auth Endpoints ─────────────────────────────────────────────────────────────

export interface LoginRequest {
  email: string;
  password: string;
}

export async function loginUser(body: LoginRequest): Promise<UserResponse> {
  // Direct request to api.rccgros.org — no Netlify proxy.
  // The backend sets Access-Control-Expose-Headers: Authorization so the
  // browser can read the JWT from the response header directly.
  const { data, headers } = await apiFetchRaw<UserResponse>(
    "/api/v1/users/login",
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );

  // Read the token from the Authorization response header.
  // Backend exposes it via Access-Control-Expose-Headers: Authorization.
  const authHeader = headers.get("authorization") ?? headers.get("Authorization") ?? "";
  const token = authHeader.replace(/^Bearer\s+/i, "").trim();

  if (token) {
    setToken(token);
  } else if (data.id) {
    // Backend returned a valid user but no token — store a session marker.
    setToken(`session_${data.id}`);
  }

  setStoredUser({
    id: data.id,
    firstName: data.firstName,
    lastName: data.lastName,
    email: data.email,
    userType: data.userType,
    profilePictureUrl: data.profilePictureUrl,
  });

  return data;
}

export function logoutUser(): void {
  removeToken();
  if (typeof window !== "undefined") {
    window.location.href = "/login";
  }
}

// ─── User Management — Members ──────────────────────────────────────────────────

export interface CreateMemberRequest {
  firstName: string;
  middleName?: string;
  lastName: string;
  email: string;
  phoneNumber: string;
  countryCode: string;
  sex?: string;
  dayOfBirth?: number;
  monthOfBirth?: number;
  yearOfBirth?: number;
  street?: string;
  city?: string;
  state?: string;
  country?: string;
  maritalStatus?: string;
  occupation?: string;
  profilePictureUrl?: string;
  groupIds?: string[];
  spouseId?: string;
  // Required when maritalStatus === "MARRIED"
  dayOfWedding?: number;
  monthOfWedding?: number;
  yearOfWedding?: number;
}

export async function getMembers(
  pageNo = 0,
  pageSize = 10,
): Promise<CustomPageResponse<UserResponse>> {
  return apiFetch<CustomPageResponse<UserResponse>>(
    `/api/v1/users/member?pageNo=${pageNo}&pageSize=${pageSize}`,
  );
}

export async function createMember(
  body: CreateMemberRequest,
): Promise<UserResponse> {
  return apiFetch<UserResponse>("/api/v1/users/member", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function updateMember(
  id: string,
  body: Partial<CreateMemberRequest>,
): Promise<UserResponse> {
  return apiFetch<UserResponse>(`/api/v1/users/member/${id}`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

/**
 * Dedicated call that sends ONLY groupIds to the member update endpoint.
 * Called as a second step after updateMember so the backend processes
 * the group list in isolation (works around backends that only save the
 * first element when groupIds is mixed with other fields).
 */
export async function assignMemberGroups(
  id: string,
  groupIds: string[],
): Promise<void> {
  await apiFetch<UserResponse>(`/api/v1/users/member/${id}`, {
    method: "PUT",
    body: JSON.stringify({ groupIds }),
  });
}

export async function deleteMembersBulk(
  ids: string[],
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>("/api/v1/users/member", {
    method: "DELETE",
    body: JSON.stringify({ ids }),
  });
}

export async function getUser(id: string): Promise<UserResponse> {
  return apiFetch<UserResponse>(`/api/v1/users/${id}`);
}

// ─── User Management — E-Members ───────────────────────────────────────────────

export interface CreateEMemberRequest {
  firstName: string;
  middleName?: string;
  lastName: string;
  email: string;
  phoneNumber: string;
  countryCode: string;
  state?: string;
  country?: string;
  sex?: string;
  dayOfBirth?: number;
  monthOfBirth?: number;
  yearOfBirth?: number;
  maritalStatus?: string;
  occupation?: string;
  profilePictureUrl?: string;
  serviceAttended?: string;
  spouseId?: string;
  couplePictureUrl?: string;
  groupIds?: string[];
  // Required when maritalStatus === "MARRIED"
  dayOfWedding?: number;
  monthOfWedding?: number;
  yearOfWedding?: number;
}

export async function getEMembers(
  pageNo = 0,
  pageSize = 10,
): Promise<CustomPageResponse<UserResponse>> {
  return apiFetch<CustomPageResponse<UserResponse>>(
    `/api/v1/users/e-member?pageNo=${pageNo}&pageSize=${pageSize}`,
  );
}

export async function createEMember(
  body: CreateEMemberRequest,
): Promise<UserResponse> {
  return apiFetch<UserResponse>("/api/v1/users/e-member", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function updateEMember(
  id: string,
  body: Partial<CreateEMemberRequest>,
): Promise<UserResponse> {
  return apiFetch<UserResponse>(`/api/v1/users/e-member/${id}`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

export async function deleteEMembersBulk(
  ids: string[],
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>("/api/v1/users/e-member", {
    method: "DELETE",
    body: JSON.stringify({ ids }),
  });
}

// ─── User Management — First Timers ────────────────────────────────────────────

export interface CreateFirstTimerRequest {
  firstName: string;
  middleName?: string;
  lastName: string;
  email?: string;
  phoneNumber: string;
  countryCode: string;
  sex?: string;
  dayOfBirth?: number;
  monthOfBirth?: number;
  yearOfBirth?: number;
  street?: string;
  city?: string;
  state?: string;
  country?: string;
  maritalStatus?: string;
  occupation?: string;
  profilePictureUrl?: string;
  // Event/service the person attended (UUID of the event record)
  eventId?: string;
  // Visitor-specific fields
  isVisiting?: boolean;
  mediumOfInvitation?: string; // how they heard about the church
  serviceRating?: number; // 1–5 numeric rating of the service
  favouritePartOfService?: string;
  fromOnline?: boolean; // worshipped online before
  whatsappNumber?: string; // WhatsApp contact number
  howWasService?: string; // service quality feedback ("Excellent", "Good", etc.)
  attendRegularly?: string;      // "Yes" | "No" | "Maybe"
  preferredContact?: string;     // preferred means of contact
}

export async function getFirstTimers(
  pageNo = 0,
  pageSize = 10,
): Promise<CustomPageResponse<UserResponse>> {
  return apiFetch<CustomPageResponse<UserResponse>>(
    `/api/v1/users/first-timer?pageNo=${pageNo}&pageSize=${pageSize}`,
  );
}

export async function createFirstTimer(
  body: CreateFirstTimerRequest,
): Promise<UserResponse> {
  return apiFetch<UserResponse>("/api/v1/users/first-timer", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function updateFirstTimer(
  id: string,
  body: Partial<CreateFirstTimerRequest>,
): Promise<UserResponse> {
  return apiFetch<UserResponse>(`/api/v1/users/first-timer/${id}`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

export async function deleteFirstTimersBulk(
  ids: string[],
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>("/api/v1/users/first-timer", {
    method: "DELETE",
    body: JSON.stringify({ ids }),
  });
}

// ─── User Management — Second Timers ───────────────────────────────────────────

// Second timers share the same request shape as first timers
export type CreateSecondTimerRequest = CreateFirstTimerRequest;

export async function getSecondTimers(
  pageNo = 0,
  pageSize = 10,
): Promise<CustomPageResponse<UserResponse>> {
  return apiFetch<CustomPageResponse<UserResponse>>(
    `/api/v1/users/second-timer?pageNo=${pageNo}&pageSize=${pageSize}`,
  );
}

export async function createSecondTimer(
  body: CreateSecondTimerRequest,
): Promise<UserResponse> {
  return apiFetch<UserResponse>("/api/v1/users/second-timer", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function updateSecondTimer(
  id: string,
  body: Partial<CreateSecondTimerRequest>,
): Promise<UserResponse> {
  return apiFetch<UserResponse>(`/api/v1/users/second-timer/${id}`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

export async function deleteSecondTimersBulk(
  ids: string[],
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>("/api/v1/users/second-timer", {
    method: "DELETE",
    body: JSON.stringify({ ids }),
  });
}

// ─── User Management — New Converts ────────────────────────────────────────────

export interface CreateNewConvertRequest {
  firstName: string;
  middleName?: string;
  lastName: string;
  email?: string;
  phoneNumber: string;
  countryCode: string;
  sex?: string;
  street?: string;
  city?: string;
  state?: string;
  country?: string;
  // Event/service the person attended (UUID of the event record)
  eventId?: string;
}

// New converts have their own dedicated response type
export interface NewConvertResponse {
  id: string;
  firstName: string;
  middleName?: string;
  lastName: string;
  email: string;
  sex?: string;
  believerClassStage?: string;
  street?: string;
  city?: string;
  state?: string;
  country?: string;
  countryCode?: string;
  phoneNumber: string;
  profilePictureUrl?: string;
  service?: EventResponse;
  serviceAttended?: string;
  createdOn?: string;
}

export async function getNewConverts(
  pageNo = 0,
  pageSize = 10,
): Promise<CustomPageResponse<NewConvertResponse>> {
  return apiFetch<CustomPageResponse<NewConvertResponse>>(
    `/api/v1/new-converts?pageNo=${pageNo}&pageSize=${pageSize}`,
  );
}

export async function getNewConvert(id: string): Promise<NewConvertResponse> {
  try {
    return await apiFetch<NewConvertResponse>(`/api/v1/new-converts/${id}`);
  } catch {
    // Backend /new-converts/:id returns 400 — fall back to list search
    const list = await getNewConverts(0, 500);
    const found = (list.content ?? []).find((nc) => nc.id === id);
    if (!found) throw new Error("New convert not found.");
    return found;
  }
}

export async function createNewConvert(
  body: CreateNewConvertRequest,
): Promise<NewConvertResponse> {
  return apiFetch<NewConvertResponse>("/api/v1/new-converts", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function deleteNewConvertsBulk(
  ids: string[],
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>("/api/v1/new-converts", {
    method: "DELETE",
    body: JSON.stringify({ ids }),
  });
}

export async function markNewConvertsAsAttended(
  ids: string[],
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(
    "/api/v1/new-converts/mark-as-attended",
    {
      method: "POST",
      body: JSON.stringify({ ids }),
    },
  );
}

// ─── Notes / Activity Log ────────────────────────────────────────────────────────

export interface NoteResponse {
  id: string;
  userId?: string;
  content?: string;
  /** New endpoint: always "NEW_CONVERT" for new-convert notes */
  otherNoteCategory?: string;
  /** Legacy field — older endpoints used "CALL" | "VISIT" | "OTHERS" */
  noteCategory?: string;
  type?: string;
  createdOn?: string;
  createdBy?: { id?: string; firstName?: string; lastName?: string } | string;
  officerName?: string;
}

export async function getNotes(
  userId: string,
  pageNo = 0,
  pageSize = 50,
): Promise<NoteResponse[]> {
  // GET /api/v1/notes?userId={id}&pageNo={n}&pageSize={s}
  const res = await apiFetch<NoteResponse[] | { content?: NoteResponse[] }>(
    `/api/v1/notes?userId=${encodeURIComponent(userId)}&pageNo=${pageNo}&pageSize=${pageSize}`,
  );
  if (Array.isArray(res)) return res;
  return res.content ?? [];
}

// ─── Follow-up Actions ──────────────────────────────────────────────────────────

export async function addNote(
  userId: string,
  note: string,
  category: "CALL" | "VISIT" = "CALL",
): Promise<OperationalResponse> {
  // POST /api/v1/notes (base) returns 500 on the backend — not usable.
  // POST /api/v1/notes/others does not exist.
  // Only CALL and VISIT endpoints are working.
  const endpoint = category === "VISIT" ? "/api/v1/notes/visit" : "/api/v1/notes/call";
  return apiFetch<OperationalResponse>(endpoint, {
    method: "POST",
    body: JSON.stringify({ userId, content: note }),
  });
}

export async function addCallReport(
  userId: string,
  report: string,
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(`/api/v1/notes/call`, {
    method: "POST",
    body: JSON.stringify({ userId, content: report }),
  });
}

export async function addVisitReport(
  userId: string,
  report: string,
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(`/api/v1/notes/visit`, {
    method: "POST",
    body: JSON.stringify({ userId, content: report }),
  });
}

export async function deleteNote(noteId: string): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(`/api/v1/notes/${noteId}`, {
    method: "DELETE",
  });
}

export async function assignFollowUp(
  userId: string,
  officerId: string,
  note?: string, // kept for call-site compat; Swagger endpoint has no body
): Promise<UserResponse> {
  void note; // intentionally unused — PUT /api/v1/users/{id}/assign-followup/{followUpMemberId}
  return apiFetch<UserResponse>(
    `/api/v1/users/${userId}/assign-followup/${officerId}`,
    { method: "PUT" },
  );
}

export async function convertToSecondTimer(
  userId: string,
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(
    `/api/v1/users/${userId}/convert-to-second-timer`,
  );
}

export async function convertToFullMember(
  userId: string,
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(
    `/api/v1/users/${userId}/convert-to-full-member`,
  );
}

// Alias kept for backward compatibility with pages that imported the old name
export const convertToMember = convertToFullMember;

export async function linkSpouse(
  userId: string,
  spouseId: string,
  couplePictureUrl?: string,
): Promise<UserResponse> {
  // The backend requires couplePictureUrl as a query param (even if empty).
  // Always include it to avoid NPE-style 5xx errors on the server.
  const qs = `?couplePictureUrl=${encodeURIComponent(couplePictureUrl ?? "")}`;
  return apiFetch<UserResponse>(
    `/api/v1/users/${userId}/link-spouse/${spouseId}${qs}`,
    { method: "PUT" },
  );
}

export async function resetPassword(
  userId: string,
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(
    `/api/v1/users/${userId}/reset-password`,
  );
}

export async function removeAdmin(
  userId: string,
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(`/api/v1/users/${userId}/remove-admin`, {
    method: "DELETE",
  });
}

export async function markEventAttendance(
  eventId: string,
  userId: string,
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(
    `/api/v1/events/${eventId}/attendance/${userId}`,
    { method: "PATCH" },
  );
}

export async function markUserAsInactive(
  userId: string,
  reason: string,
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(
    `/api/v1/users/${userId}/mark-as-inactive`,
    {
      method: "PATCH",
      // Send multiple field names to match whatever the backend expects
      body: JSON.stringify({ text: reason, reason, note: reason }),
    },
  );
}

export interface GuestInformationResponse {
  id: string;
  userId: string;
  isVisiting?: boolean;
  mediumOfInvitation?: string;
  serviceRating?: number;
  favouritePartOfService?: string;
  fromOnline?: boolean;
}

export async function getGuestInformation(
  userId: string,
): Promise<GuestInformationResponse> {
  return apiFetch<GuestInformationResponse>(
    `/api/v1/users/${userId}/guest-information`,
  );
}

// Backend endpoint: POST /api/v1/new-converts/mark-as-attended?believerClassStage=CLASS_1
// { ids: string[] } — works for one or many converts at once.
export async function updateBelieversClass(
  userId: string,
  believersClass: string,
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(
    `/api/v1/new-converts/mark-as-attended?believerClassStage=${encodeURIComponent(believersClass)}`,
    {
      method: "POST",
      body: JSON.stringify({ ids: [userId] }),
    },
  );
}

export async function updateBelieversClassBulk(
  userIds: string[],
  believersClass: string,
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(
    `/api/v1/new-converts/mark-as-attended?believerClassStage=${encodeURIComponent(believersClass)}`,
    {
      method: "POST",
      body: JSON.stringify({ ids: userIds }),
    },
  );
}

/** Map human-readable class labels ("Class 1") to backend values ("CLASS_1"). */
export function toBelieverClassStage(label: string): string {
  const map: Record<string, string> = {
    "Class 1": "CLASS_1",
    "Class 2": "CLASS_2",
    "Class 3": "CLASS_3",
    "Class 4": "CLASS_4",
    "Class 5": "COMPLETED",
    Completed: "COMPLETED",
    "Not started": "",
    None: "",
  };
  return map[label] ?? label; // if already in backend format, pass through
}

// ─── Settings ───────────────────────────────────────────────────────────────────

export interface ChangePasswordRequest {
  oldPassword: string;
  newPassword: string;
  confirmPassword: string;
}

export async function changePassword(
  body: ChangePasswordRequest,
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>("/api/v1/users/change-password", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export interface AssignSuperAdminRequest {
  userId: string;
  password: string;
  confirmPassword: string;
}

export async function assignSuperAdmin(
  body: AssignSuperAdminRequest,
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>("/api/v1/users/assign-super-admin", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function reassignAdminRole(
  userId: string,
  roleId: string,
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(
    `/api/v1/users/${userId}/reassign-admin/${roleId}`,
    { method: "PUT" },
  );
}

// ─── Events ─────────────────────────────────────────────────────────────────────

export interface CreateEventRequest {
  title: string;
  preacher?: string;
  topic?: string;
  category?: string;
  date: string;
  startTime?: number;
  endTime?: number;
  locationType?: string;
  virtualMeetingLink?: string;
  street?: string;
  city?: string;
  state?: string;
  country?: string;
  additionalInformation?: string; // backend DTO field name (EventResponse uses additionalInstructions)
  eFlyer?: string;
  requiresRegistration?: boolean;
}

export interface UploadCalendarRequest {
  eventId?: string;
  title?: string;
  preacherTitle?: string;
  preacherEmail: string;
  topic?: string;
  category?: string;
  date: string;
  startTime: number;
  endTime: number;
  locationType?: string;
  virtualMeetingLink?: string;
  street?: string;
  city?: string;
  state?: string;
  country?: string;
  additionalInformation?: string;
}

export async function getEvents(
  pageNo = 0,
  pageSize = 10,
): Promise<CustomPageResponse<EventResponse>> {
  return apiFetch<CustomPageResponse<EventResponse>>(
    `/api/v1/events?pageNo=${pageNo}&pageSize=${pageSize}`,
  );
}

// GET /api/v1/events/calendar?startDay=...&endDay=... (YYYY-MM-DD)
export async function getCalendarEvents(
  startDay: string,
  endDay: string,
): Promise<EventResponse[]> {
  return apiFetch<EventResponse[]>(
    `/api/v1/events/calendar?startDay=${encodeURIComponent(startDay)}&endDay=${encodeURIComponent(endDay)}`,
  );
}

// GET /api/v1/events/calendar/upcoming?startDay=...&endDay=... (date format YYYY-MM-DD)
export async function getUpcomingEvents(
  startDay: string,
  endDay: string,
): Promise<EventResponse[]> {
  return apiFetch<EventResponse[]>(
    `/api/v1/events/calendar/upcoming?startDay=${encodeURIComponent(startDay)}&endDay=${encodeURIComponent(endDay)}`,
  );
}

export async function uploadCalendar(
  entries: UploadCalendarRequest[],
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>("/api/v1/events/calendar", {
    method: "POST",
    body: JSON.stringify(entries),
  });
}

export async function getCalendar(
  startDay: string,
  endDay: string,
): Promise<EventResponse[]> {
  return apiFetch<EventResponse[]>(
    `/api/v1/events/calendar?startDay=${encodeURIComponent(startDay)}&endDay=${encodeURIComponent(endDay)}`,
  );
}

export async function createEvent(
  body: CreateEventRequest,
): Promise<EventResponse> {
  return apiFetch<EventResponse>("/api/v1/events", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export interface EventFirstTimer {
  id: string;
  firstName?: string;
  middleName?: string;
  lastName?: string;
  email?: string;
  sex?: string;
  street?: string;
  city?: string;
  state?: string;
  country?: string;
  countryCode?: string;
  phoneNumber?: string;
  dayOfBirth?: number;
  monthOfBirth?: number;
  yearOfBirth?: number;
  dayOfWedding?: number;
  monthOfWedding?: number;
  yearOfWedding?: number;
  maritalStatus?: string;
  // spouse and assignedFollowUp are names in the first-timer list and person records in the event itself
  spouse?: string | UserBasicResponse;
  occupation?: string;
  assignedFollowUp?: string | UserResponse;
  noOfCalls?: number;
  noOfVisits?: number;
  notes?: string[];
  isVisiting?: boolean;
  mediumOfInvitation?: string;
  serviceRating?: number;
  favouritePartOfService?: string;
  fromOnline?: boolean;
}

/** The first timers of one event, from every page the server reports. */
export async function getEventFirstTimers(eventId: string): Promise<{ people: EventFirstTimer[]; total: number }> {
  const path = `/api/v1/events/${encodeURIComponent(eventId)}/first-timers`;
  const first = await apiFetch<CustomPageResponse<EventFirstTimer>>(path);
  const people = new Map(first.content.map((p) => [p.id, p]));
  for (let page = 0; first.hasNext && page < first.totalPages; page += 1) {
    const next = await apiFetch<CustomPageResponse<EventFirstTimer>>(`${path}?pageNo=${page}&pageSize=${first.size}`);
    for (const p of next.content) people.set(p.id, p);
  }
  return { people: [...people.values()], total: first.totalElements ?? people.size };
}

export async function getEvent(id: string): Promise<EventResponse> {
  return apiFetch<EventResponse>(`/api/v1/events/${id}`);
}

export async function getEventForms(id: string): Promise<unknown> {
  return apiFetch<unknown>(`/api/v1/events/${id}/forms`);
}

export interface PastServiceAttendanceColumn {
  feature: string;
  totalCount: number;
}

export interface PastServicesAttendanceResponse {
  columns: PastServiceAttendanceColumn[];
}

export async function getPastServicesAttendance(): Promise<PastServicesAttendanceResponse> {
  return apiFetch<PastServicesAttendanceResponse>(
    "/api/v1/events/past-services-attendance",
  );
}

// Mark E-Member attendance for an event
// NOTE: POST /e-members/{id}/attend returns 404 — use the same PATCH attendance
// endpoint that works for first-timers and new-converts.
export async function markEMemberEventAttendance(
  eventId: string,
  eMemberId: string,
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(
    `/api/v1/events/${eventId}/attendance/${eMemberId}`,
    { method: "PATCH" },
  );
}

export async function updateEvent(
  id: string,
  body: Partial<CreateEventRequest>,
): Promise<EventResponse> {
  return apiFetch<EventResponse>(`/api/v1/events/${id}`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

export async function searchEvents(
  text: string,
  pageNo = 0,
  pageSize = 10,
): Promise<CustomPageResponse<EventResponse>> {
  return apiFetch<CustomPageResponse<EventResponse>>(
    `/api/v1/events/search?pageNo=${pageNo}&pageSize=${pageSize}`,
    { method: "POST", body: JSON.stringify({ text }) },
  );
}

export async function cancelEvent(id: string): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(`/api/v1/events/${id}/cancel`, {
    method: "DELETE",
  });
}

// ─── Search helpers ──────────────────────────────────────────────────────────

// ─── People search ──────────────────────────────────────────────────────────
// The API's search does not match a first and last name typed together, so people are matched here.

async function findInList<T extends SearchablePerson>(
  load: (pageNo: number, pageSize: number) => Promise<CustomPageResponse<T>>,
  text: string,
  pageNo: number,
  pageSize: number,
) {
  const people = await fetchEveryPage(load);
  return pageResponse(people.filter((p) => matchesText(p, text)), pageNo, pageSize);
}

/** There is no list of all users, so each typed word is searched and only people matching every word are kept. */
async function findUsers(text: string, pageNo: number, pageSize: number): Promise<CustomPageResponse<UserResponse>> {
  const search = (word: string) => (page: number, size: number) =>
    apiFetch<CustomPageResponse<UserResponse>>(
      `/api/v1/users/users/search?pageNo=${page}&pageSize=${size}`,
      { method: "POST", body: JSON.stringify({ text: word }) },
    );
  const words = text.trim().split(/\s+/);
  if (words.length < 2) return search(text.trim())(pageNo, pageSize);
  const found = await Promise.all(words.map((word) => fetchEveryPage(search(word))));
  const people = [...new Map(found.flat().map((p) => [p.id, p])).values()];
  return pageResponse(people.filter((p) => matchesText(p, text)), pageNo, pageSize);
}

function pageResponse<T>(matches: T[], pageNo: number, pageSize: number): CustomPageResponse<T> {
  const { items, totalPages, totalItems } = pageOf(matches, pageNo + 1, pageSize);
  return {
    content: items,
    totalPages,
    size: pageSize,
    totalElements: totalItems,
    hasNext: pageNo + 1 < totalPages,
    hasPrevious: pageNo > 0,
  };
}

export async function searchMembers(
  text: string,
  pageNo = 0,
  pageSize = 10,
): Promise<CustomPageResponse<UserResponse>> {
  return findInList(getMembers, text, pageNo, pageSize);
}

export async function searchAllMembers(
  text: string,
  pageNo = 0,
  pageSize = 10,
): Promise<CustomPageResponse<UserResponse>> {
  return findUsers(text, pageNo, pageSize);
}

export async function searchEMembers(
  text: string,
  pageNo = 0,
  pageSize = 10,
): Promise<CustomPageResponse<UserResponse>> {
  return findInList(getEMembers, text, pageNo, pageSize);
}

// ─── Groups ──────────────────────────────────────────────────────────────────

export interface GroupResponse {
  id: string;
  name: string;
  description?: string;
  groupHead?: {
    id: string;
    firstName?: string;
    middleName?: string;
    lastName?: string;
  };
  totalMembers?: number;
  whatsAppLink?: string;
  whatsAppQRCode?: string;
  createdOn?: string;
}

export interface CreateGroupRequest {
  name: string;
  description?: string;
  groupHeadId?: string;
  whatsAppLink?: string;
  whatsAppQRCode?: string;
}

export async function getGroups(
  pageNo = 0,
  pageSize = 10,
): Promise<CustomPageResponse<GroupResponse>> {
  return apiFetch<CustomPageResponse<GroupResponse>>(
    `/api/v1/groups?pageNo=${pageNo}&pageSize=${pageSize}`,
  );
}

export async function getAllGroups(): Promise<GroupResponse[]> {
  return apiFetch<GroupResponse[]>("/api/v1/groups/all");
}

export async function getGroup(id: string): Promise<GroupResponse> {
  return apiFetch<GroupResponse>(`/api/v1/groups/${id}`);
}

export interface GroupMemberResponse {
  id: string;
  firstName: string;
  middleName?: string;
  lastName: string;
  email?: string;
  profilePictureUrl?: string;
  sex?: "FEMALE" | "MALE" | string;
  street?: string;
  city?: string;
  state?: string;
  country?: string;
  countryCode?: string;
  phoneNumber?: string;
  dayOfBirth?: number;
  monthOfBirth?: number;
  yearOfBirth?: number;
  dayOfWedding?: number;
  monthOfWedding?: number;
  yearOfWedding?: number;
  maritalStatus?: string;
  spouse?: string;
  couplePictureUrl?: string;
  occupation?: string;
  assignedFollowUp?: string;
  noOfCalls?: number;
  noOfVisits?: number;
}

export async function getGroupMembers(
  groupId: string,
  pageNo = 0,
  pageSize = 500,
): Promise<CustomPageResponse<UserBasicResponse>> {
  return apiFetch<CustomPageResponse<UserBasicResponse>>(
    `/api/v1/groups/${groupId}?pageNo=${pageNo}&pageSize=${pageSize}`,
  );
}

export async function createGroup(
  body: CreateGroupRequest,
): Promise<GroupResponse> {
  return apiFetch<GroupResponse>("/api/v1/groups", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

/** UpdateGroupRequest — no groupHeadId (use updateGroupHead separately for that) */
export interface UpdateGroupRequest {
  name?: string;
  description?: string;
  whatsAppLink?: string;
  whatsAppQRCode?: string;
}

export async function updateGroup(
  id: string,
  body: UpdateGroupRequest,
): Promise<GroupResponse> {
  return apiFetch<GroupResponse>(`/api/v1/groups/${id}`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

export async function updateGroupHead(
  groupId: string,
  groupHeadId: string,
): Promise<GroupResponse> {
  return apiFetch<GroupResponse>(`/api/v1/groups/${groupId}/${groupHeadId}`, {
    method: "PUT",
  });
}

export async function deleteGroupsBulk(
  ids: string[],
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>("/api/v1/groups", {
    method: "DELETE",
    body: JSON.stringify({ ids }),
  });
}

export async function searchGroups(
  text: string,
  pageNo = 0,
  pageSize = 10,
): Promise<CustomPageResponse<GroupResponse>> {
  return apiFetch<CustomPageResponse<GroupResponse>>(
    `/api/v1/groups/search?pageNo=${pageNo}&pageSize=${pageSize}`,
    { method: "POST", body: JSON.stringify({ text }) },
  );
}

// ─── Roles ───────────────────────────────────────────────────────────────────

export interface RoleResponse {
  id: string;
  name: string;
  description?: string;
  createdOn?: string;
}

export async function getRoles(
  pageNo = 0,
  pageSize = 50,
): Promise<CustomPageResponse<RoleResponse>> {
  return apiFetch<CustomPageResponse<RoleResponse>>(
    `/api/v1/roles?pageNo=${pageNo}&pageSize=${pageSize}`,
  );
}

export async function createRole(body: {
  name: string;
  description?: string;
}): Promise<RoleResponse> {
  return apiFetch<RoleResponse>("/api/v1/roles", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

/**
 * GET /api/v1/roles/{id} does NOT exist in Swagger (only PUT and DELETE).
 * Workaround: fetch all roles and find by ID.
 */
export async function getRole(id: string): Promise<RoleResponse> {
  const page = await apiFetch<CustomPageResponse<RoleResponse>>(
    `/api/v1/roles?pageNo=0&pageSize=200`,
  );
  const found = (page.content ?? []).find((r) => r.id === id);
  if (!found) throw new Error("Role not found.");
  return found;
}

export async function updateRole(
  id: string,
  body: { name: string; description?: string },
): Promise<RoleResponse> {
  return apiFetch<RoleResponse>(`/api/v1/roles/${id}`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

export async function deleteRole(id: string): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(`/api/v1/roles/${id}`, {
    method: "DELETE",
  });
}

// ─── Permissions ─────────────────────────────────────────────────────────────

export interface PermissionResponse {
  id: string;
  name: string;
  description?: string;
}

export async function getPermissions(): Promise<PermissionResponse[]> {
  return apiFetch<PermissionResponse[]>("/api/v1/permissions");
}

/** Get all permissions tied to a specific role. */
export async function getRolePermissions(
  roleId: string,
): Promise<PermissionResponse[]> {
  return apiFetch<PermissionResponse[]>(`/api/v1/roles/${roleId}/permissions`);
}

/**
 * Assign a list of permissions to a role.
 * @param roleId - The role UUID
 * @param permissionIds - Array of permission UUIDs to assign
 */
export async function assignPermissionsToRole(
  roleId: string,
  permissionIds: string[],
): Promise<RoleResponse> {
  return apiFetch<RoleResponse>(`/api/v1/roles/${roleId}/assign-permission`, {
    method: "PUT",
    body: JSON.stringify({ ids: permissionIds }),
  });
}

/**
 * Remove a list of permissions from a role.
 * @param roleId - The role UUID
 * @param permissionIds - Array of permission UUIDs to remove
 */
export async function removePermissionsFromRole(
  roleId: string,
  permissionIds: string[],
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(
    `/api/v1/roles/${roleId}/remove-permission`,
    {
      method: "DELETE",
      body: JSON.stringify({ ids: permissionIds }),
    },
  );
}

// ─── Search — First Timers & Second Timers ────────────────────────────────────

/**
 * Backend search for first timers.
 * POST /api/v1/users/first-timer/search  (Swagger-verified)
 */
export async function searchFirstTimers(
  text: string,
  pageNo = 0,
  pageSize = 10,
): Promise<CustomPageResponse<UserResponse>> {
  return findInList(getFirstTimers, text, pageNo, pageSize);
}

/**
 * Backend search for second timers.
 * POST /api/v1/users/second-timers/search  (Swagger-verified — plural "timers")
 */
export async function searchSecondTimers(
  text: string,
  pageNo = 0,
  pageSize = 10,
): Promise<CustomPageResponse<UserResponse>> {
  return findInList(getSecondTimers, text, pageNo, pageSize);
}

// ─── Testimonies ─────────────────────────────────────────────────────────────

export interface TestimonyResponse {
  id: string;
  subject: string;
  content: string;
  owner?: {
    id: string;
    firstName?: string;
    middleName?: string;
    lastName?: string;
  };
  isFeatured?: boolean;
  featureDate?: string;
  state?: string;
  country?: string;
  testimonyStatus?: string;
  createdOn?: string;
  wantsToBeShot?: boolean;
  isRosTv?: boolean;
  rosTv?: boolean;
}

export async function getTestimonies(
  pageNo = 0,
  pageSize = 10,
  status?: string,
): Promise<CustomPageResponse<TestimonyResponse>> {
  const params = new URLSearchParams({
    pageNo: String(pageNo),
    pageSize: String(pageSize),
  });
  if (status) params.set("status", status);
  return apiFetch<CustomPageResponse<TestimonyResponse>>(
    `/api/v1/testimonies?${params.toString()}`,
  );
}

export async function getFeaturedTestimonies(): Promise<CustomPageResponse<TestimonyResponse>> {
  return apiFetch<CustomPageResponse<TestimonyResponse>>("/api/v1/testimonies/featured");
}

export async function markTestimonyAsFeatured(
  ids: string[],
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>("/api/v1/testimonies/mark-as-featured", {
    method: "POST",
    body: JSON.stringify({ ids }),
  });
}

export async function markTestimonyAsNotFeatured(
  ids: string[],
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(
    "/api/v1/testimonies/mark-as-not-featured",
    {
      method: "POST",
      body: JSON.stringify({ ids }),
    },
  );
}

export async function markTestimonyAsRead(
  ids: string[],
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>("/api/v1/testimonies/mark-as-read", {
    method: "POST",
    body: JSON.stringify({ ids }),
  });
}

// ─── Requests (Counseling / Prayer / Suggestion) ─────────────────────────────

export interface RequestResponse {
  id: string;
  subject: string;
  content: string;
  assignedTo?: {
    id: string;
    firstName?: string;
    middleName?: string;
    lastName?: string;
  };
  owner?: {
    id: string;
    firstName?: string;
    middleName?: string;
    lastName?: string;
  };
  requestType?: string;
  requestStatus?: string;
  createdBy?: { id: string; firstName?: string; lastName?: string };
  createdOn?: string;
}

export interface CreateRequestBody {
  userId: string;
  assignedTo?: string;
  subject: string;
  content: string;
}

export async function getAllRequests(
  pageNo = 0,
  pageSize = 10,
): Promise<CustomPageResponse<RequestResponse>> {
  return apiFetch<CustomPageResponse<RequestResponse>>(
    `/api/v1/requests?pageNo=${pageNo}&pageSize=${pageSize}`,
  );
}

export async function getCounselingRequests(
  pageNo = 0,
  pageSize = 10,
): Promise<CustomPageResponse<RequestResponse>> {
  return apiFetch<CustomPageResponse<RequestResponse>>(
    `/api/v1/requests/counseling?pageNo=${pageNo}&pageSize=${pageSize}`,
  );
}

export async function getPrayerRequests(
  pageNo = 0,
  pageSize = 10,
): Promise<CustomPageResponse<RequestResponse>> {
  return apiFetch<CustomPageResponse<RequestResponse>>(
    `/api/v1/requests/prayer?pageNo=${pageNo}&pageSize=${pageSize}`,
  );
}

export async function getSuggestions(
  pageNo = 0,
  pageSize = 10,
): Promise<CustomPageResponse<RequestResponse>> {
  return apiFetch<CustomPageResponse<RequestResponse>>(
    `/api/v1/requests/suggestion?pageNo=${pageNo}&pageSize=${pageSize}`,
  );
}

export async function createCounselingRequest(
  body: CreateRequestBody,
): Promise<RequestResponse> {
  return apiFetch<RequestResponse>("/api/v1/requests/counseling", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function createPrayerRequest(
  body: CreateRequestBody,
): Promise<RequestResponse> {
  return apiFetch<RequestResponse>("/api/v1/requests/prayer", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function createSuggestion(
  body: CreateRequestBody,
): Promise<RequestResponse> {
  return apiFetch<RequestResponse>("/api/v1/requests/suggestion", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function getWelfareRequests(
  pageNo = 0,
  pageSize = 10,
  status?: string,
): Promise<CustomPageResponse<RequestResponse>> {
  const q = `pageNo=${pageNo}&pageSize=${pageSize}${status ? `&status=${encodeURIComponent(status)}` : ""}`;
  return apiFetch<CustomPageResponse<RequestResponse>>(`/api/v1/requests/welfare?${q}`);
}

export async function createWelfareRequest(
  body: CreateRequestBody,
): Promise<RequestResponse> {
  return apiFetch<RequestResponse>("/api/v1/requests/welfare", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function searchWelfareRequests(
  body: { text: string },
  pageNo = 0,
  pageSize = 10,
): Promise<CustomPageResponse<RequestResponse>> {
  return apiFetch<CustomPageResponse<RequestResponse>>(
    `/api/v1/requests/welfare/search?pageNo=${pageNo}&pageSize=${pageSize}`,
    { method: "POST", body: JSON.stringify(body) },
  );
}

export async function getBabyChristeningRequests(
  pageNo = 0,
  pageSize = 10,
): Promise<CustomPageResponse<RequestResponse>> {
  return apiFetch<CustomPageResponse<RequestResponse>>(
    `/api/v1/requests/baby-christening?pageNo=${pageNo}&pageSize=${pageSize}`,
  );
}

export async function createBabyChristening(
  body: CreateRequestBody,
): Promise<RequestResponse> {
  return apiFetch<RequestResponse>("/api/v1/requests/baby-christening", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function searchBabyChristeningRequests(
  body: { text: string },
  pageNo = 0,
  pageSize = 10,
): Promise<CustomPageResponse<RequestResponse>> {
  return apiFetch<CustomPageResponse<RequestResponse>>(
    `/api/v1/requests/baby-christening/search?pageNo=${pageNo}&pageSize=${pageSize}`,
    { method: "POST", body: JSON.stringify(body) },
  );
}

export async function getBabyDedicationRequests(
  pageNo = 0,
  pageSize = 10,
): Promise<CustomPageResponse<RequestResponse>> {
  return apiFetch<CustomPageResponse<RequestResponse>>(
    `/api/v1/requests/baby-dedication?pageNo=${pageNo}&pageSize=${pageSize}`,
  );
}

export async function createBabyDedication(
  body: CreateRequestBody,
): Promise<RequestResponse> {
  return apiFetch<RequestResponse>("/api/v1/requests/baby-dedication", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function searchBabyDedicationRequests(
  body: { text: string },
  pageNo = 0,
  pageSize = 10,
): Promise<CustomPageResponse<RequestResponse>> {
  return apiFetch<CustomPageResponse<RequestResponse>>(
    `/api/v1/requests/baby-dedication/search?pageNo=${pageNo}&pageSize=${pageSize}`,
    { method: "POST", body: JSON.stringify(body) },
  );
}

export async function changeRequestStatus(
  id: string,
  status: string,
  assignedTo?: string,
): Promise<OperationalResponse> {
  const params = new URLSearchParams({ status });
  if (assignedTo) params.append("assignedTo", assignedTo);
  return apiFetch<OperationalResponse>(
    `/api/v1/requests/${id}/change-status?${params.toString()}`,
    { method: "PATCH" },
  );
}

// ─── Workflow Board ────────────────────────────────────────────────────────────

export interface BoardColumn {
  status: string;
  totalCount: number;
  requests: RequestResponse[];
}

export interface BoardResponse {
  columns: BoardColumn[];
}

export async function getPrayerWorkflow(): Promise<BoardResponse> {
  return apiFetch<BoardResponse>("/api/v1/requests/prayer/workflow");
}

export async function getCounselingWorkflow(): Promise<BoardResponse> {
  return apiFetch<BoardResponse>("/api/v1/requests/counseling/workflow");
}

// Guest workflow uses /api/v1/users/guest/workflow and returns users (not requests)
export interface UserBasicResponse {
  id: string;
  firstName?: string;
  middleName?: string;
  lastName?: string;
  email?: string;
  profilePictureUrl?: string;
  phoneNumber?: string;
  countryCode?: string;
  sex?: string;
  occupation?: string;
  assignedFollowUp?: string;
  noOfCalls?: number;
  noOfVisits?: number;
}

export interface GuestBoardColumn {
  status: string;
  totalCount: number;
  users: UserBasicResponse[];
}

export interface GuestBoardResponse {
  columns: GuestBoardColumn[];
}

export async function getGuestWorkflow(): Promise<GuestBoardResponse> {
  return apiFetch<GuestBoardResponse>("/api/v1/users/guest/workflow");
}

export async function getRequest(id: string): Promise<RequestResponse> {
  // Backend has no GET /api/v1/requests/{id} endpoint.
  // Fetch the full list and find by ID across all request types.
  const [allReqs, prayerReqs, counselingReqs, suggestionReqs] =
    await Promise.allSettled([
      getAllRequests(0, 200),
      getPrayerRequests(0, 200),
      getCounselingRequests(0, 200),
      getSuggestions(0, 200),
    ]);

  const lists = [allReqs, prayerReqs, counselingReqs, suggestionReqs]
    .filter(
      (r): r is PromiseFulfilledResult<CustomPageResponse<RequestResponse>> =>
        r.status === "fulfilled",
    )
    .flatMap((r) => r.value.content ?? []);

  const found = lists.find((r) => r.id === id);
  if (!found) throw new Error("Request not found.");
  return found;
}

export async function getUserRequests(
  userId: string,
  pageNo = 0,
  pageSize = 10,
): Promise<CustomPageResponse<RequestResponse>> {
  return apiFetch<CustomPageResponse<RequestResponse>>(
    `/api/v1/requests/${userId}/user?pageNo=${pageNo}&pageSize=${pageSize}`,
  );
}

// ─── Celebrations ─────────────────────────────────────────────────────────────

export interface CelebrationResponse {
  id: string;
  requester?: {
    id: string;
    firstName?: string;
    middleName?: string;
    lastName?: string;
    profilePictureUrl?: string;
    dayOfBirth?: number;
    monthOfBirth?: number;
    yearOfBirth?: number;
  };
  celebrationType?: string;
  celebrationStatus?: string;
  date?: string;
  notes?: string;
  createdOn?: string;
}

export async function getCelebrations(
  pageNo = 0,
  pageSize = 10,
): Promise<CustomPageResponse<CelebrationResponse>> {
  return apiFetch<CustomPageResponse<CelebrationResponse>>(
    `/api/v1/celebrations?pageNo=${pageNo}&pageSize=${pageSize}`,
  );
}

export async function createCelebration(body: {
  userId: string;
  type: string;
  date: string;
  notes?: string;
}): Promise<CelebrationResponse> {
  return apiFetch<CelebrationResponse>("/api/v1/celebrations", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function markCelebrationsAsTreated(
  ids: string[],
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>("/api/v1/celebrations/mark-as-treated", {
    method: "POST",
    body: JSON.stringify({ ids }),
  });
}

/**
 * GET /api/v1/celebrations/{id} does NOT exist in Swagger.
 * Workaround: fetch paginated list and find by ID.
 */
export async function getCelebration(id: string): Promise<CelebrationResponse> {
  const page = await apiFetch<CustomPageResponse<CelebrationResponse>>(
    `/api/v1/celebrations?pageNo=0&pageSize=500`,
  );
  const found = (page.content ?? []).find((c) => c.id === id);
  if (!found) throw new Error("Celebration not found.");
  return found;
}

/**
 * PUT /api/v1/celebrations/{id}
 * UpdateCelebrationRequest only accepts { date, notes } — no "type" field.
 */
export async function updateCelebration(
  id: string,
  body: { date?: string; notes?: string },
): Promise<CelebrationResponse> {
  return apiFetch<CelebrationResponse>(`/api/v1/celebrations/${id}`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

// ─── Birthdays & Weddings ─────────────────────────────────────────────────────

export async function getBirthdays(
  startDay: number,
  startMonth: number,
  endDay: number,
  endMonth: number,
  pageNo = 0,
  pageSize = 50,
): Promise<CustomPageResponse<UserResponse>> {
  return apiFetch<CustomPageResponse<UserResponse>>(
    `/api/v1/users/birthdays?pageNo=${pageNo}&pageSize=${pageSize}`,
    {
      method: "POST",
      body: JSON.stringify({ startDay, startMonth, endDay, endMonth }),
    },
  );
}

export async function getWeddingAnniversaries(
  startDay: number,
  startMonth: number,
  endDay: number,
  endMonth: number,
  pageNo = 0,
  pageSize = 50,
): Promise<CustomPageResponse<UserResponse>> {
  return apiFetch<CustomPageResponse<UserResponse>>(
    `/api/v1/users/weddings?pageNo=${pageNo}&pageSize=${pageSize}`,
    {
      method: "POST",
      body: JSON.stringify({ startDay, startMonth, endDay, endMonth }),
    },
  );
}

// ─── Media ────────────────────────────────────────────────────────────────────

export interface MediaResponse {
  id: string;
  name?: string;
  displayName?: string;
  type?: string; // media type enum: SERMON, PODCAST, VIDEOS, IMAGES, THUMBNAIL
  size?: number;
  displayUrl?: string; // URL to access the uploaded media
  url?: string; // alias — some callers use .url
  title?: string;
  duration?: number;
  speaker?: string;
  date?: string;
  description?: string;
  thumbnailUrl?: string;
  youtubeLink?: string;
  mediaCategory?: string;
  tags?: string[];
  createdOn?: string;
  // legacy aliases (kept for compatibility)
  category?: string;
  fileType?: string;
  fileSize?: number;
}

export async function getMedia(
  pageNo = 0,
  pageSize = 10,
): Promise<CustomPageResponse<MediaResponse>> {
  return apiFetch<CustomPageResponse<MediaResponse>>(
    `/api/v1/media?pageNo=${pageNo}&pageSize=${pageSize}`,
  );
}

/**
 * Fetch media items filtered by a specific category.
 * Uses the dedicated /api/v1/media/category endpoint which only returns items
 * of the requested category — cleanly excludes PROFILE_PICTURE and other
 * unrelated types without relying on client-side filtering.
 */
export async function getMediaByCategory(
  category: string,
  pageNo = 0,
  pageSize = 12,
): Promise<CustomPageResponse<MediaResponse>> {
  return apiFetch<CustomPageResponse<MediaResponse>>(
    `/api/v1/media/category?category=${encodeURIComponent(category)}&pageNo=${pageNo}&pageSize=${pageSize}`,
  );
}

export async function getMediaItem(id: string): Promise<MediaResponse> {
  return apiFetch<MediaResponse>(`/api/v1/media/${id}`);
}

export async function deleteMediaBulk(
  ids: string[],
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>("/api/v1/media", {
    method: "DELETE",
    body: JSON.stringify({ ids }),
  });
}

/**
 * Upload a media item.
 *
 * Per OpenAPI spec, UploadMediaRequest metadata (title, description, type,
 * category, size, etc.) is passed as URL query parameters.  Only the binary
 * file part ("multipartFile") goes in the multipart form body.  This avoids
 * 400 errors caused by field-binding mismatches in the Spring Boot controller.
 */
export async function uploadMedia(fields: {
  title: string;
  description?: string;
  category: string;
  file: File;
  speaker?: string;
  date?: string;       // ISO date string e.g. "2024-11-03"
  tags?: string[];
  youtubeLink?: string; // optional external link stored in description
}): Promise<MediaResponse> {
  const token = getToken();
  if (token && isTokenExpired(token)) {
    removeToken();
    if (typeof window !== "undefined") window.location.href = "/login";
    throw new Error("Session expired. Please log in again.");
  }

  // Build description: prepend YouTube link when provided
  let description = fields.description ?? "";
  if (fields.youtubeLink) {
    const linkPrefix = `[External Link]: ${fields.youtubeLink}`;
    description = description
      ? `${linkPrefix}\n\n${description}`
      : linkPrefix;
  }

  const file = await shrinkImage(fields.file);

  // Metadata goes in query-string parameters (matches OpenAPI spec)
  const params = new URLSearchParams({
    title: fields.title,
    type: fields.category,
    category: fields.category,
    size: String(file.size),
    isFromMedia: "true",
  });
  if (description) params.set("description", description);
  if (fields.speaker) params.set("speaker", fields.speaker);
  if (fields.date)    params.set("date", fields.date);
  if (fields.tags && fields.tags.length > 0) params.set("tags", fields.tags.join(","));

  // Only the binary file goes in the FormData body
  const form = new FormData();
  form.append("multipartFile", file);

  const headers: Record<string, string> = {};
  if (token) headers["Authorization"] = `Bearer ${token}`;

  let response: Response;
  try {
    // Absolute URL — goes directly to api.rccgros.org, bypassing Netlify entirely.
    response = await fetch(`${BASE_URL}/api/v1/media?${params.toString()}`, {
      method: "POST",
      headers,
      body: form,
    });
  } catch {
    throw new Error(
      "Media upload failed — please check your connection and try again.",
    );
  }

  if (response.status === 401) {
    removeToken();
    if (typeof window !== "undefined") window.location.href = "/login";
    throw new Error("Session expired. Please log in again.");
  }

  if (response.status === 413) {
    throw new Error(`This file is ${(file.size / 1_048_576).toFixed(1)} MB, and the server accepts files of up to 1 MB.`);
  }

  if (!response.ok) {
    let errorMessage = `Upload failed (${response.status})`;
    try {
      const raw = await response.text();
      if (raw && raw.trim().length > 0) {
        try {
          const errBody = JSON.parse(raw);
          const msg: string = errBody?.message ?? errBody?.error ?? "";
          const msgLow = msg.toLowerCase();
          const isExpired =
            (msgLow.includes("session") &&
              (msgLow.includes("expired") || msgLow.includes("login again"))) ||
            msgLow.includes("please login") ||
            msgLow.includes("please log in");
          if (isExpired) {
            removeToken();
            if (typeof window !== "undefined") window.location.href = "/login";
            throw new Error("Session expired. Please log in again.");
          }
          if (msg) errorMessage = msg;
          else errorMessage = raw;
        } catch (e) {
          if ((e as Error).message === "Session expired. Please log in again.")
            throw e;
          errorMessage = raw;
        }
      } else if (response.status === 400 || response.status === 413) {
        // Empty body on 400/413 is the fingerprint of Spring Boot's multipart
        // size limit being exceeded — the server rejects the body before parsing.
        errorMessage =
          "FILE_TOO_LARGE_FOR_SERVER";
      }
    } catch (e) {
      if ((e as Error).message === "Session expired. Please log in again.")
        throw e;
    }
    throw new Error(errorMessage);
  }

  const text = await response.text();
  return text ? (JSON.parse(text) as MediaResponse) : ({} as MediaResponse);
}

// ─── Message Templates ────────────────────────────────────────────────────────

import type { MessageTemplateCategory } from "./messageTemplates";
export type { MessageTemplateCategory };

export type MessageTemplateChannel = "EMAIL" | "SMS";

export interface MessageTemplateResponse {
  id: string;
  messageTemplateCategory: MessageTemplateCategory;
  channel: MessageTemplateChannel;
  name: string;
  content: string;
  subject?: string;
  createdOn?: string;
}

export interface CreateMessageTemplateRequest {
  category: string;
  channel: string;
  name: string;
  subject?: string;
  content: string;
}

export interface UpdateMessageTemplateRequest {
  category?: string;
  channel?: string;
  name?: string;
  subject?: string;
  content?: string;
}

export async function getMessageTemplates(
  page = 0,
  size = 10,
): Promise<CustomPageResponse<MessageTemplateResponse>> {
  return apiFetch<CustomPageResponse<MessageTemplateResponse>>(
    `/api/v1/message-templates?pageNo=${page}&pageSize=${size}`,
  );
}

export async function getMessageTemplate(
  id: string,
): Promise<MessageTemplateResponse> {
  return apiFetch<MessageTemplateResponse>(`/api/v1/message-templates/${id}`);
}

export async function createMessageTemplate(
  body: CreateMessageTemplateRequest,
): Promise<MessageTemplateResponse> {
  return apiFetch<MessageTemplateResponse>("/api/v1/message-templates", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function updateMessageTemplate(
  id: string,
  body: UpdateMessageTemplateRequest,
): Promise<MessageTemplateResponse> {
  return apiFetch<MessageTemplateResponse>(`/api/v1/message-templates/${id}`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

export async function deleteMessageTemplate(
  id: string,
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(`/api/v1/message-templates/${id}`, {
    method: "DELETE",
  });
}

export async function searchMessageTemplates(
  text: string,
  pageNo = 0,
  pageSize = 10,
): Promise<CustomPageResponse<MessageTemplateResponse>> {
  return apiFetch<CustomPageResponse<MessageTemplateResponse>>(
    `/api/v1/message-templates/search?pageNo=${pageNo}&pageSize=${pageSize}`,
    {
      method: "POST",
      body: JSON.stringify({ text }),
    },
  );
}

// ─── Messages ──────────────────────────────────────────────────────────────────

export interface MessageResponse {
  id: string;
  channel: "EMAIL" | "SMS";
  receiver: string;
  receiverId?: string;
  content: string;
  subject?: string;
  timeSent: string;
  success: boolean;
  createdOn: string;
}

export interface CreateMessageRequest {
  subject?: string;
  content: string;
  channel: "EMAIL" | "SMS";
  isInstant: boolean;
  timeSent: string;
  category: string;
  categoryValue?: string;
  customReceivers?: string[];
}

export async function getSentMessages(
  pageNo = 0,
  pageSize = 10,
): Promise<CustomPageResponse<MessageResponse>> {
  return apiFetch<CustomPageResponse<MessageResponse>>(
    `/api/v1/messages/sent?pageNo=${pageNo}&pageSize=${pageSize}`,
  );
}

export async function getScheduledMessages(
  pageNo = 0,
  pageSize = 10,
): Promise<CustomPageResponse<MessageResponse>> {
  return apiFetch<CustomPageResponse<MessageResponse>>(
    `/api/v1/messages/scheduled?pageNo=${pageNo}&pageSize=${pageSize}`,
  );
}

export async function createMessage(
  body: CreateMessageRequest,
): Promise<unknown> {
  return apiFetch<unknown>("/api/v1/messages", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

// ─── Admin Users ──────────────────────────────────────────────────────────────

export interface AdminResponse {
  id: string;
  firstName: string;
  middleName?: string;
  lastName: string;
  email: string;
  profilePictureUrl?: string;
  sex?: string;
  countryCode?: string;
  phoneNumber?: string;
  userType?: string;
  roleId?: string;
  roleName?: string;
  lastLogin?: string;
}

export interface AssignAdminRequest {
  userId: string;
  password: string;
  confirmPassword: string;
}

export async function assignAdmin(
  roleId: string,
  body: AssignAdminRequest,
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(`/api/v1/users/assign-admin/${roleId}`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function getAdminUsers(
  pageNo = 0,
  pageSize = 20,
): Promise<CustomPageResponse<AdminResponse>> {
  return apiFetch<CustomPageResponse<AdminResponse>>(
    `/api/v1/users/admin?pageNo=${pageNo}&pageSize=${pageSize}`,
  );
}

/**
 * Every admin account that the server can return. One faulty account makes the server answer the whole
 * list with an error, so after a failure the accounts are read one at a time and the faulty ones counted.
 */
export async function getReadableAdminUsers(): Promise<{ admins: AdminResponse[]; unreadable: number }> {
  try {
    return { admins: (await getAdminUsers(0, 100)).content ?? [], unreadable: 0 };
  } catch (error) {
    // the first account may be the faulty one, so the total is taken from whichever of two loads
    const probes = await Promise.allSettled([getAdminUsers(0, 1), getAdminUsers(1, 1)]);
    const total = probes.find((p) => p.status === "fulfilled")?.value.totalElements;
    if (!total) throw error;
    const admins: AdminResponse[] = [];
    let unreadable = 0;
    for (let start = 0; start < total; start += 8) {
      const batch = await Promise.allSettled(
        Array.from({ length: Math.min(8, total - start) }, (_, i) => getAdminUsers(start + i, 1)),
      );
      for (const result of batch) {
        if (result.status === "fulfilled") admins.push(...(result.value.content ?? []));
        else unreadable += 1;
      }
    }
    if (admins.length === 0) throw error;
    return { admins, unreadable };
  }
}

// ─── Workers-in-Training ─────────────────────────────────────────────────────

// ─── Sub-document types (shared by WiT and SoD full responses) ────────────────

export interface PastPlaceOfWorship {
  id?: string;
  date?: string;
  name?: string;
  address?: string;
}

export interface PastPositionHeld {
  id?: string;
  worshipPlace?: string;
  positionHeld?: string;
}

export interface Qualification {
  id?: string;
  date?: string;
  institution?: string;
  qualificationReceived?: string;
}

// ─── Workers-in-Training ──────────────────────────────────────────────────────

export interface WorkersInTrainingResponse {
  id: string;
  userId?: string;
  set?: string;
  admissionNo?: string;
  firstName: string;
  middleName?: string;
  lastName: string;
  maidenName?: string;
  email?: string;
  profilePictureUrl?: string;
  sex?: string;
  street?: string;
  city?: string;
  state?: string;
  country?: string;
  countryCode?: string;
  phoneNumber?: string;
  otherPhoneNumber?: string;
  dateOfBirth?: string;
  maritalStatus?: string;
  spouseName?: string;
  noOfChildren?: number;
  nextOfKinName?: string;
  nextOfKinRelationship?: string;
  nextOfKinPhoneNumber?: string;
  nextOfKinFullAddress?: string;
  occupation?: string;
  employer?: string;
  officeFullAddress?: string;
  officePhoneNumber?: string;
  officeEmail?: string;
  salvationDate?: string;
  salvationLocation?: string;
  waterBaptismDate?: string;
  waterBaptismLocation?: string;
  holySpiritBaptismDate?: string;
  holySpiritBaptismLocation?: string;
  reasonForLeavingPastChurch?: string;
  lifeCenterAttended?: string;
  nonRCCGChristianGroups?: string[];
  yourMinistry?: string;
  giftsManifesting?: string[];
  reasonForApplying?: string;
  consent?: boolean;
  officialRemarks?: string;
  graduationDate?: string;
  createdOn?: string;
}

/** Full single-record response — includes sub-document arrays */
export interface WorkersInTrainingFullResponse extends WorkersInTrainingResponse {
  baptismCertificateUrl?: string;
  pastPlaceOfWorships?: PastPlaceOfWorship[];
  pastPositionHeldList?: PastPositionHeld[];
  qualifications?: Qualification[];
}

export interface CreateWorkersInTrainingRequest {
  userId?: string;
  set?: string;
  firstName: string;
  middleName?: string;
  lastName: string;
  maidenName?: string;
  countryCode: string;
  phoneNumber: string;
  email?: string;
  profilePictureUrl?: string;
  sex?: string;
  street?: string;
  city?: string;
  state?: string;
  country?: string;
  otherPhoneNumber?: string;
  dateOfBirth?: string;
  noOfChildren?: number;
  spouseName?: string;
  maritalStatus?: string;
  nextOfKinName?: string;
  nextOfKinRelationship?: string;
  nextOfKinPhoneNumber?: string;
  nextOfKinFullAddress?: string;
  employer?: string;
  officeFullAddress?: string;
  officePhoneNumber?: string;
  officeEmail?: string;
  occupation?: string;
  salvationDate?: string;
  salvationLocation?: string;
  waterBaptismDate?: string;
  waterBaptismLocation?: string;
  holySpiritBaptismDate?: string;
  holySpiritBaptismLocation?: string;
  reasonForLeavingPastChurch?: string;
  lifeCenterAttended?: string;
  nonRCCGChristianGroups?: string[];
  yourMinistry?: string;
  giftsManifesting?: string[];
  reasonForApplying?: string;
  consent?: boolean;
  baptismCertificateUrl?: string;
  createPastPlaceOfWorshipRequests?: {
    date?: string;
    name?: string;
    address?: string;
  }[];
  createPositionHeldRequests?: {
    worshipPlace?: string;
    positionHeld?: string;
  }[];
  qualificationRequests?: {
    date?: string;
    institution?: string;
    qualificationReceived?: string;
  }[];
}

export async function getWorkersInTraining(
  pageNo = 0,
  pageSize = 20,
  set?: string,
): Promise<CustomPageResponse<WorkersInTrainingResponse>> {
  // Backend requires set as the first query param: ?set={set}&pageNo=0&pageSize=10
  const base = set
    ? `/api/v1/workers-in-training?set=${encodeURIComponent(set)}&pageNo=${pageNo}&pageSize=${pageSize}`
    : `/api/v1/workers-in-training?pageNo=${pageNo}&pageSize=${pageSize}`;
  return apiFetch<CustomPageResponse<WorkersInTrainingResponse>>(base);
}

export async function getWorkerInTraining(
  id: string,
): Promise<WorkersInTrainingFullResponse> {
  return apiFetch<WorkersInTrainingFullResponse>(
    `/api/v1/workers-in-training/${id}`,
  );
}

export async function searchWorkersInTraining(
  text: string,
  pageNo = 0,
  pageSize = 20,
  set?: string,
): Promise<CustomPageResponse<WorkersInTrainingResponse>> {
  const base = set
    ? `/api/v1/workers-in-training/search?set=${encodeURIComponent(set)}&pageNo=${pageNo}&pageSize=${pageSize}`
    : `/api/v1/workers-in-training/search?pageNo=${pageNo}&pageSize=${pageSize}`;
  return apiFetch<CustomPageResponse<WorkersInTrainingResponse>>(
    base,
    { method: "POST", body: JSON.stringify({ text }) },
  );
}

export async function createWorkerInTraining(
  body: CreateWorkersInTrainingRequest,
): Promise<WorkersInTrainingResponse> {
  return apiFetch<WorkersInTrainingResponse>("/api/v1/workers-in-training", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function markWorkersAsGraduated(
  ids: string[],
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(
    "/api/v1/workers-in-training/mark-as-graduated",
    {
      method: "POST",
      body: JSON.stringify({ ids }),
    },
  );
}

export async function giveOfficialRemark(
  id: string,
  text: string,
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(
    `/api/v1/workers-in-training/${id}/give-official-remark`,
    { method: "PATCH", body: JSON.stringify({ text }) },
  );
}

export async function deleteWorkersInTrainingBulk(
  ids: string[],
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>("/api/v1/workers-in-training", {
    method: "DELETE",
    body: JSON.stringify({ ids }),
  });
}

// ─── Audit Logs ────────────────────────────────────────────────────────────────

export interface AuditLogResponse {
  id: string;
  user: {
    id: string;
    firstName: string;
    middleName?: string;
    lastName: string;
    email: string;
    profilePictureUrl?: string;
    sex?: "FEMALE" | "MALE";
    street?: string;
    city?: string;
    state?: string;
    country?: string;
    countryCode?: string;
    phoneNumber?: string;
    dayOfBirth?: number;
    monthOfBirth?: number;
    yearOfBirth?: number;
    dayOfWedding?: number;
    monthOfWedding?: number;
    yearOfWedding?: number;
    maritalStatus?: "SINGLE" | "MARRIED" | "WIDOWED" | "DIVORCED";
    spouse?: string;
    couplePictureUrl?: string;
    occupation?: string;
    assignedFollowUp?: string;
    noOfCalls?: number;
    noOfVisits?: number;
  };
  userAgent: string;
  actionPerformed: string;
  actionPerformedSummary: string;
  module: string;
  location: string;
  isSuccessful: boolean;
  errorMessage?: string;
  createdOn: string;
}

export async function getAuditLogs(
  pageNo = 0,
  pageSize = 10,
): Promise<CustomPageResponse<AuditLogResponse>> {
  return apiFetch<CustomPageResponse<AuditLogResponse>>(
    `/api/v1/audit-logs?pageNo=${pageNo}&pageSize=${pageSize}`,
  );
}

export async function searchAuditLogs(
  text: string,
  pageNo = 0,
  pageSize = 10,
): Promise<CustomPageResponse<AuditLogResponse>> {
  return apiFetch<CustomPageResponse<AuditLogResponse>>(
    `/api/v1/audit-logs/search?pageNo=${pageNo}&pageSize=${pageSize}`,
    {
      method: "POST",
      body: JSON.stringify({ text }),
    },
  );
}

export async function getAuditLogsInTimeframe(
  startTime: string,
  endTime: string,
  pageNo = 0,
  pageSize = 10,
): Promise<CustomPageResponse<AuditLogResponse>> {
  return apiFetch<CustomPageResponse<AuditLogResponse>>(
    `/api/v1/audit-logs/timeframe?startTime=${encodeURIComponent(startTime)}&endTime=${encodeURIComponent(endTime)}&pageNo=${pageNo}&pageSize=${pageSize}`,
  );
}

export async function searchAuditLogsInTimeframe(
  text: string,
  startTime: string,
  endTime: string,
  pageNo = 0,
  pageSize = 10,
): Promise<CustomPageResponse<AuditLogResponse>> {
  return apiFetch<CustomPageResponse<AuditLogResponse>>(
    `/api/v1/audit-logs/timeframe/search?startTime=${encodeURIComponent(startTime)}&endTime=${encodeURIComponent(endTime)}&pageNo=${pageNo}&pageSize=${pageSize}`,
    {
      method: "POST",
      body: JSON.stringify({ text }),
    },
  );
}

/**
 * Upload a profile picture and return the hosted URL.
 * Uses /api/v1/media with category IMAGES — the backend-supported enum value
 * for image uploads (SERMON, PODCAST, VIDEOS, IMAGES, THUMBNAIL).
 */
export async function uploadProfilePicture(file: File): Promise<string> {
  const result = await uploadMedia({
    title: `profile-${Date.now()}`,
    category: "IMAGES",
    file,
  });
  const photoUrl = result.displayUrl ?? result.url;
  if (!photoUrl)
    throw new Error(
      "Photo uploaded but no URL was returned. Please try again.",
    );
  return photoUrl;
}

// ─── Announcements ────────────────────────────────────────────────────────────

export interface CreateAnnouncementRequest {
  subject: string;
  content: string;
  submittedBy?: string;
  startDate?: string;
  endDate?: string;
}

export interface AnnouncementResponse {
  id: string;
  subject: string;
  content: string;
  submittedBy?: {
    id: string;
    firstName?: string;
    lastName?: string;
    email?: string;
  };
  announcementStatus: "RECEIVED" | "APPROVED" | "DECLINED";
  reasonForDecline?: string;
  startDate?: string;
  endDate?: string;
  createdOn?: string;
}

export interface SystemSettings {
  noOfDaysBeforeTriggeringFollowup: number;
  announcementDeadline: string;
  memberPerFollowupPersonnel: number;
}

export async function getSystemSettings(): Promise<SystemSettings> {
  return apiFetch<SystemSettings>("/api/v1/settings");
}

export async function updateSystemSettings(
  data: SystemSettings,
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>("/api/v1/settings", {
    method: "POST",
    body: JSON.stringify(data),
  });
}

export async function getAnnouncements(
  pageNo = 0,
  pageSize = 20,
  status?: string,
): Promise<CustomPageResponse<AnnouncementResponse>> {
  const qs = status ? `&status=${encodeURIComponent(status)}` : "";
  return apiFetch<CustomPageResponse<AnnouncementResponse>>(
    `/api/v1/announcements?pageNo=${pageNo}&pageSize=${pageSize}${qs}`,
  );
}

export async function createAnnouncement(
  data: CreateAnnouncementRequest,
): Promise<AnnouncementResponse> {
  return apiFetch<AnnouncementResponse>("/api/v1/announcements", {
    method: "POST",
    body: JSON.stringify(data),
  });
}

export async function approveAnnouncements(
  ids: string[],
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>("/api/v1/announcements/approve", {
    method: "POST",
    body: JSON.stringify({ ids }),
  });
}

export async function declineAnnouncement(
  id: string,
  text: string,
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(`/api/v1/announcements/${id}/decline`, {
    method: "PUT",
    body: JSON.stringify({ text }),
  });
}

// searchEMembers and searchMembers are declared earlier in this file.

// ─── School of Disciples (SOD) ───────────────────────────────────────────────

export interface SodAttendanceRecord {
  classNumber: number;
  date?: string;
  markedBy?: string;
  markedOn?: string;
}

export interface SchoolOfDisciplesResponse {
  id: string;
  // SoD church identifiers
  admissionNo?: string;
  set?: string;
  region?: string;
  province?: string;
  centre?: string;
  // Personal
  firstName?: string;
  middleName?: string;
  lastName?: string;
  email?: string;
  profilePictureUrl?: string;
  sex?: string;
  dateOfBirth?: string;
  nationality?: string;
  homeTown?: string;
  stateOfOrigin?: string;
  countryCode?: string;
  phoneNumber?: string;
  // Address
  street?: string;
  city?: string;
  state?: string;
  country?: string;
  // Work
  occupation?: string;
  officeFullAddress?: string;
  // Marital
  maritalStatus?: string;
  spouseName?: string;
  spousePhoneNumber?: string;
  spouseOccupation?: string;
  noOfChildren?: number;
  // Faith
  salvationDate?: string;
  salvationLocation?: string;
  waterBaptismDate?: string;
  waterBaptismLocation?: string;
  holySpiritBaptismDate?: string;
  holySpiritBaptismLocation?: string;
  // Parish info
  currentParishPastorName?: string;
  currentParishPastorPhoneNumber?: string;
  activityInCurrentParish?: string;
  // Programme
  hasAnotherSimultaneousProgram?: boolean;
  otherInformation?: string;
  // Admin
  consent?: boolean;
  officialRemarks?: string;
  graduationDate?: string;
  paidForForm?: boolean;
  feesPaid?: number;
  createdOn?: string;
  // Attendance tracking
  classAttendance?: SodAttendanceRecord[];
  examAttendance?: SodAttendanceRecord[];
}

/** Full single-record response — includes sub-document arrays */
export interface SchoolOfDiscipleFullResponse extends SchoolOfDisciplesResponse {
  pastPlaceOfWorships?: PastPlaceOfWorship[];
  pastPositionHeldList?: PastPositionHeld[];
  qualifications?: Qualification[];
}

export interface CreateSchoolOfDisciplesRequest {
  // Church location identifiers (all required by backend)
  set?: string;
  region?: string;
  province?: string;
  centre?: string;
  // Personal
  firstName: string;
  middleName?: string;
  lastName: string;
  countryCode: string;
  phoneNumber: string;
  email?: string;
  sex?: string;
  profilePictureUrl?: string;
  dateOfBirth?: string;
  maritalStatus?: string;
  spouseName?: string;
  spousePhoneNumber?: string;
  spouseOccupation?: string;
  noOfChildren?: number;
  nationality?: string;
  homeTown?: string;
  stateOfOrigin?: string;
  // Address
  street?: string;
  city?: string;
  state?: string;
  country?: string;
  // Work
  occupation?: string;
  officeFullAddress?: string;
  // Faith history
  salvationDate?: string;
  salvationLocation?: string;
  waterBaptismDate?: string;
  waterBaptismLocation?: string;
  holySpiritBaptismDate?: string;
  holySpiritBaptismLocation?: string;
  // Current parish
  currentParishPastorName?: string;
  currentParishPastorPhoneNumber?: string;
  activityInCurrentParish?: string;
  createPastPlaceOfWorshipRequests?: {
    date?: string;
    name?: string;
    address?: string;
  }[];
  createPositionHeldRequests?: {
    worshipPlace?: string;
    positionHeld?: string;
  }[];
  qualificationRequests?: {
    date?: string;
    institution?: string;
    qualificationReceived?: string;
  }[];
  // Misc
  hasAnotherSimultaneousProgram?: boolean;
  otherInformation?: string;
  consent?: boolean;
}

export async function getSchoolOfDisciples(
  pageNo = 0,
  pageSize = 20,
  set?: string,
): Promise<CustomPageResponse<SchoolOfDisciplesResponse>> {
  // Backend confirmed: the `set` param is required for data to be returned.
  // Without it the endpoint returns an empty list.
  const qs = set ? `&set=${encodeURIComponent(set)}` : "";
  return apiFetch<CustomPageResponse<SchoolOfDisciplesResponse>>(
    `/api/v1/school-of-disciples?pageNo=${pageNo}&pageSize=${pageSize}${qs}`,
  );
}

export async function getSchoolOfDisciple(
  id: string,
): Promise<SchoolOfDiscipleFullResponse> {
  return apiFetch<SchoolOfDiscipleFullResponse>(
    `/api/v1/school-of-disciples/${id}`,
  );
}

export async function searchSchoolOfDisciples(
  text: string,
  pageNo = 0,
  pageSize = 20,
  set?: string,
): Promise<CustomPageResponse<SchoolOfDisciplesResponse>> {
  const qs = set ? `&set=${encodeURIComponent(set)}` : "";
  return apiFetch<CustomPageResponse<SchoolOfDisciplesResponse>>(
    `/api/v1/school-of-disciples/search?pageNo=${pageNo}&pageSize=${pageSize}${qs}`,
    { method: "POST", body: JSON.stringify({ text }) },
  );
}

export async function createSchoolOfDisciple(
  body: CreateSchoolOfDisciplesRequest,
): Promise<SchoolOfDisciplesResponse> {
  return apiFetch<SchoolOfDisciplesResponse>("/api/v1/school-of-disciples", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function markSodAsGraduated(
  ids: string[],
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(
    "/api/v1/school-of-disciples/mark-as-graduated",
    {
      method: "POST",
      body: JSON.stringify({ ids }),
    },
  );
}

export async function giveSodOfficialRemark(
  id: string,
  text: string,
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(
    `/api/v1/school-of-disciples/${id}/give-official-remark`,
    { method: "PATCH", body: JSON.stringify({ text }) },
  );
}

export async function deleteSodBulk(
  ids: string[],
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>("/api/v1/school-of-disciples", {
    method: "DELETE",
    body: JSON.stringify({ ids }),
  });
}

// markSodClassAttendance / markSodExamAttendance removed — those endpoints do not
// exist in the backend.  Use createAttendanceRecord() (attendance-sheets API) instead.

// ─── Report / Statistics Endpoints ──────────────────────────────────────────

export interface FeatureColumn {
  feature: string;
  totalCount: number;
}
export interface FeatureStatResponse {
  columns: FeatureColumn[];
}
export interface CountStatisticsResponse {
  totalCount: number;
}
export interface PercentStatisticsResponse {
  /** Swagger field name from backend */
  totalPercent?: number;
  /** Alias kept for call-site compat */
  percentage?: number;
  count?: number;
}

export async function getTotalMembers(): Promise<CountStatisticsResponse> {
  return apiFetch<CountStatisticsResponse>("/api/v1/users/total-members");
}

export async function getTotalMembersInPeriod(
  startTime: string,
  endTime: string,
): Promise<CountStatisticsResponse> {
  return apiFetch<CountStatisticsResponse>(
    `/api/v1/users/total-created-members?startTime=${encodeURIComponent(startTime)}&endTime=${encodeURIComponent(endTime)}`,
  );
}

export async function getTotalFirstTimersInPeriod(
  startTime: string,
  endTime: string,
): Promise<CountStatisticsResponse> {
  return apiFetch<CountStatisticsResponse>(
    `/api/v1/users/total-first-timers?startTime=${encodeURIComponent(startTime)}&endTime=${encodeURIComponent(endTime)}`,
  );
}

export async function getTotalSecondTimersInPeriod(
  startTime: string,
  endTime: string,
): Promise<CountStatisticsResponse> {
  return apiFetch<CountStatisticsResponse>(
    `/api/v1/users/total-second-timers?startTime=${encodeURIComponent(startTime)}&endTime=${encodeURIComponent(endTime)}`,
  );
}

export async function getTotalNewConvertsInPeriod(
  startTime: string,
  endTime: string,
): Promise<CountStatisticsResponse> {
  return apiFetch<CountStatisticsResponse>(
    `/api/v1/new-converts/total-new-converts?startTime=${encodeURIComponent(startTime)}&endTime=${encodeURIComponent(endTime)}`,
  );
}

export async function getUrgentFollowup(
  pageNo = 0,
  pageSize = 20,
): Promise<CustomPageResponse<UserBasicResponse>> {
  return apiFetch<CustomPageResponse<UserBasicResponse>>(
    `/api/v1/users/urgent-followup?pageNo=${pageNo}&pageSize=${pageSize}`,
  );
}

export async function getVisitingVsNotVisiting(
  startTime: string,
  endTime: string,
): Promise<FeatureStatResponse> {
  return apiFetch<FeatureStatResponse>(
    `/api/v1/users/visiting-vs-not-visiting?startTime=${encodeURIComponent(startTime)}&endTime=${encodeURIComponent(endTime)}`,
  );
}

export async function getServiceSectionsStats(
  startTime: string,
  endTime: string,
): Promise<FeatureStatResponse> {
  return apiFetch<FeatureStatResponse>(
    `/api/v1/users/service-sections-statistics-count?startTime=${encodeURIComponent(startTime)}&endTime=${encodeURIComponent(endTime)}`,
  );
}

export async function getMediumOfInvitationStats(
  startTime: string,
  endTime: string,
): Promise<FeatureStatResponse> {
  return apiFetch<FeatureStatResponse>(
    `/api/v1/users/medium-of-invitation-statistics-count?startTime=${encodeURIComponent(startTime)}&endTime=${encodeURIComponent(endTime)}`,
  );
}

export async function getMaleVsFemale(
  startTime: string,
  endTime: string
): Promise<FeatureStatResponse> {
  return apiFetch<FeatureStatResponse>(
    `/api/v1/users/male-vs-female?startTime=${encodeURIComponent(startTime)}&endTime=${encodeURIComponent(endTime)}`
  );
}

export async function getGuestConversionStatistics(
  startTime: string,
  endTime: string
): Promise<FeatureStatResponse> {
  return apiFetch<FeatureStatResponse>(
    `/api/v1/users/guest-conversion-statistics?startTime=${encodeURIComponent(startTime)}&endTime=${encodeURIComponent(endTime)}`
  );
}

export async function getFirstTimerToSecondTimerRate(
  startTime: string,
  endTime: string
): Promise<PercentStatisticsResponse> {
  return apiFetch<PercentStatisticsResponse>(
    `/api/v1/users/first-timer-to-second-timer-rate?startTime=${encodeURIComponent(startTime)}&endTime=${encodeURIComponent(endTime)}`
  );
}

export async function getFirstTimerToMemberRate(
  startTime: string,
  endTime: string
): Promise<PercentStatisticsResponse> {
  return apiFetch<PercentStatisticsResponse>(
    `/api/v1/users/first-timer-to-member-rate?startTime=${encodeURIComponent(startTime)}&endTime=${encodeURIComponent(endTime)}`
  );
}

export async function getInactiveMemberStatistics(
  anyTime: string
): Promise<FeatureStatResponse> {
  return apiFetch<FeatureStatResponse>(
    `/api/v1/users/inactive-member-statistics?anyTime=${encodeURIComponent(anyTime)}`
  );
}

export async function getBirthdayStatistics(): Promise<FeatureStatResponse> {
  return apiFetch<FeatureStatResponse>("/api/v1/users/birthday-statistics");
}

export async function getWeddingStatistics(): Promise<FeatureStatResponse> {
  return apiFetch<FeatureStatResponse>("/api/v1/users/wedding-statistics");
}

export async function getTotalFiveGroups(): Promise<FeatureStatResponse> {
  return apiFetch<FeatureStatResponse>("/api/v1/groups/total-five-groups");
}

export async function getBelieverClassStageStatistics(
  startTime: string,
  endTime: string
): Promise<FeatureStatResponse> {
  return apiFetch<FeatureStatResponse>(
    `/api/v1/new-converts/believer-class-stage-statistics?startTime=${encodeURIComponent(startTime)}&endTime=${encodeURIComponent(endTime)}`
  );
}

export async function getCelebrationVsTestimony(
  anyTime: string
): Promise<unknown[]> {
  return apiFetch<unknown[]>(
    `/api/v1/testimonies/celebration-vs-testimony?anyTime=${encodeURIComponent(anyTime)}`
  );
}

export async function getTotalSpecialEvents(
  startTime: string,
  endTime: string
): Promise<CountStatisticsResponse> {
  return apiFetch<CountStatisticsResponse>(
    `/api/v1/events/total-special-events?startTime=${encodeURIComponent(startTime)}&endTime=${encodeURIComponent(endTime)}`
  );
}

// ─── Training Events ──────────────────────────────────────────────────────────

export interface TrainingEventResponse {
  id: string;
  trainingCategory?:
    | "BAPTISM"
    | "WORKERS_IN_TRAINING"
    | "SCHOOL_OF_DISCIPLES"
    | "SCHOOL_OF_MINISTRY";
  name?: string;
  date?: string;
  teacher?: string;
  location?: string;
  isExam?: boolean;
  set?: string;
  createdOn?: string;
}

export interface CreateTrainingEventRequest {
  trainingCategory: string;
  name: string;
  teacher?: string;
  date: string;
  location?: string;
  isExam?: boolean;
  set?: string;
}

export async function getTrainingEvents(
  category?: string,
  set?: string,
): Promise<TrainingEventResponse[]> {
  const params = new URLSearchParams();
  if (category) params.set("category", category);
  if (set) params.set("set", set);
  return apiFetch<TrainingEventResponse[]>(`/api/v1/training-events?${params}`);
}

export async function getTrainingEvent(
  id: string,
): Promise<TrainingEventResponse> {
  return apiFetch<TrainingEventResponse>(`/api/v1/training-events/${id}`);
}

export async function createTrainingEvent(
  body: CreateTrainingEventRequest,
): Promise<TrainingEventResponse> {
  return apiFetch<TrainingEventResponse>("/api/v1/training-events", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function updateTrainingEvent(
  id: string,
  body: CreateTrainingEventRequest,
): Promise<TrainingEventResponse> {
  return apiFetch<TrainingEventResponse>(`/api/v1/training-events/${id}`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

export async function deleteTrainingEvent(
  id: string,
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(`/api/v1/training-events/${id}`, {
    method: "DELETE",
  });
}

// ─── Online exams ─────────────────────────────────────────────────────────────

export type ExamQuestionType = "OBJECTIVE";

export interface ExamSetupResponse {
  id: string;
  trainingEventId?: string;
  title?: string;
  instructions?: string;
  trainingCategory?: string;
  allowedStudents?: string[];
  isOpen?: boolean;
  duration?: number;
  /** The mark the exam is scored out of; the score is a percentage when this is not set. */
  totalAvailableScore?: number | null;
  createdOn?: string;
}

export interface CreateExamSetupRequest {
  trainingEventId: string;
  title: string;
  instructions?: string;
  trainingCategory: string;
  allowedStudents: string[];
  duration: number;
  totalAvailableScore?: number;
}

export interface ExamQuestionOption {
  id: string;
  position?: number;
  optionText?: string;
}

export interface ExamQuestionResponse {
  id: string;
  examId?: string;
  question?: string;
  position?: number;
  questionType?: ExamQuestionType;
  options?: ExamQuestionOption[];
  correctOption?: string;
}

export interface CreateExamQuestionRequest {
  question: string;
  questionType: ExamQuestionType;
  options?: string[];
  correctOption?: string;
}

export async function createExamSetup(body: CreateExamSetupRequest): Promise<ExamSetupResponse> {
  return apiFetch<ExamSetupResponse>("/api/v1/exam-setups", { method: "POST", body: JSON.stringify(body) });
}

export async function getExamSetups(pageNo = 0, pageSize = 50): Promise<CustomPageResponse<ExamSetupResponse>> {
  return apiFetch<CustomPageResponse<ExamSetupResponse>>(`/api/v1/exam-setups?pageNo=${pageNo}&pageSize=${pageSize}`);
}

export async function updateExamSetup(
  id: string,
  body: { title: string; instructions?: string; duration: number; totalAvailableScore?: number },
): Promise<ExamSetupResponse> {
  return apiFetch<ExamSetupResponse>(`/api/v1/exam-setups/${id}`, { method: "PUT", body: JSON.stringify(body) });
}

export async function deleteExamSetup(id: string): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(`/api/v1/exam-setups/${id}`, { method: "DELETE" });
}

export async function openExamSetup(id: string): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(`/api/v1/exam-setups/${id}/open`, { method: "PATCH" });
}

export async function closeExamSetup(id: string): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(`/api/v1/exam-setups/${id}/close`, { method: "PATCH" });
}

export async function updateExamAllowedStudents(id: string, ids: string[]): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(`/api/v1/exam-setups/${id}/allowed-students`, { method: "PUT", body: JSON.stringify({ ids }) });
}

export async function getExamQuestions(examId: string, pageNo = 0, pageSize = 100): Promise<CustomPageResponse<ExamQuestionResponse>> {
  return apiFetch<CustomPageResponse<ExamQuestionResponse>>(`/api/v1/exam-questions/${examId}?pageNo=${pageNo}&pageSize=${pageSize}`);
}

export async function createExamQuestions(examSetupId: string, examQuestionRequests: CreateExamQuestionRequest[]): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>("/api/v1/exam-questions", { method: "POST", body: JSON.stringify({ examSetupId, examQuestionRequests }) });
}

export interface ExamAnswerResponse {
  id: string;
  questionId: string;
  studentId?: string;
  /** the text of the option the student chose */
  text?: string;
}

export async function getExamStudentAnswers(examId: string, studentId: string): Promise<ExamAnswerResponse[]> {
  return apiFetch<ExamAnswerResponse[]>(`/api/v1/exam-answers/${examId}/student/${studentId}`);
}

export async function updateExamQuestionText(id: string, text: string): Promise<ExamQuestionResponse> {
  return apiFetch<ExamQuestionResponse>(`/api/v1/exam-questions/${id}`, { method: "PUT", body: JSON.stringify({ text }) });
}

export async function updateExamQuestionCorrectOption(id: string, text: string): Promise<ExamQuestionResponse> {
  return apiFetch<ExamQuestionResponse>(`/api/v1/exam-questions/${id}/correct-option`, { method: "PUT", body: JSON.stringify({ text }) });
}

export async function deleteExamQuestion(id: string): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(`/api/v1/exam-questions/${id}`, { method: "DELETE" });
}

// ─── Attendance Sheets ────────────────────────────────────────────────────────

export interface StudentAttendance {
  firstName?: string;
  middleName?: string;
  lastName?: string;
  admissionNo?: string;
  profilePictureUrl?: string;
  /** Swagger: { attendanceId, trainingEventName } per AttendanceSheetResponse schema */
  attendances?: { attendanceId?: string; trainingEventName?: string }[];
}

export interface AttendanceSheetResponse {
  set?: string;
  studentAttendances?: StudentAttendance[];
}

export async function getAttendanceSheet(
  category: string,
  set: string,
): Promise<AttendanceSheetResponse> {
  return apiFetch<AttendanceSheetResponse>(
    `/api/v1/attendance-sheets/attendance-sheet?category=${encodeURIComponent(category)}&set=${encodeURIComponent(set)}`,
  );
}

export async function createAttendanceRecord(body: {
  trainingEventId: string;
  admissionNumber: string;
  category: string;
}): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>("/api/v1/attendance-sheets", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function deleteAttendanceSheet(
  id: string,
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(`/api/v1/attendance-sheets/${id}`, {
    method: "DELETE",
  });
}

// ─── Score Sheets ─────────────────────────────────────────────────────────────

export interface CreateScoreRequest {
  trainingEventName: string;
  set: string;
  admissionNumber: string;
  score: number;
}

export interface ScoreSheetResponse {
  id?: string;
  category?: string;
  set?: string;
  admissionNumber?: string;
  score?: number;
  trainingEventName?: string;
}

export async function getScoreBroadsheet(
  category: string,
  set: string,
): Promise<unknown> {
  return apiFetch<unknown>(
    `/api/v1/score-sheets/broadsheet?category=${encodeURIComponent(category)}&set=${encodeURIComponent(set)}`,
  );
}

export async function uploadScoreSheet(body: {
  category: string;
  createScoreRequests: CreateScoreRequest[];
}): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>("/api/v1/score-sheets/upload", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

/** Swagger: PUT /api/v1/score-sheets/{id}?score=X  — score is a query param, not body */
export async function updateScoreSheet(
  id: string,
  score: number,
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(`/api/v1/score-sheets/${id}?score=${score}`, {
    method: "PUT",
  });
}

export async function deleteScoreSheet(
  id: string,
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(`/api/v1/score-sheets/${id}`, {
    method: "DELETE",
  });
}

// ─── School of Disciples — extra endpoints ────────────────────────────────────

export async function updateSodAdmissionNumber(
  id: string,
  admissionNumber: string,
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(
    `/api/v1/school-of-disciples/${id}/admission-number?admissionNumber=${encodeURIComponent(admissionNumber)}`,
    { method: "PUT" },
  );
}

export async function updateSodFeesPaid(
  id: string,
  feesPaid: number,
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(
    `/api/v1/school-of-disciples/${id}/fees-paid?feesPaid=${feesPaid}`,
    { method: "PUT" },
  );
}

export async function markSodFormAsPaid(
  ids: string[],
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(
    "/api/v1/school-of-disciples/mark-form-as-paid",
    {
      method: "POST",
      body: JSON.stringify({ ids }),
    },
  );
}

export async function getSodNewConvert(
  id: string,
): Promise<NewConvertResponse[]> {
  return apiFetch<NewConvertResponse[]>(
    `/api/v1/school-of-disciples/${id}/new-convert`,
  );
}

export interface SetupNewConvertRequest {
  firstName?: string;
  middleName?: string;
  lastName?: string;
  countryCode?: string;
  phoneNumber?: string;
  email?: string;
  sex?: string;
  street?: string;
  city?: string;
  state?: string;
  country?: string;
  eventId?: string;
  profilePictureUrl?: string;
}

export async function updateSodNewConvert(
  id: string,
  body: SetupNewConvertRequest,
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(
    `/api/v1/school-of-disciples/${id}/new-convert`,
    {
      method: "PUT",
      body: JSON.stringify(body),
    },
  );
}

export async function deleteSodNewConvert(
  id: string,
  newConvertId: string,
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(
    `/api/v1/school-of-disciples/${id}/new-convert/${newConvertId}`,
    { method: "DELETE" },
  );
}

// ─── New Converts — extra endpoints ──────────────────────────────────────────

export async function updateNewConvert(
  id: string,
  body: SetupNewConvertRequest,
): Promise<NewConvertResponse> {
  return apiFetch<NewConvertResponse>(`/api/v1/new-converts/${id}`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

export async function bulkCreateNewConverts(
  body: SetupNewConvertRequest[],
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>("/api/v1/new-converts/bulk-create", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function searchNewConverts(
  text: string,
  pageNo = 0,
  pageSize = 20,
): Promise<CustomPageResponse<NewConvertResponse>> {
  return findInList(getNewConverts, text, pageNo, pageSize);
}

// ─── Users — extra endpoints ──────────────────────────────────────────────────

export async function getUsersByIds(ids: string[]): Promise<UserResponse[]> {
  return apiFetch<UserResponse[]>("/api/v1/users/bulk-ids", {
    method: "POST",
    body: JSON.stringify({ ids }),
  });
}

export async function searchAllUsers(
  text: string,
  pageNo = 0,
  pageSize = 20,
): Promise<CustomPageResponse<UserResponse>> {
  return findUsers(text, pageNo, pageSize);
}

// ─── Celebrations — extra endpoints ──────────────────────────────────────────

export async function searchCelebrations(
  text: string,
  status?: string,
  pageNo = 0,
  pageSize = 20,
): Promise<CustomPageResponse<CelebrationResponse>> {
  const params = new URLSearchParams({
    pageNo: String(pageNo),
    pageSize: String(pageSize),
  });
  if (status) params.set("status", status);
  return apiFetch<CustomPageResponse<CelebrationResponse>>(
    `/api/v1/celebrations/search?${params}`,
    { method: "POST", body: JSON.stringify({ text }) },
  );
}

// ─── Requests — search ────────────────────────────────────────────────────────

export async function searchRequests(
  text: string,
  status?: string,
  pageNo = 0,
  pageSize = 20,
): Promise<CustomPageResponse<RequestResponse>> {
  const params = new URLSearchParams({
    pageNo: String(pageNo),
    pageSize: String(pageSize),
  });
  if (status) params.set("status", status);
  return apiFetch<CustomPageResponse<RequestResponse>>(
    `/api/v1/requests/search?${params}`,
    { method: "POST", body: JSON.stringify({ text }) },
  );
}

// ─── Groups — bulk create ─────────────────────────────────────────────────────

export async function bulkCreateGroups(
  body: CreateGroupRequest[],
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>("/api/v1/groups/bulk-create", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

// ─── Announcements — read ─────────────────────────────────────────────────────

export async function getReadAnnouncements(): Promise<AnnouncementResponse[]> {
  return apiFetch<AnnouncementResponse[]>("/api/v1/announcements/read");
}


// ─── School of Ministry ──────────────────────────────────────────────────────

export interface SchoolOfMinistryResponse {
  id: string;
  userId?: string;
  set?: string;
  firstName?: string;
  middleName?: string;
  lastName?: string;
  sex?: string;
  dateOfBirth?: string;
  maritalStatus?: string;
  noOfChildren?: number;
  spouseName?: string;
  countryCode?: string;
  phoneNumber?: string;
  street?: string;
  city?: string;
  state?: string;
  country?: string;
  occupation?: string;
  placeOfWork?: string;
  officePhoneNumber?: string;
  officeFullAddress?: string;
  /** Not in Swagger schema — backend does not currently store this field */
  profilePictureUrl?: string;
  salvationDate?: string;
  salvationLocation?: string;
  waterBaptismDate?: string;
  waterBaptismLocation?: string;
  holySpiritBaptismDate?: string;
  holySpiritBaptismLocation?: string;
  goneThroughNewConverts?: boolean;
  otherInformation?: string;
  consent?: boolean;
  officialRemarks?: string;
  reasonsForApplying?: string[];
  feesPaid?: number;
  graduationDate?: string;
  createdOn?: string;
}

export interface SchoolOfMinistryFullResponse extends SchoolOfMinistryResponse {
  qualifications?: { id?: string; institution?: string; date?: string; qualificationReceived?: string }[];
  pastPlaceOfWorships?: { id?: string; name?: string; address?: string; date?: string }[];
  studentDepartments?: { id?: string; name?: string; date?: string }[];
}

export interface CreateSchoolOfMinistryRequest {
  set?: string;
  userId?: string;
  firstName: string;
  middleName?: string;
  lastName: string;
  sex?: string;
  dateOfBirth?: string;
  maritalStatus?: string;
  noOfChildren?: number;
  spouseName?: string;
  countryCode: string;
  phoneNumber: string;
  street?: string;
  city?: string;
  state?: string;
  country?: string;
  occupation?: string;
  placeOfWork?: string;
  officePhoneNumber?: string;
  officeFullAddress?: string;
  /** Not in Swagger schema — backend ignores this field; kept for future backend support */
  profilePictureUrl?: string;
  salvationDate?: string;
  salvationLocation?: string;
  waterBaptismDate?: string;
  waterBaptismLocation?: string;
  holySpiritBaptismDate?: string;
  holySpiritBaptismLocation?: string;
  goneThroughNewConverts?: boolean;
  otherInformation?: string;
  consent?: boolean;
  qualificationRequests?: { institution?: string; date?: string; qualificationReceived?: string }[];
  createPastPlaceOfWorshipRequests?: { name?: string; address?: string; date?: string }[];
  createStudentDepartmentRequests?: { name?: string; date?: string }[];
  reasonsForApplying?: string[];
}

export async function getSchoolOfMinistries(
  pageNo = 0,
  pageSize = 20,
  set?: string,
): Promise<CustomPageResponse<SchoolOfMinistryResponse>> {
  // Backend requires the `set` param (year string, e.g. "2026") — without it
  // the endpoint returns an empty list.
  const qs = set ? `&set=${encodeURIComponent(set)}` : "";
  return apiFetch<CustomPageResponse<SchoolOfMinistryResponse>>(
    `/api/v1/school-of-ministries?pageNo=${pageNo}&pageSize=${pageSize}${qs}`,
  );
}

export async function getSchoolOfMinistry(
  id: string,
): Promise<SchoolOfMinistryFullResponse> {
  return apiFetch<SchoolOfMinistryFullResponse>(
    `/api/v1/school-of-ministries/${id}`,
  );
}

export async function searchSchoolOfMinistries(
  text: string,
  pageNo = 0,
  pageSize = 20,
  set?: string,
): Promise<CustomPageResponse<SchoolOfMinistryResponse>> {
  const qs = set ? `&set=${encodeURIComponent(set)}` : "";
  return apiFetch<CustomPageResponse<SchoolOfMinistryResponse>>(
    `/api/v1/school-of-ministries/search?pageNo=${pageNo}&pageSize=${pageSize}${qs}`,
    { method: "POST", body: JSON.stringify({ text }) },
  );
}

export async function createSchoolOfMinistry(
  body: CreateSchoolOfMinistryRequest,
): Promise<SchoolOfMinistryResponse> {
  return apiFetch<SchoolOfMinistryResponse>("/api/v1/school-of-ministries", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function giveSomOfficialRemark(
  id: string,
  text: string,
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(
    `/api/v1/school-of-ministries/${id}/give-official-remark`,
    { method: "PATCH", body: JSON.stringify({ text }) },
  );
}

// ─── Marketplace (Products) ───────────────────────────────────────────────────

export type ProductCategory = "BOOK" | "ELECTRONICS" | "COOKING_UTENSILS" | "AUTOMOBILE" | "WEARS";

export interface ProductResponse {
  id: string;
  name: string;
  price?: number;
  quantityLeft?: number;
  owner?: {
    id: string;
    firstName?: string;
    middleName?: string;
    lastName?: string;
    email?: string;
    phoneNumber?: string;
    profilePictureUrl?: string;
  };
  isApproved?: boolean;
  images?: string[];
  description?: string;
  otherInformation?: string;
  tags?: string[];
  productCategory?: ProductCategory;
  averageRating?: number;
  createdOn?: string;
  updatedOn?: string;
}

export interface CreateProductRequest {
  name: string;
  description?: string;
  owner?: string;
  price?: number;
  images?: string[];
  quantityLeft?: number;
  otherInformation?: string;
  tags?: string[];
  category?: string;
}

export interface UpdateProductRequest {
  name?: string;
  description?: string;
  owner?: string;
  price?: number;
  images?: string[];
  otherInformation?: string;
  tags?: string[];
  category?: string;
}

export async function getProducts(
  pageNo = 0,
  pageSize = 20,
): Promise<CustomPageResponse<ProductResponse>> {
  return apiFetch<CustomPageResponse<ProductResponse>>(
    `/api/v1/products?pageNo=${pageNo}&pageSize=${pageSize}`,
  );
}

/**
 * There is no GET /api/v1/products/{id} endpoint in Swagger
 * (the backend only accepts PUT and PATCH on that path).
 * Strategy:
 *  1. Check sessionStorage for a previously-cached copy (set by the listing page).
 *  2. Fallback: search by fetching all products (up to 200) and find by ID.
 */
export async function getProduct(id: string): Promise<ProductResponse> {
  if (typeof window !== "undefined") {
    const cached = sessionStorage.getItem(`product_${id}`);
    if (cached) {
      try { return JSON.parse(cached) as ProductResponse; } catch {}
    }
  }
  const page = await apiFetch<CustomPageResponse<ProductResponse>>(
    `/api/v1/products?pageNo=0&pageSize=200`,
  );
  const found = (page.content ?? []).find((p) => p.id === id);
  if (!found) throw new Error("Product not found.");
  return found;
}

export async function createProduct(
  body: CreateProductRequest,
): Promise<ProductResponse> {
  return apiFetch<ProductResponse>("/api/v1/products", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function updateProduct(
  id: string,
  body: UpdateProductRequest,
): Promise<ProductResponse> {
  return apiFetch<ProductResponse>(`/api/v1/products/${id}`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

export async function deleteProduct(id: string): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>("/api/v1/products", {
    method: "DELETE",
    body: JSON.stringify({ ids: [id] }),
  });
}

export async function searchProducts(
  query: string,
  pageNo = 0,
  pageSize = 20,
): Promise<CustomPageResponse<ProductResponse>> {
  return apiFetch<CustomPageResponse<ProductResponse>>(
    `/api/v1/products/search?pageNo=${pageNo}&pageSize=${pageSize}`,
    { method: "POST", body: JSON.stringify({ text: query }) },
  );
}

export async function approveProducts(ids: string[]): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>("/api/v1/products/approve", {
    method: "POST",
    body: JSON.stringify({ ids }),
  });
}

export interface FilterRequest {
  text?: string;
  fromQuantity?: number;
  toQuantity?: number;
  fromAmount?: number;
  toAmount?: number;
  ownerId?: string;
  category?: string;
}

export async function filterApprovedProducts(
  filter: FilterRequest,
  pageNo = 0,
  pageSize = 20,
): Promise<CustomPageResponse<ProductResponse>> {
  return apiFetch<CustomPageResponse<ProductResponse>>(
    `/api/v1/products/filter-approved?pageNo=${pageNo}&pageSize=${pageSize}`,
    { method: "POST", body: JSON.stringify(filter) },
  );
}

/** PATCH /api/v1/products/{id}?quantity=X — update product quantity */
export async function updateProductQuantity(
  id: string,
  quantity: number,
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(
    `/api/v1/products/${id}?quantity=${quantity}`,
    { method: "PATCH" },
  );
}

export interface GiveProductFeedbackRequest {
  comment?: string;
  rating?: number;
}

export async function giveProductFeedback(
  id: string,
  body: GiveProductFeedbackRequest,
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(`/api/v1/products/${id}/feedback`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

// ─── School of Ministry — extra endpoints ────────────────────────────────────

/** PUT /api/v1/school-of-ministries/{id}/fees-paid?feesPaid=X */
export async function updateSomFeesPaid(
  id: string,
  feesPaid: number,
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(
    `/api/v1/school-of-ministries/${id}/fees-paid?feesPaid=${feesPaid}`,
    { method: "PUT" },
  );
}

/** POST /api/v1/school-of-ministries/mark-as-graduated */
export async function markSomAsGraduated(
  ids: string[],
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(
    "/api/v1/school-of-ministries/mark-as-graduated",
    { method: "POST", body: JSON.stringify({ ids }) },
  );
}

/** DELETE /api/v1/school-of-ministries/{id} */
export async function deleteSom(id: string): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(`/api/v1/school-of-ministries/${id}`, {
    method: "DELETE",
  });
}

// ─── Requests — search sub-types ─────────────────────────────────────────────

export async function searchPrayerRequests(
  text: string,
  status?: string,
  pageNo = 0,
  pageSize = 20,
): Promise<CustomPageResponse<RequestResponse>> {
  const params = new URLSearchParams({ pageNo: String(pageNo), pageSize: String(pageSize) });
  if (status) params.set("status", status);
  return apiFetch<CustomPageResponse<RequestResponse>>(
    `/api/v1/requests/prayer/search?${params}`,
    { method: "POST", body: JSON.stringify({ text }) },
  );
}

export async function searchCounselingRequests(
  text: string,
  status?: string,
  pageNo = 0,
  pageSize = 20,
): Promise<CustomPageResponse<RequestResponse>> {
  const params = new URLSearchParams({ pageNo: String(pageNo), pageSize: String(pageSize) });
  if (status) params.set("status", status);
  return apiFetch<CustomPageResponse<RequestResponse>>(
    `/api/v1/requests/counseling/search?${params}`,
    { method: "POST", body: JSON.stringify({ text }) },
  );
}

export async function searchSuggestions(
  text: string,
  status?: string,
  pageNo = 0,
  pageSize = 20,
): Promise<CustomPageResponse<RequestResponse>> {
  const params = new URLSearchParams({ pageNo: String(pageNo), pageSize: String(pageSize) });
  if (status) params.set("status", status);
  return apiFetch<CustomPageResponse<RequestResponse>>(
    `/api/v1/requests/suggestion/search?${params}`,
    { method: "POST", body: JSON.stringify({ text }) },
  );
}

// ─── Testimonies — search ─────────────────────────────────────────────────────

export async function searchTestimonies(
  text: string,
  status?: string,
  pageNo = 0,
  pageSize = 20,
): Promise<CustomPageResponse<TestimonyResponse>> {
  const params = new URLSearchParams({ pageNo: String(pageNo), pageSize: String(pageSize) });
  if (status) params.set("status", status);
  return apiFetch<CustomPageResponse<TestimonyResponse>>(
    `/api/v1/testimonies/search?${params}`,
    { method: "POST", body: JSON.stringify({ text }) },
  );
}

// ─── User statistics — missing endpoints ─────────────────────────────────────

/** GET /api/v1/users/followup-attention-rate */
export async function getFollowupAttentionRate(
  startTime: string,
  endTime: string,
): Promise<PercentStatisticsResponse> {
  return apiFetch<PercentStatisticsResponse>(
    `/api/v1/users/followup-attention-rate?startTime=${encodeURIComponent(startTime)}&endTime=${encodeURIComponent(endTime)}`,
  );
}

// ─── Media — large file upload ────────────────────────────────────────────────

/**
 * POST /api/v1/media/large — upload large media (videos, sermons, podcasts).
 * Uses XMLHttpRequest so callers can track upload progress via onProgress.
 */
export async function uploadLargeMedia(fields: {
  title: string;
  description?: string;
  category: string;
  file: File;
  thumbnail?: File;
  duration?: number;
  speaker?: string;
  date?: string;
  tags?: string[];
  /** Called repeatedly during upload with 0–100 percentage. */
  onProgress?: (pct: number) => void;
}): Promise<MediaResponse> {
  const token = getToken();
  if (token && isTokenExpired(token)) {
    removeToken();
    if (typeof window !== "undefined") window.location.href = "/login";
    throw new Error("Session expired. Please log in again.");
  }

  // Build query-string metadata (matches /api/v1/media/large OpenAPI spec)
  const params = new URLSearchParams({
    title:       fields.title,
    type:        fields.category,
    category:    fields.category,
    size:        String(fields.file.size),
    isFromMedia: "true",
  });
  if (fields.description)  params.set("description", fields.description);
  if (fields.duration != null) params.set("duration", String(fields.duration));
  if (fields.speaker)      params.set("speaker",  fields.speaker);
  if (fields.date)         params.set("date",     fields.date);
  // Send tags as repeated params so Spring binds them as List<String>
  if (fields.tags && fields.tags.length > 0) {
    fields.tags.forEach((tag) => params.append("tags", tag));
  }

  const form = new FormData();
  form.append("multipartFile", fields.file);
  if (fields.thumbnail) form.append("thumbnailMultipartFile", fields.thumbnail);

  return new Promise<MediaResponse>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    // Absolute URL — goes directly to api.rccgros.org, bypassing Netlify.
    xhr.open("POST", `${BASE_URL}/api/v1/media/large?${params.toString()}`);
    if (token) xhr.setRequestHeader("Authorization", `Bearer ${token}`);

    // Upload progress events
    if (fields.onProgress && xhr.upload) {
      xhr.upload.addEventListener("progress", (ev) => {
        if (ev.lengthComputable) {
          fields.onProgress!(Math.round((ev.loaded / ev.total) * 100));
        }
      });
    }

    xhr.onload = () => {
      if (xhr.status === 401) {
        removeToken();
        if (typeof window !== "undefined") window.location.href = "/login";
        reject(new Error("Session expired. Please log in again."));
        return;
      }
      if (xhr.status < 200 || xhr.status >= 300) {
        let msg = `Upload failed (${xhr.status})`;
        try {
          const b = JSON.parse(xhr.responseText);
          msg = b?.message ?? b?.error ?? xhr.responseText ?? msg;
        } catch {
          if (xhr.responseText) msg = xhr.responseText;
        }
        reject(new Error(msg));
        return;
      }
      try {
        resolve(xhr.responseText ? (JSON.parse(xhr.responseText) as MediaResponse) : ({} as MediaResponse));
      } catch {
        resolve({} as MediaResponse);
      }
    };

    xhr.onerror = () => reject(new Error("Upload failed — please check your connection and try again."));
    xhr.ontimeout = () => reject(new Error("Upload timed out — the file may be too large or your connection is slow."));

    xhr.send(form);
  });
}

// ─── Face of the Month ──────────────────────────────────────────────────────

export interface FaceOfTheMonthResponse {
  id: string;
  title: string;
  votingStartTime?: string;
  votingEndTime?: string;
  totalVotes?: number;
}

export interface FaceOfTheMonthNominee {
  id: string;
  firstName: string;
  middleName?: string;
  lastName: string;
  email?: string;
  profilePictureUrl?: string;
  sex?: "MALE" | "FEMALE";
  street?: string;
  city?: string;
  state?: string;
  country?: string;
  countryCode?: string;
  phoneNumber?: string;
  dayOfBirth?: number;
  monthOfBirth?: number;
  maritalStatus?: string;
  occupation?: string;
  voteCount?: number;
}

export interface FaceOfTheMonthFullResponse {
  id: string;
  title: string;
  votingStartTime?: string;
  votingEndTime?: string;
  nominees: FaceOfTheMonthNominee[];
}

export interface SetVoteTimeRequest {
  startTime: string;
  endTime: string;
}

export interface CastVoteRequest {
  voterId: string;
  votedFor: string;
  category: string;
}

export async function getFaceOfTheMonths(pageNo = 0, pageSize = 10): Promise<CustomPageResponse<FaceOfTheMonthResponse>> {
  return apiFetch<CustomPageResponse<FaceOfTheMonthResponse>>(`/api/v1/face-of-the-months?pageNo=${pageNo}&pageSize=${pageSize}`);
}

export async function generateFaceOfTheMonth(
  text: string,
  numberOfMale: number,
  numberOfFemale: number,
): Promise<FaceOfTheMonthFullResponse> {
  return apiFetch<FaceOfTheMonthFullResponse>("/api/v1/face-of-the-months", {
    method: "POST",
    body: JSON.stringify({ text, numberOfMale, numberOfFemale }),
  });
}

export async function getFaceOfTheMonth(id: string): Promise<FaceOfTheMonthFullResponse> {
  return apiFetch<FaceOfTheMonthFullResponse>(`/api/v1/face-of-the-months/${id}`);
}

export async function approveFaceOfTheMonth(id: string, body: SetVoteTimeRequest): Promise<FaceOfTheMonthFullResponse> {
  return apiFetch<FaceOfTheMonthFullResponse>(`/api/v1/face-of-the-months/${id}/approve`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

export async function declineFaceOfTheMonth(id: string): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(`/api/v1/face-of-the-months/${id}/decline`, { method: "PUT" });
}

export async function castVote(votingEventId: string, body: CastVoteRequest): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(`/api/v1/voting/${votingEventId}`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

/* ─── RILA ──────────────────────────────────────────────────────────────────── */

export interface CreateStudentReferenceRequest {
  name: string;
  address: string;
  phoneNumber: string;
}

export interface CreatePastPlaceOfWorshipRequest {
  name: string;
  address?: string;
  phoneNumber?: string;
  pastorName?: string;
  pastorPhoneNumber?: string;
  positionHeld?: string;
}

export interface CreateQualificationRequest {
  nameOfInstitution?: string;
  yearFrom?: string;
  yearTo?: string;
  courseOfStudy?: string;
  qualification?: string;
  isProfessional: boolean;
}

export interface CreateRilaRequest {
  title?: string;
  set: string;
  programme?: string;
  firstName: string;
  middleName?: string;
  lastName: string;
  campus?: string;
  maidenName?: string;
  countryCode?: string;
  phoneNumber: string;
  email?: string;
  profilePictureUrl?: string;
  sex?: string;
  street?: string;
  city?: string;
  state?: string;
  country?: string;
  otherPhoneNumber?: string;
  dateOfBirth?: string;
  noOfChildren?: number;
  spouseName?: string;
  maritalStatus?: string;
  nationality?: string;
  placeOfBirth?: string;
  lga?: string;
  stateOfOrigin?: string;
  weddingDate?: string;
  nextOfKinName?: string;
  nextOfKinRelationship?: string;
  nextOfKinPhoneNumber?: string;
  nextOfKinFullAddress?: string;
  officeFullAddress?: string;
  position?: string;
  occupation?: string;
  employer?: string;
  officePhoneNumber?: string;
  jobDescription?: string;
  previousOccupation?: string;
  previousEmployer?: string;
  previousPosition?: string;
  previousOfficeFullAddress?: string;
  previousOfficePhoneNumber?: string;
  previousJobDescription?: string;
  salvationDate?: string;
  salvationLocation?: string;
  waterBaptismDate?: string;
  waterBaptismLocation?: string;
  holySpiritBaptismDate?: string;
  holySpiritBaptismLocation?: string;
  believerClassDate?: string;
  believerClassLocation?: string;
  workersInTrainingDate?: string;
  workersInTrainingLocation?: string;
  otherBibleSchoolDate?: string;
  otherBibleSchoolLocation?: string;
  currentChurchName?: string;
  currentChurchAddress?: string;
  currentChurchPhoneNumber?: string;
  currentPastorName?: string;
  currentPastorPhoneNumber?: string;
  yourMinistry?: string;
  giftsManifesting?: string[];
  heardAboutUs?: string;
  reasonForApplying?: string;
  consent?: boolean;
  signatureUrl?: string;
  selfSponsored?: boolean;
  createPastPlaceOfWorshipRequests?: CreatePastPlaceOfWorshipRequest[];
  createStudentReferenceRequests?: CreateStudentReferenceRequest[];
  qualificationRequests?: CreateQualificationRequest[];
}

export interface RilaResponse {
  id: string;
  title?: string;
  admissionNo?: string;
  set?: string;
  firstName?: string;
  middleName?: string;
  lastName?: string;
  programme?: string;
  campus?: string;
  maidenName?: string;
  email?: string;
  profilePictureUrl?: string;
  sex?: string;
  phoneNumber?: string;
  maritalStatus?: string;
  spouseName?: string;
  noOfChildren?: number;
  currentChurchName?: string;
  currentPastorName?: string;
  heardAboutUs?: string;
  reasonForApplying?: string;
  rilaApplicationStage?: string;
  shortlistedForInterview?: boolean;
  approvedByAcademicOfficer?: boolean;
  approvedByRector?: boolean;
  feesPaid?: number;
  createdOn?: string;
}

export interface RilaFullResponse extends RilaResponse {
  street?: string;
  city?: string;
  state?: string;
  country?: string;
  countryCode?: string;
  otherPhoneNumber?: string;
  dateOfBirth?: string;
  nationality?: string;
  lga?: string;
  placeOfBirth?: string;
  stateOfOrigin?: string;
  weddingDate?: string;
  nextOfKinName?: string;
  nextOfKinRelationship?: string;
  nextOfKinPhoneNumber?: string;
  nextOfKinFullAddress?: string;
  occupation?: string;
  employer?: string;
  position?: string;
  officeFullAddress?: string;
  officePhoneNumber?: string;
  jobDescription?: string;
  previousOccupation?: string;
  previousEmployer?: string;
  previousPosition?: string;
  previousOfficeFullAddress?: string;
  previousOfficePhoneNumber?: string;
  previousJobDescription?: string;
  salvationDate?: string;
  salvationLocation?: string;
  waterBaptismDate?: string;
  waterBaptismLocation?: string;
  holySpiritBaptismDate?: string;
  holySpiritBaptismLocation?: string;
  believerClassDate?: string;
  believerClassLocation?: string;
  workersInTrainingDate?: string;
  workersInTrainingLocation?: string;
  otherBibleSchoolDate?: string;
  otherBibleSchoolLocation?: string;
  currentChurchAddress?: string;
  currentChurchPhoneNumber?: string;
  currentPastorPhoneNumber?: string;
  yourMinistry?: string;
  giftsManifesting?: string[];
  sponsorName?: string;
  sponsorAddress?: string;
  sponsorPhoneNumber?: string;
  consent?: boolean;
  signatureUrl?: string;
  dateInterviewed?: string;
  graduationDate?: string;
  pastPlaceOfWorships?: PastPlaceOfWorship[];
  studentReferences?: { id: string; name: string; address: string; phoneNumber: string }[];
  qualifications?: Qualification[];
}

export async function createRila(body: CreateRilaRequest): Promise<RilaFullResponse> {
  return apiFetch<RilaFullResponse>("/api/v1/rilas", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function getAllRilas(
  set: string,
  pageNo = 0,
  pageSize = 20,
): Promise<CustomPageResponse<RilaResponse>> {
  return apiFetch<CustomPageResponse<RilaResponse>>(
    `/api/v1/rilas?set=${encodeURIComponent(set)}&pageNo=${pageNo}&pageSize=${pageSize}`,
  );
}

export async function searchRilas(
  body: { text: string },
  set?: string,
  pageNo = 0,
  pageSize = 20,
): Promise<CustomPageResponse<RilaResponse>> {
  const setParam = set ? `&set=${encodeURIComponent(set)}` : "";
  return apiFetch<CustomPageResponse<RilaResponse>>(
    `/api/v1/rilas/search?pageNo=${pageNo}&pageSize=${pageSize}${setParam}`,
    { method: "POST", body: JSON.stringify(body) },
  );
}

export async function getRila(id: string): Promise<RilaFullResponse> {
  return apiFetch<RilaFullResponse>(`/api/v1/rilas/${id}`);
}

export async function deleteRila(ids: string[]): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>("/api/v1/rilas", {
    method: "DELETE",
    body: JSON.stringify({ ids }),
  });
}

export async function markRilaAsGraduated(ids: string[]): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>("/api/v1/rilas/mark-as-graduated", {
    method: "POST",
    body: JSON.stringify({ ids }),
  });
}

export async function shortlistRilaForInterview(ids: string[]): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>("/api/v1/rilas/shortlist-for-interview", {
    method: "POST",
    body: JSON.stringify({ ids }),
  });
}

export async function markRilaInterviewDone(id: string): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(`/api/v1/rilas/${id}/interview-done`, { method: "PUT" });
}

export async function updateRilaAdmissionNumber(
  id: string,
  admissionNumber: string,
): Promise<RilaResponse> {
  return apiFetch<RilaResponse>(
    `/api/v1/rilas/${id}/admission-number?admissionNumber=${encodeURIComponent(admissionNumber)}`,
    { method: "PUT" },
  );
}

export async function updateRilaFeesPaid(id: string, feesPaid: number): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(
    `/api/v1/rilas/${id}/fees-paid?feesPaid=${feesPaid}`,
    { method: "PUT" },
  );
}

export async function updateRilaAcademicOfficerApproval(
  id: string,
  approvalStatus: boolean,
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(
    `/api/v1/rilas/${id}/academic-officer?approvalStatus=${approvalStatus}`,
    { method: "PATCH" },
  );
}

export async function updateRilaRectorApproval(
  id: string,
  approvalStatus: boolean,
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(
    `/api/v1/rilas/${id}/rector?approvalStatus=${approvalStatus}`,
    { method: "PATCH" },
  );
}

export async function updateRilaSponsor(
  id: string,
  body: { name: string; address: string; phoneNumber: string; signature?: string },
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(`/api/v1/rilas/${id}/sponsor`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

export async function updateRilaPastorRecommendation(
  id: string,
  body: { name: string; phoneNumber: string; signature?: string; stampVideo?: string },
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(`/api/v1/rilas/${id}/pastor-recommendation`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

// ─── Water Baptisms ───────────────────────────────────────────────────────────

export interface WaterBaptismResponse {
  id: string;
  userId?: string;
  set?: string;
  firstName?: string;
  middleName?: string;
  lastName?: string;
  profilePictureUrl?: string;
  sex?: "FEMALE" | "MALE" | string;
  street?: string;
  city?: string;
  state?: string;
  country?: string;
  countryCode?: string;
  phoneNumber?: string;
  stateOfOrigin?: string;
  dateOfBirth?: string;
  maritalStatus?: string;
  spouseName?: string;
  noOfChildren?: number;
  occupation?: string;
  employer?: string;
  officeFullAddress?: string;
  officePhoneNumber?: string;
  officeEmail?: string;
  officeSocialMediaHandle?: string;
  salvationDate?: string;
  salvationLocation?: string;
  holySpiritBaptismDate?: string;
  holySpiritBaptismLocation?: string;
  goneThroughNewConvertClass?: boolean;
  afraidOfWater?: boolean;
  reasonForApplying?: string[];
  otherInformation?: string;
  signatureUrl?: string;
  toAttendNewConvertClass?: boolean;
  toAttendBaptismalClass?: boolean;
  officialRemarks?: string;
  graduationDate?: string;
  createdOn?: string;
}

export interface WaterBaptismFullResponse extends WaterBaptismResponse {
  pastPlaceOfWorships?: PastPlaceOfWorship[];
  studentDepartments?: { id?: string; name?: string; date?: string }[];
  qualifications?: Qualification[];
}

export interface CreateWaterBaptismRequest {
  userId?: string;
  set?: string;
  firstName: string;
  middleName?: string;
  lastName: string;
  countryCode: string;
  phoneNumber: string;
  profilePictureUrl?: string;
  sex?: string;
  street?: string;
  city?: string;
  state?: string;
  country?: string;
  stateOfOrigin?: string;
  dateOfBirth?: string;
  noOfChildren?: number;
  spouseName?: string;
  maritalStatus?: string;
  employer?: string;
  officeFullAddress?: string;
  officePhoneNumber?: string;
  officeEmail?: string;
  occupation?: string;
  officeSocialMediaHandle?: string;
  salvationDate?: string;
  salvationLocation?: string;
  holySpiritBaptismDate?: string;
  holySpiritBaptismLocation?: string;
  goneThroughNewConvertClass?: boolean;
  afraidOfWater?: boolean;
  reasonForApplying?: string[];
  otherInformation?: string;
  signatureUrl?: string;
  createPastPlaceOfWorshipRequests?: { name?: string; address?: string; date?: string }[];
  studentDepartmentRequests?: { name?: string; date?: string }[];
  qualificationRequests?: { institution?: string; date?: string; qualificationReceived?: string }[];
}

export async function getWaterBaptisms(
  pageNo = 0,
  pageSize = 20,
  set?: string,
): Promise<CustomPageResponse<WaterBaptismResponse>> {
  const qs = set ? `&set=${encodeURIComponent(set)}` : "";
  return apiFetch<CustomPageResponse<WaterBaptismResponse>>(
    `/api/v1/water-baptisms?pageNo=${pageNo}&pageSize=${pageSize}${qs}`,
  );
}

export async function getWaterBaptism(id: string): Promise<WaterBaptismFullResponse> {
  return apiFetch<WaterBaptismFullResponse>(`/api/v1/water-baptisms/${id}`);
}

export async function searchWaterBaptisms(
  text: string,
  pageNo = 0,
  pageSize = 20,
): Promise<CustomPageResponse<WaterBaptismResponse>> {
  return apiFetch<CustomPageResponse<WaterBaptismResponse>>(
    `/api/v1/water-baptisms/search?pageNo=${pageNo}&pageSize=${pageSize}`,
    { method: "POST", body: JSON.stringify({ text }) },
  );
}

export async function createWaterBaptism(
  body: CreateWaterBaptismRequest,
): Promise<WaterBaptismResponse> {
  return apiFetch<WaterBaptismResponse>("/api/v1/water-baptisms", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function deleteWaterBaptismsBulk(
  ids: string[],
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>("/api/v1/water-baptisms", {
    method: "DELETE",
    body: JSON.stringify({ ids }),
  });
}

export async function markWaterBaptismsAsGraduated(
  ids: string[],
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>("/api/v1/water-baptisms/mark-as-graduated", {
    method: "POST",
    body: JSON.stringify({ ids }),
  });
}

export async function giveWaterBaptismOfficialRemark(
  id: string,
  text: string,
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(
    `/api/v1/water-baptisms/${id}/give-official-remark`,
    { method: "PATCH", body: JSON.stringify({ text }) },
  );
}

// ─── Notes — calls vs visits stat ────────────────────────────────────────────

export async function getCallsVsVisits(): Promise<FeatureStatResponse> {
  return apiFetch<FeatureStatResponse>("/api/v1/notes/calls-vs-visits");
}

// ─── New Convert Notes ────────────────────────────────────────────────────────

export async function getNewConvertNotes(convertId: string, page = 0, size = 50): Promise<NoteResponse[]> {
  const res = await apiFetch<{ content?: NoteResponse[] }>(
    `/api/v1/new-converts/${encodeURIComponent(convertId)}/note?pageNo=${page}&pageSize=${size}`,
  );
  return res.content ?? [];
}

export async function addNewConvertNote(
  convertId: string,
  content: string,
): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>("/api/v1/new-converts/note", {
    method: "POST",
    body: JSON.stringify({ userId: convertId, content }),
  });
}

export async function deleteNewConvertNote(noteId: string): Promise<OperationalResponse> {
  return apiFetch<OperationalResponse>(`/api/v1/new-converts/note/${noteId}`, {
    method: "DELETE",
  });
}

// ─── Events — attendance by user type ────────────────────────────────────────

export async function getFirstTimersServicesAttendance(): Promise<PastServicesAttendanceResponse> {
  return apiFetch<PastServicesAttendanceResponse>(
    "/api/v1/events/first-timers-services-attendance",
  );
}

export async function getSecondTimersServicesAttendance(): Promise<PastServicesAttendanceResponse> {
  return apiFetch<PastServicesAttendanceResponse>(
    "/api/v1/events/second-timers-services-attendance",
  );
}

// ─── Roles — search ───────────────────────────────────────────────────────────

export async function searchRoles(
  text: string,
  pageNo = 0,
  pageSize = 50,
): Promise<CustomPageResponse<RoleResponse>> {
  return apiFetch<CustomPageResponse<RoleResponse>>(
    `/api/v1/roles/search?pageNo=${pageNo}&pageSize=${pageSize}`,
    { method: "POST", body: JSON.stringify({ text }) },
  );
}

