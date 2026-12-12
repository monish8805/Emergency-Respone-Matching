import { z } from "zod";

// E.164: "+", a country code that does not start with 0, up to 15 digits in total.
const E164 = /^\+[1-9]\d{7,14}$/;

// People type numbers as "+91 98765-43210" or "(+1) 555.010.0100". Strip the punctuation first, then
// require the international form, so the stored value is always comparable with what is typed later.
export function normalizePhone(input: string): string | null {
  const stripped = input.trim().replace(/[\s\-().]/g, "");
  return E164.test(stripped) ? stripped : null;
}

export const phoneSchema = z
  .string()
  .max(32)
  .transform((value, ctx) => {
    const phone = normalizePhone(value);
    if (!phone) {
      ctx.addIssue({ code: "custom", message: "use international format with the country code, e.g. +919876543210" });
      return z.NEVER;
    }
    return phone;
  });
