import type { FieldErrors, FieldValues, Resolver } from 'react-hook-form';
import { z } from 'zod';
import { toMinorUnits } from './api';

/** Connects a Zod schema to React Hook Form. */
export function zodResolver<T extends FieldValues>(
  schema: z.ZodType<T, z.ZodTypeDef, T>,
): Resolver<T> {
  return (values) => {
    const result = schema.safeParse(values);
    if (result.success) return { values: result.data, errors: {} };
    const errors: Record<string, { type: string; message: string }> = {};
    for (const issue of result.error.issues) {
      errors[issue.path.join('.')] ??= { type: issue.code, message: issue.message };
    }
    return { values: {}, errors: errors as FieldErrors<T> };
  };
}

// These mirror the backend's rules for quick feedback. The backend remains the authority.
const email = z.string().trim().email('Enter a valid email address.').max(255);

export const loginSchema = z.object({
  email,
  password: z.string().min(1, 'Enter your password.').max(128),
});
export type LoginValues = z.infer<typeof loginSchema>;

export const registerSchema = z.object({
  fullName: z.string().trim().min(2, 'Enter your full name.').max(200),
  email,
  password: z
    .string()
    .min(12, 'Use at least 12 characters.')
    .max(128, 'Use at most 128 characters.')
    .regex(/[A-Z]/, 'Add an uppercase letter.')
    .regex(/[a-z]/, 'Add a lowercase letter.')
    .regex(/[0-9]/, 'Add a number.')
    .regex(/[^A-Za-z0-9]/, 'Add a symbol.'),
});
export type RegisterValues = z.infer<typeof registerSchema>;

export const isAccountId = (value: string): boolean => z.string().uuid().safeParse(value).success;

/** Returns why an amount cannot be used, or undefined when it can. */
export function amountProblem(
  amount: string,
  digits: number,
  availableMinor?: string,
): string | undefined {
  try {
    const minor = toMinorUnits(amount, digits);
    if (availableMinor !== undefined && BigInt(minor) > BigInt(availableMinor)) {
      return 'This is more than the available balance.';
    }
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : 'Enter a valid amount.';
  }
}
