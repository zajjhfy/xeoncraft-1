import type { TimeFormat } from "./appearance-model";

const time24Formatter = new Intl.DateTimeFormat("ru-RU", {
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const time12Formatter = new Intl.DateTimeFormat("en-US", {
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

const shortDateFormatter = new Intl.DateTimeFormat("ru-RU", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
});

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

export function formatMessageTime(value: Date | string, timeFormat: TimeFormat): string {
  const date = toDate(value);
  return (timeFormat === "12h" ? time12Formatter : time24Formatter).format(date);
}

export function formatShortDateTime(value: Date | string, timeFormat: TimeFormat): string {
  const date = toDate(value);
  return `${shortDateFormatter.format(date)}, ${formatMessageTime(date, timeFormat)}`;
}
