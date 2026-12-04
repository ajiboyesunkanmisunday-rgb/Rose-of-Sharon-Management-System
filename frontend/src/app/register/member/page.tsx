"use client";

import { useState } from "react";
import Image from "next/image";
import SearchableSelect from "@/components/ui/SearchableSelect";
import { createMember } from "@/lib/api";
import { DayMonthSelect, GenderSelect, MaritalStatusSelect, PARTIAL_ADDRESS_MESSAGE, localPhone, wholeAddress } from "@/components/register/fields";

const GROUPS = ["Choir", "Ushering", "Technical", "Protocol", "Media", "Children", "Youth", "Prayer"];

const COUNTRIES = [
  "Nigeria", "Ghana", "Kenya", "Uganda", "South Africa", "Egypt", "Tanzania",
  "Ethiopia", "Rwanda", "Cameroon", "Morocco", "Algeria", "Sudan", "Angola",
];

const STATES = [
  "Lagos", "Abia", "Adamawa", "Akwa Ibom", "Anambra", "Bauchi", "Bayelsa",
  "Benue", "Borno", "Cross River", "Delta", "Ebonyi", "Edo", "Ekiti", "Enugu",
  "Gombe", "Imo", "Jigawa", "Kaduna", "Kano", "Katsina", "Kebbi", "Kogi",
  "Kwara", "Nasarawa", "Niger", "Ogun", "Ondo", "Osun", "Oyo", "Plateau",
  "Rivers", "Sokoto", "Taraba", "Yobe", "Zamfara", "FCT",
];

const days = Array.from({ length: 31 }, (_, i) => i + 1);
const months = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
const currentYear = new Date().getFullYear();
const years = Array.from({ length: 100 }, (_, i) => currentYear - i);

async function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const canvas = document.createElement("canvas");
    const img = document.createElement("img");
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const MAX = 600;
      const scale = Math.min(MAX / img.width, MAX / img.height, 1);
      canvas.width = img.width * scale;
      canvas.height = img.height * scale;
      const ctx = canvas.getContext("2d");
      if (!ctx) { resolve(""); return; }
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL("image/jpeg", 0.7));
    };
    img.onerror = reject;
    img.src = url;
  });
}


