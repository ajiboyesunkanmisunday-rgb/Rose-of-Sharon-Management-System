/** The message template types the API accepts, with the names shown in the app. */
export const MESSAGE_TEMPLATE_CATEGORIES = [
  { value: "NEW_FIRST_TIMER", label: "New First Timer" },
  { value: "NEW_SECOND_TIMER", label: "New Second Timer" },
  { value: "NEW_CONVERT", label: "New Convert" },
  { value: "NEW_MEMBER", label: "New Member" },
  { value: "NEW_E_MEMBER", label: "New E-Member" },
  { value: "BIRTHDAY", label: "Birthday" },
  { value: "WEDDING_ANNIVERSARY", label: "Wedding Anniversary" },
  { value: "PRAYER_REQUEST", label: "Prayer Request" },
  { value: "COUNSELING_REQUEST", label: "Counseling Request" },
  { value: "MONDAY_MOTIVATION", label: "Monday Motivation" },
  { value: "SUNDAY_SERVICE_REMINDER", label: "Sunday Service Reminder" },
] as const;

export type MessageTemplateCategory = (typeof MESSAGE_TEMPLATE_CATEGORIES)[number]["value"];

export const messageTemplateLabel = (value: string): string =>
  MESSAGE_TEMPLATE_CATEGORIES.find((c) => c.value === value)?.label ?? value;
