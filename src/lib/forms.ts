// Shared types for the admin-authorable forms feature (admin builder,
// admin responses view, and the public fill page all import from here).

export type FieldType =
  | "short_text"
  | "paragraph"
  | "email"
  | "multiple_choice"
  | "checkboxes"
  | "dropdown"
  | "file_upload"
  | "linear_scale"
  | "rating"
  | "mc_grid"
  | "checkbox_grid"
  | "date"
  | "time";

export interface FormField {
  id: string;
  type: FieldType;
  label: string;
  required: boolean;
  /** Choices for multiple choice, checkboxes and drop-down. */
  options?: string[];
  /** Linear scale: lowest (0 or 1) and highest (2–10) value, and end labels. */
  scaleMin?: number;
  scaleMax?: number;
  minLabel?: string;
  maxLabel?: string;
  /** Rating: number of stars (3–10). */
  ratingMax?: number;
  /** Grids: every row is answered against the same set of columns. */
  rows?: string[];
  columns?: string[];
}

/** A grid answer maps each row label to its chosen column, or columns. */
export type GridAnswer = Record<string, string | string[]>;
export type AnswerValue = string | string[] | GridAnswer;

/**
 * One date of an event that runs several times. People pick the sessions they
 * want and, on a paid form, pay the form's price once for each.
 */
export interface FormSession {
  /** Stable, so a registration keeps pointing at its session if dates move. */
  id: string;
  date: string; // "2026-12-06"
  start?: string; // "11:00"
  end?: string; // "12:30"
}

/** "Booking `sessions` sessions costs ₹`price` in all" — e.g. 2 for ₹350, 3 for ₹499. */
export interface SessionBundle {
  sessions: number;
  price: number;
}

/** "Book `minSessions` or more sessions, get `percent`% off the whole booking." */
export interface SessionDiscount {
  minSessions: number;
  percent: number;
}

/**
 * A kind of ticket for a one-date event — "Solo", "Bring a friend" — with a
 * price per person. `min` is the fewest that can be booked when any are
 * (Bring a friend: 2, you and the friend).
 */
export interface TicketType {
  id: string;
  name: string;
  price: number;
  description?: string;
  min?: number;
}

/** One line of a booking: how many of which ticket, at the price when booked. */
export interface BookedTicket {
  id: string;
  name: string;
  price: number;
  qty: number;
}

/** Most tickets of one kind, and in all, a single booking can hold. */
export const MAX_TICKETS = 20;

export interface FormDoc {
  title: string;
  description: string;
  fields: FormField[];
  status: "open" | "closed";
  /** Cover image, shown square on the public page. */
  logoUrl?: string;
  limitOneResponse?: boolean;
  // Optional event details. When eventDate is set the public page shows a
  // date/time row; when location is set it shows a location row. All of it
  // degrades cleanly to a plain form when left blank.
  eventDate?: string; // "2026-09-05"
  eventStart?: string; // "11:00"
  eventEnd?: string; // "12:15"
  /**
   * Present only when the event runs on two or more dates. Earliest first;
   * eventDate, eventStart and eventEnd always mirror the first one, so
   * anything that only knows about one date still sees the start.
   */
  sessions?: FormSession[];
  /**
   * Multi-session events: a set price for booking 2, 3… sessions. A count
   * with no price here costs the per-session price times the count.
   */
  bundlePrices?: SessionBundle[];
  /**
   * Multi-session events, the other way to price them: a percentage off for
   * booking several. A form uses one or the other, never both.
   */
  sessionDiscounts?: SessionDiscount[];
  /**
   * One-date events: ticket kinds with their own price per person. When
   * present, `price` holds the dearest of them, so a form with any paid
   * ticket is never treated as free.
   */
  ticketTypes?: TicketType[];
  location?: string;
  locationNote?: string;
  hostName?: string;
  /** Label on the button that opens the questions. Defaults to "Register". */
  ctaLabel?: string;
  /**
   * Ticket price in whole rupees. 0 or absent means free. The server reads
   * this from Firestore when creating the Razorpay order — the browser never
   * gets to say what the registration costs.
   */
  price?: number;
  /** Google Maps link for the venue. */
  mapUrl?: string;
  /**
   * Email people when they register. Absent means the default: on for events
   * (a date or location is set), off for plain forms.
   */
  confirmationEmail?: boolean;
  /** Optional subject line; defaults to "You're registered for <title>". */
  emailSubject?: string;
  /** Optional note added to the confirmation email — parking, what to bring. */
  emailMessage?: string;
  /**
   * The Events-page entry made from this form. Saving the form keeps that
   * event's title, date, time, place and map link the same as the form's, so
   * the details are only ever typed once.
   */
  eventId?: string;
  createdAt?: { seconds: number };
  updatedAt?: { seconds: number };
}

