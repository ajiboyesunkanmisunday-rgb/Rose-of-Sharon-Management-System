"use client";

/** Fields the backend insists on, shared by the public registration forms so each form asks for them the same way. */

interface Styles {
  labelClassName: string;
  selectClassName: string;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

const MARITAL_STATUSES = [
  ["SINGLE", "Single"],
  ["MARRIED", "Married"],
  ["ENGAGED", "Engaged"],
  ["SEPARATED", "Separated"],
  ["DIVORCED", "Divorced"],
  ["WIDOWED", "Widowed"],
  ["REMARRIED", "Remarried"],
] as const;

const Star = () => <span className="text-red-500">*</span>;

/** Phone numbers are stored without the leading zero or any spacing. */
export const localPhone = (raw: string) => raw.replace(/\D/g, "").replace(/^0+/, "");

export function GenderSelect({ value, onChange, labelClassName, selectClassName }: Styles & { value: string; onChange: (v: string) => void }) {
  return (
    <div>
      <label className={labelClassName}>Gender <Star /></label>
      <select value={value} onChange={(e) => onChange(e.target.value)} className={selectClassName} required aria-label="Gender">
        <option value="">Select gender</option>
        <option value="MALE">Male</option>
        <option value="FEMALE">Female</option>
      </select>
    </div>
  );
}

export function MaritalStatusSelect({ value, onChange, labelClassName, selectClassName }: Styles & { value: string; onChange: (v: string) => void }) {
  return (
    <div>
      <label className={labelClassName}>Marital Status <Star /></label>
      <select value={value} onChange={(e) => onChange(e.target.value)} className={selectClassName} required aria-label="Marital Status">
        <option value="">Select marital status</option>
        {MARITAL_STATUSES.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
      </select>
    </div>
  );
}

export function DayMonthSelect({ label, day, month, onDay, onMonth, labelClassName, selectClassName }: Styles & {
  label: string; day: string; month: string; onDay: (v: string) => void; onMonth: (v: string) => void;
}) {
  return (
    <div>
      <label className={labelClassName}>{label} <Star /></label>
      <div className="grid grid-cols-2 gap-2">
        <select value={day} onChange={(e) => onDay(e.target.value)} className={selectClassName} required aria-label={`${label}: day`}>
          <option value="">Day</option>
          {Array.from({ length: 31 }, (_, i) => <option key={i + 1} value={i + 1}>{i + 1}</option>)}
        </select>
        <select value={month} onChange={(e) => onMonth(e.target.value)} className={selectClassName} required aria-label={`${label}: month`}>
          <option value="">Month</option>
          {MONTHS.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}
        </select>
      </div>
    </div>
  );
}

export const PARTIAL_ADDRESS_MESSAGE = "Fill in street, city, state and country, or leave the whole address empty.";

/** The backend takes a whole address or none. Returns null when only some of the four parts are filled. */
export function wholeAddress(a: { street: string; city: string; state: string; country: string }) {
  const parts = { street: a.street.trim(), city: a.city.trim(), state: a.state.trim(), country: a.country.trim() };
  const filled = Object.values(parts).filter(Boolean).length;
  if (filled === 0) return {};
  return filled === 4 ? parts : null;
}