export default function RegisterMemberPage() {
  const [formData, setFormData] = useState({
    firstName: "",
    lastName: "",
    phone: "",
    email: "",
    gender: "",
    weddingDay: "",
    weddingMonth: "",
    dobDay: "",
    dobMonth: "",
    dobYear: "",
    street: "",
    city: "",
    state: "",
    country: "",
    maritalStatus: "",
    group: "",
  });

  const [photoFile, setPhotoFile] = useState<File | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState(false);

  const handleChange = (
    e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>
  ) => {
    const { name, value } = e.target;
    setFormData((prev) => ({ ...prev, [name]: value }));
  };

  const handlePhotoChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files[0]) {
      setPhotoFile(e.target.files[0]);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");

    if (!formData.firstName.trim() || !formData.lastName.trim() || !formData.email.trim() || !formData.phone.trim()) {
      setError("Please fill in First Name, Last Name, Phone and Email.");
      return;
    }

    const address = wholeAddress(formData);
    if (!address) {
      setError(PARTIAL_ADDRESS_MESSAGE);
      return;
    }
    setSubmitting(true);
    try {
      let profilePictureUrl: string | undefined;
      if (photoFile) {
        profilePictureUrl = await fileToBase64(photoFile);
      }

      await createMember({
        firstName: formData.firstName.trim(),
        lastName: formData.lastName.trim(),
        email: formData.email.trim(),
        phoneNumber: localPhone(formData.phone),
        countryCode: "234",
        sex: formData.gender,
        dayOfBirth: formData.dobDay ? Number(formData.dobDay) : undefined,
        monthOfBirth: formData.dobMonth ? Number(formData.dobMonth) : undefined,
        yearOfBirth: formData.dobYear ? Number(formData.dobYear) : undefined,
        ...address,
        maritalStatus: formData.maritalStatus,
        ...(formData.maritalStatus === "MARRIED"
          ? { dayOfWedding: Number(formData.weddingDay), monthOfWedding: Number(formData.weddingMonth) }
          : {}),
        profilePictureUrl,
      });

      setSuccess(true);
      setFormData({
        firstName: "", lastName: "", phone: "", email: "", gender: "", weddingDay: "", weddingMonth: "",
        dobDay: "", dobMonth: "", dobYear: "", street: "", city: "",
        state: "", country: "", maritalStatus: "", group: "",
      });
      setPhotoFile(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save member. Please try again.");
    } finally {
      setSubmitting(false);
    }
  };

  const inputStyles =
    "w-full rounded-lg border border-[#E5E7EB] dark:border-slate-700 px-4 py-3 text-sm text-[#374151] dark:text-slate-300 outline-none placeholder:text-[#9CA3AF] dark:text-slate-400 focus:border-[#000080] focus:ring-1 focus:ring-[#000080]";
  const selectStyles =
    "w-full rounded-lg border border-[#E5E7EB] dark:border-slate-700 px-4 py-3 text-sm text-[#374151] dark:text-slate-300 outline-none focus:border-[#000080] focus:ring-1 focus:ring-[#000080]";
  const labelStyles = "mb-1 block text-sm font-medium text-[#374151] dark:text-slate-300";

  if (success) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-6 bg-white dark:bg-slate-900 px-8 text-center">
        <div className="flex h-20 w-20 items-center justify-center rounded-full bg-green-100">
          <svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="#16A34A" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="20 6 9 17 4 12" />
          </svg>
        </div>
        <h2 className="text-2xl font-bold text-[#111827] dark:text-slate-100">Member Registered!</h2>
        <p className="max-w-sm text-sm text-[#6B7280] dark:text-slate-400">
          The member has been successfully added to the system.
        </p>
        <button
          onClick={() => setSuccess(false)}
          className="rounded-xl bg-[#000080] px-8 py-3 text-sm font-medium text-white transition-colors hover:bg-[#000066]"
        >
          Register Another Member
        </button>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-white dark:bg-slate-800">
      {/* Logo */}
      <div className="px-8 py-6">
        <Image
          src="/rccg-logo.svg"
          alt="Rose of Sharon - RCCG"
          width={202}
          height={54}
          className="h-[54px] w-auto"
          priority
        />
      </div>

      {/* Divider */}
      <div className="border-t border-[#E5E7EB] dark:border-slate-700" />

      {/* Content */}
      <div className="mx-auto max-w-5xl px-8 py-8">
        {/* Title + Photo Upload */}
        <div className="mb-8 flex items-start justify-between">
          <h1 className="text-[28px] font-bold text-[#000000] dark:text-slate-100">Add Member</h1>

          {/* Profile Photo */}
          <div className="text-center">
            <p className={labelStyles}>Profile Photo</p>
            <label className="mt-2 flex h-[120px] w-[120px] cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed border-[#E5E7EB] dark:border-slate-700 bg-white dark:bg-slate-800 transition-colors hover:border-[#000080]">
              {photoFile ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={URL.createObjectURL(photoFile)}
                  alt="Preview"
                  className="h-full w-full rounded-xl object-cover"
                />
              ) : (
                <>
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    width="24"
                    height="24"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="#9CA3AF"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                    <polyline points="17 8 12 3 7 8" />
                    <line x1="12" y1="3" x2="12" y2="15" />
                  </svg>
                  <span className="mt-1 text-xs text-[#9CA3AF] dark:text-slate-400">
                    Upload Photo
                  </span>
                </>
              )}
              <input
                type="file"
                accept="image/*"
                onChange={handlePhotoChange}
                className="hidden"
              />
            </label>
          </div>
        </div>

        {/* Form */}
        <form onSubmit={handleSubmit}>
          <h2 className="mb-6 text-base font-medium text-[#374151] dark:text-slate-300">
            Enter Details
          </h2>

          <div className="grid grid-cols-1 gap-x-8 gap-y-5 md:grid-cols-2">
            <div>
              <label className={labelStyles}>First Name *</label>
              <input type="text" name="firstName" value={formData.firstName} onChange={handleChange} placeholder="Enter first name" className={inputStyles} required />
            </div>
            <div>
              <label className={labelStyles}>Last Name *</label>
              <input type="text" name="lastName" value={formData.lastName} onChange={handleChange} placeholder="Enter last name" className={inputStyles} required />
            </div>
            <div>
              <label className={labelStyles}>Phone Number *</label>
              <input type="tel" name="phone" value={formData.phone} onChange={handleChange} placeholder="Enter phone number" className={inputStyles} maxLength={11} required />
            </div>
            <div>
              <label className={labelStyles}>Email *</label>
              <input type="email" name="email" value={formData.email} onChange={handleChange} placeholder="Enter email" className={inputStyles} required />
            </div>
          </div>

          <h2 className="mb-4 mt-8 text-base font-medium text-[#374151] dark:text-slate-300">Address</h2>
          <div className="grid grid-cols-1 gap-x-8 gap-y-5 md:grid-cols-2">
            <div>
              <label className={labelStyles}>Street</label>
              <input type="text" name="street" value={formData.street} onChange={handleChange} placeholder="eg. 123 street" className={inputStyles} />
            </div>
            <div>
              <label className={labelStyles}>City</label>
              <input type="text" name="city" value={formData.city} onChange={handleChange} placeholder="Enter city name" className={inputStyles} />
            </div>

            <GenderSelect value={formData.gender} onChange={(v) => setFormData((prev) => ({ ...prev, gender: v }))} labelClassName={labelStyles} selectClassName={selectStyles} />

            <div>
              <label className={labelStyles}>Date of Birth <span className="text-red-500">*</span></label>
              <div className="flex gap-2">
                <select name="dobDay" value={formData.dobDay} onChange={handleChange} className={selectStyles} required>
                  <option value="">Day</option>
                  {days.map((d) => <option key={d} value={d}>{d}</option>)}
                </select>
                <select name="dobMonth" value={formData.dobMonth} onChange={handleChange} className={selectStyles} required>
                  <option value="">Month</option>
                  {months.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}
                </select>
                <select name="dobYear" value={formData.dobYear} onChange={handleChange} className={selectStyles}>
                  <option value="">Year</option>
                  {years.map((y) => <option key={y} value={y}>{y}</option>)}
                </select>
              </div>
            </div>

            <div>
              <label className={labelStyles}>State</label>
              <SearchableSelect
                placeholder="Select state…"
                searchPlaceholder="Search states…"
                options={STATES}
                value={formData.state}
                onChange={(v) => setFormData((prev) => ({ ...prev, state: v }))}
              />
            </div>

            <div>
              <label className={labelStyles}>Country</label>
              <SearchableSelect
                placeholder="Select country…"
                searchPlaceholder="Search countries…"
                options={COUNTRIES}
                value={formData.country}
                onChange={(v) => setFormData((prev) => ({ ...prev, country: v }))}
              />
            </div>
          </div>

          <div className="mt-8 grid grid-cols-1 gap-x-8 gap-y-5 md:grid-cols-2">
            <MaritalStatusSelect value={formData.maritalStatus} onChange={(v) => setFormData((prev) => ({ ...prev, maritalStatus: v }))} labelClassName={labelStyles} selectClassName={selectStyles} />
            {formData.maritalStatus === "MARRIED" && (
              <DayMonthSelect label="Wedding Anniversary" day={formData.weddingDay} month={formData.weddingMonth} onDay={(v) => setFormData((prev) => ({ ...prev, weddingDay: v }))} onMonth={(v) => setFormData((prev) => ({ ...prev, weddingMonth: v }))} labelClassName={labelStyles} selectClassName={selectStyles} />
            )}

            <div>
              <label className={labelStyles}>Group</label>
              <select name="group" value={formData.group} onChange={handleChange} className={selectStyles}>
                <option value="">Not yet</option>
                {GROUPS.map((g) => <option key={g} value={g}>{g}</option>)}
              </select>
            </div>
          </div>

          {error && (
            <div className="mt-6 rounded-lg border border-red-200 bg-red-50 dark:bg-red-900/20 px-4 py-3 text-sm text-red-700">
              {error}
            </div>
          )}

          <div className="mt-10">
            <button
              type="submit"
              disabled={submitting}
              className="rounded-xl bg-[#000080] px-8 py-3 text-sm font-medium text-white transition-colors hover:bg-[#000066] disabled:cursor-not-allowed disabled:opacity-60"
            >
              {submitting ? "Saving…" : "Save Member"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