export interface FormAnswer {
  fieldId: string;
  label: string;
  value: AnswerValue;
}

export interface FormResponseDoc {
  formId: string;
  formTitle: string;
  answers: FormAnswer[];
  // Present only on paid events. Written by the createEventRegistration Cloud
  // Function; "pending" means the Razorpay order was created but the payment
  // hasn't been confirmed yet.
  paymentStatus?: "pending" | "paid";
  amount?: number;
  razorpayOrderId?: string;
  razorpayPaymentId?: string;
  paidAt?: { seconds: number };
  /** Event forms: the id of this registration's tickets/{token} document. */
  ticketToken?: string;
  checkedInAt?: { seconds: number } | null;
  /** The sessions booked, as they were when booking — for multi-session events. */
  sessions?: FormSession[];
  /** Multi-session events: when they were checked in, per session id. */
  checkIns?: Record<string, { seconds: number } | null>;
  /** Events with ticket types: what was booked. */
  tickets?: BookedTicket[];
  /** How many people the booking is for (one, unless it has ticket types). */
  attendees?: number;
  /** The price before a multi-session discount, when one applied. */
  regularPrice?: number;
  /** Email and phone given at Razorpay checkout, for forms that didn't ask. */
  payerEmail?: string;
  payerPhone?: string;
  confirmationSentAt?: { seconds: number };
  confirmationTo?: string;
  confirmationError?: string;
  createdAt?: { seconds: number };
}

export const FIELD_TYPE_LABELS: Record<FieldType, string> = {
  short_text: "Short answer",
  paragraph: "Paragraph",
  email: "Email",
  multiple_choice: "Multiple choice",
  checkboxes: "Checkboxes",
  dropdown: "Drop-down",
  file_upload: "File upload",
  linear_scale: "Linear scale",
  rating: "Rating",
  mc_grid: "Multiple-choice grid",
  checkbox_grid: "Tick box grid",
  date: "Date",
  time: "Time",
};

/** Question-type menu, grouped the way Google Forms groups it. */
export const FIELD_TYPE_GROUPS: { label: string; types: FieldType[] }[] = [
  { label: "Text", types: ["short_text", "paragraph", "email"] },
  { label: "Choice", types: ["multiple_choice", "checkboxes", "dropdown"] },
  { label: "Upload", types: ["file_upload"] },
  { label: "Scale", types: ["linear_scale", "rating"] },
  { label: "Grid", types: ["mc_grid", "checkbox_grid"] },
  { label: "Date & time", types: ["date", "time"] },
];

// Field types that need an options list (rendered as radio/checkbox/select).
export const OPTION_FIELD_TYPES: FieldType[] = ["multiple_choice", "checkboxes", "dropdown"];
export const GRID_FIELD_TYPES: FieldType[] = ["mc_grid", "checkbox_grid"];

/** What a file-upload question accepts. Mirrors formUploads in storage.rules. */
export const FILE_UPLOAD_ACCEPT = ".pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.csv,image/*";
export const FILE_UPLOAD_MAX_BYTES = 10 * 1024 * 1024;

