"use client";

import { useEffect, useState } from "react";
import { getCalendarEvents, type EventResponse } from "@/lib/api";

const dayIso = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

interface Props {
  value: string;
  onChange: (eventId: string) => void;
  selectClassName: string;
  labelClassName: string;
}

/**
 * "Service Attended" for the public registration forms: the church services of the last two months, newest first.
 * The calendar is readable without a login, and the backend refuses a registration that names no service.
 */
export default function ServiceAttendedSelect({ value, onChange, selectClassName, labelClassName }: Props) {
  const [services, setServices] = useState<EventResponse[] | null>(null);

  useEffect(() => {
    const to = new Date();
    const from = new Date(to.getTime() - 60 * 86400000);
    getCalendarEvents(dayIso(from), dayIso(to))
      .then((list) =>
        setServices(
          (list ?? [])
            .filter((e) => !e.eventCategory || ["SERVICE", "SPECIAL_SERVICE"].includes(e.eventCategory))
            .sort((a, b) => String(b.date).localeCompare(String(a.date))),
        ),
      )
      .catch(() => setServices([]));
  }, []);

  return (
    <div>
      <label className={labelClassName}>
        Service Attended <span className="text-red-500">*</span>
      </label>
      <select value={value} onChange={(e) => onChange(e.target.value)} className={selectClassName} required>
        <option value="">
          {services === null ? "Loading services..." : services.length ? "Select the service you attended" : "No recent services found"}
        </option>
        {(services ?? []).map((s) => (
          <option key={s.id} value={s.id}>
            {`${s.title ?? s.topic ?? "Service"}${s.date ? " — " + new Date(s.date).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : ""}`}
          </option>
        ))}
      </select>
      {services !== null && services.length === 0 && (
        <p className="mt-1 text-xs text-amber-600">No recent services are listed yet. Please contact the church office to complete your registration.</p>
      )}
    </div>
  );
}
