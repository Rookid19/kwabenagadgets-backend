import { z } from "zod";
import { badRequest } from "./errors.js";

/** Parses input with a schema and turns a failure into a 400 with a readable message. */
export function parse<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const first = result.error.issues[0];
  const where = first && first.path.length ? `${first.path.join(".")}: ` : "";
  throw badRequest(`${where}${first?.message ?? "Invalid request."}`, result.error.issues);
}

/** Text that is trimmed and must not be empty. */
export const text = (label: string, max = 200) =>
  z
    .string({ error: `${label} is required.` })
    .trim()
    .min(1, `${label} is required.`)
    .max(max, `${label} is too long.`);

export const optionalText = (max = 200) => z.string().trim().max(max, "That is too long.");

export const amount = (label: string) =>
  z
    .number({ error: `${label} must be a number.` })
    .finite(`${label} must be a number.`)
    .min(0, `${label} cannot be negative.`)
    .max(99_999_999, `${label} is too large.`);

export const wholeNumber = (label: string) =>
  z.number({ error: `${label} must be a number.` }).int(`${label} must be a whole number.`);

/** Page controls shared by list endpoints. */
export const pageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