export function newFieldId(): string {
  return Math.random().toString(36).slice(2, 10);
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Today in India, as "2026-12-01". */
export const istToday = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);

/**
 * A form's sessions, earliest first. A form with one date — including every
 * form made before sessions existed — has that date as its only session, with
 * the id "main", which is also the session older registrations belong to.
 */
export function formSessions(
  form: Pick<FormDoc, "sessions" | "eventDate" | "eventStart" | "eventEnd">
): FormSession[] {
  const list = (form.sessions ?? []).filter((s) => s && typeof s.id === "string" && ISO_DAY.test(s.date ?? ""));
  if (list.length > 1) {
    return [...list].sort(
      (a, b) => a.date.localeCompare(b.date) || (a.start ?? "").localeCompare(b.start ?? "")
    );
  }
  const date = form.eventDate?.trim() ?? "";
  return ISO_DAY.test(date)
    ? [{ id: "main", date, start: form.eventStart ?? "", end: form.eventEnd ?? "" }]
    : [];
}

/** True when the event runs on more than one date, so people choose sessions. */
export const isSeries = (form: Pick<FormDoc, "sessions" | "eventDate" | "eventStart" | "eventEnd">) =>
  formSessions(form).length > 1;

/** The sessions a registration is booked for, by id. Older ones have the first session. */
export function bookedSessionIds(
  response: Pick<FormResponseDoc, "sessions">,
  form: Pick<FormDoc, "sessions" | "eventDate" | "eventStart" | "eventEnd">
): string[] {
  if (response.sessions?.length) return response.sessions.map((s) => s.id);
  const all = formSessions(form);
  const main = all.find((s) => s.id === "main") ?? all[0];
  return main ? [main.id] : [];
}

/** "Sun, 6 Dec" from "2026-12-06", or "Sun, 6 Dec 2026" with the year. */
export function sessionDay(date: string, withYear = false): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return "";
  const day = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).toLocaleDateString("en-IN", {
    timeZone: "UTC",
    weekday: "short",
    day: "numeric",
    month: "short",
  });
  return withYear ? `${day} ${m[1]}` : day;
}

/**
 * A form's set prices, usable and in order: for 2 to 100 sessions, ₹1 to
 * ₹5,00,000, one price per count (the lower wins), fewest sessions first.
 * Keep in sync with cleanBundles in functions/registrationEmail.js.
 */
export function cleanBundles(list?: SessionBundle[] | null): SessionBundle[] {
  const best = new Map<number, number>();
  for (const b of list ?? []) {
    const n = Math.round(Number(b?.sessions));
    const p = Math.round(Number(b?.price));
    if (!Number.isFinite(n) || !Number.isFinite(p) || n < 2 || n > 100 || p < 1 || p > 500000) continue;
    best.set(n, Math.min(best.get(n) ?? Infinity, p));
  }
  return [...best.entries()]
    .map(([sessions, price]) => ({ sessions, price }))
    .sort((a, b) => a.sessions - b.sessions);
}

/**
 * A form's percentage rules, usable and in order: 2 sessions or more, 1–90%
 * off, one rule per session count (the bigger discount wins), fewest
 * sessions first. Keep in sync with cleanDiscounts in functions/registrationEmail.js.
 */
export function cleanDiscounts(list?: SessionDiscount[] | null): SessionDiscount[] {
  const best = new Map<number, number>();
  for (const d of list ?? []) {
    const min = Math.round(Number(d?.minSessions));
    const pct = Math.round(Number(d?.percent));
    if (!Number.isFinite(min) || !Number.isFinite(pct) || min < 2 || min > 100 || pct < 1 || pct > 90) continue;
    best.set(min, Math.max(best.get(min) ?? 0, pct));
  }
  return [...best.entries()]
    .map(([minSessions, percent]) => ({ minSessions, percent }))
    .sort((a, b) => a.minSessions - b.minSessions);
}

