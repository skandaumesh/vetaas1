/**
 * One cell of a CSV export, safe to open in Excel or Google Sheets.
 *
 * Exports carry what visitors typed — names, emails, answers — and a
 * spreadsheet runs any cell that starts with = + - or @ as a formula, quoted
 * or not. Someone could register as =HYPERLINK("…", "Click here") and have it
 * act on the admin's computer. Such cells get a leading ' so they stay plain
 * text (which also keeps phone numbers like +91… from being read as numbers).
 */
export function csvCell(value: unknown): string {
  let s = String(value ?? "");
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
