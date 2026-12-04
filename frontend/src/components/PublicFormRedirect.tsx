"use client";

import { useEffect } from "react";

/** Keeps earlier /register links working by sending the visitor on to the public website's form. */
export default function PublicFormRedirect({ to }: { to: string }) {
  useEffect(() => {
    window.location.replace(to);
  }, [to]);
  return (
    <p className="p-8 text-center text-sm text-[#374151] dark:text-slate-300">
      Taking you to the registration form. <a href={to} className="font-semibold underline">Open the form</a>
    </p>
  );
}