/**
 * What booking `count` sessions costs, in whole rupees. A set price for that
 * many sessions wins; otherwise the biggest percentage rule it qualifies for
 * comes off; otherwise it's the per-session price times the count. `regular`
 * is that last figure, to show what was saved.
 */
export function sessionPrice(
  price: number,
  count: number,
  bundles?: SessionBundle[] | null,
  discounts?: SessionDiscount[] | null
) {
  const regular = Math.max(0, Math.round(price)) * Math.max(0, count);
  const set = cleanBundles(bundles).find((b) => b.sessions === count);
  if (set) return { regular, total: set.price, bundled: true, percent: 0 };
  const percent = cleanDiscounts(discounts)
    .filter((d) => count >= d.minSessions)
    .reduce((top, d) => Math.max(top, d.percent), 0);
  return { regular, total: Math.round((regular * (100 - percent)) / 100), bundled: false, percent };
}

/**
 * A form's ticket types, usable: a name, ₹0–₹5,00,000, a minimum of 1–20,
 * unique ids, at most 10. Keep in sync with cleanTicketTypes in
 * functions/registrationEmail.js.
 */
export function cleanTicketTypes(list?: TicketType[] | null): TicketType[] {
  const seen = new Set<string>();
  const out: TicketType[] = [];
  for (const t of list ?? []) {
    const id = String(t?.id ?? "");
    const name = String(t?.name ?? "").trim().slice(0, 60);
    const price = Math.round(Number(t?.price));
    const min = Math.round(Number(t?.min ?? 1)) || 1;
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(id) || seen.has(id) || !name) continue;
    if (!Number.isFinite(price) || price < 0 || price > 500000) continue;
    seen.add(id);
    out.push({
      id,
      name,
      price,
      description: String(t?.description ?? "").trim().slice(0, 200),
      min: Math.min(MAX_TICKETS, Math.max(1, min)),
    });
    if (out.length === 10) break;
  }
  return out;
}

/**
 * What a ticket booking comes to. `counts` is how many of each ticket type
 * by id; anything not a whole number, or not one of the form's types, is
 * ignored. `problem` says why the booking can't go ahead, if it can't.
 */
export function ticketTotal(types: TicketType[] | null | undefined, counts: Record<string, unknown>) {
  const lines: BookedTicket[] = [];
  let problem = "";
  for (const t of cleanTicketTypes(types)) {
    const raw = Number(counts?.[t.id] ?? 0);
    const qty = Number.isInteger(raw) && raw > 0 ? raw : 0;
    if (qty === 0) continue;
    if (qty > MAX_TICKETS) problem = `At most ${MAX_TICKETS} ${t.name} tickets in one booking.`;
    else if (qty < (t.min ?? 1)) problem = `${t.name} needs at least ${t.min} tickets.`;
    lines.push({ id: t.id, name: t.name, price: t.price, qty });
  }
  const people = lines.reduce((n, l) => n + l.qty, 0);
  if (!problem && people === 0) problem = "Choose at least one ticket.";
  if (!problem && people > MAX_TICKETS) problem = `At most ${MAX_TICKETS} tickets in one booking.`;
  const total = lines.reduce((sum, l) => sum + l.price * l.qty, 0);
  return { lines, people, total, problem };
}

/** "11:00 AM – 12:30 PM" from a session's 24-hour times. */
export function sessionTime(s: Pick<FormSession, "start" | "end">): string {
  const to12 = (t?: string) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec((t ?? "").trim());
    if (!m) return "";
    const h = Number(m[1]);
    return `${h % 12 || 12}:${m[2]} ${h >= 12 ? "PM" : "AM"}`;
  };
  const from = to12(s.start);
  const to = to12(s.end);
  return from ? (to ? `${from} – ${to}` : from) : "";
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

// Trimmed, blank-free, de-duplicated. Grid rows become keys of the answer map,
// and Firestore rejects an empty map key, so blanks can't be saved.
const cleanList = (list?: string[]) =>
  Array.from(new Set((list ?? []).map((s) => s.trim()).filter(Boolean)));

// Firestore rejects `undefined` anywhere in a document — keep only the
// settings that belong to the field's type, each with a defined value, so
// save() never sends an invalid value or leftovers from a previous type.
export function sanitizeField(field: FormField): FormField {
  const { id, label, required, type } = field;
  const out: FormField = { id, label, required, type };
  if (OPTION_FIELD_TYPES.includes(type)) out.options = cleanList(field.options);
  if (type === "linear_scale") {
    out.scaleMin = field.scaleMin === 0 ? 0 : 1;
    out.scaleMax = clamp(field.scaleMax ?? 5, 2, 10);
    out.minLabel = field.minLabel ?? "";
    out.maxLabel = field.maxLabel ?? "";
  }
  if (type === "rating") out.ratingMax = clamp(field.ratingMax ?? 5, 3, 10);
  if (GRID_FIELD_TYPES.includes(type)) {
    out.rows = cleanList(field.rows);
    out.columns = cleanList(field.columns);
  }
  return out;
}

/** Switches a field's type, keeping its question text and filling in defaults. */
export function withType(field: FormField, type: FieldType): FormField {
  const next = sanitizeField({ ...field, type });
  if (next.options && next.options.length === 0) next.options = ["Option 1"];
  if (next.rows && next.rows.length === 0) next.rows = ["Row 1"];
  if (next.columns && next.columns.length === 0) next.columns = ["Column 1"];
  return next;
}

export function emptyField(type: FieldType = "short_text"): FormField {
  return withType({ id: newFieldId(), type, label: "", required: false }, type);
}

/** The value submitted for a question the respondent left alone. */
export function emptyAnswer(field: FormField): AnswerValue {
  if (field.type === "checkboxes") return [];
  if (GRID_FIELD_TYPES.includes(field.type)) return {};
  return "";
}

/** Whether a required question counts as unanswered. A grid needs every row. */
export function isAnswerEmpty(field: FormField, value: AnswerValue | undefined): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === "string") return value.trim().length === 0;
  if (Array.isArray(value)) return value.length === 0;
  const rows = field.rows ?? [];
  if (rows.length === 0) return Object.keys(value).length === 0;
  return rows.some((row) => {
    const cell = value[row];
    if (cell === undefined) return true;
    return Array.isArray(cell) ? cell.length === 0 : cell.trim().length === 0;
  });
}

/** One-line text for any answer — used by the responses view and CSV export. */
export function formatAnswer(value: AnswerValue | undefined): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.join(", ");
  return Object.entries(value)
    .map(([row, cell]) => `${row}: ${Array.isArray(cell) ? cell.join(", ") : cell}`)
    .join("; ");
}

/** Upload answers now store a storage path; older ones hold a download URL. */
export const isStoragePath = (value: string) => value.startsWith("formUploads/");

/**
 * The original file name from a storage path, which is stored as
 * `formUploads/<form>/<fieldId>-<timestamp>-<random>-<name>`.
 */
export function fileNameFromPath(path: string): string {
  const last = path.split("/").pop() ?? "";
  return last.replace(/^[a-z0-9]+-[0-9]+-[a-z0-9]+-/i, "") || "Uploaded file";
}

/**
 * The original file name from a Firebase download URL. Uploads are stored as
 * `formUploads/<form>/<fieldId>-<timestamp>-<name>`, so that prefix is dropped.
 */
export function fileNameFromUrl(url: string): string {
  try {
    const encoded = new URL(url).pathname.split("/o/")[1] ?? "";
    const last = decodeURIComponent(encoded).split("/").pop() ?? "";
    return last.replace(/^[a-z0-9]+-[0-9]+-/i, "") || "Uploaded file";
  } catch {
    return "Uploaded file";
  }
}
