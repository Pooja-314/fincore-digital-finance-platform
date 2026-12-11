import clsx from 'clsx';
import { ChevronDown } from 'lucide-react';
import { useId, type ComponentProps, type ReactNode } from 'react';

const control =
  'h-11 w-full rounded-xl border bg-white px-3.5 text-ink transition-colors placeholder:text-faint focus:outline-2 focus:outline-offset-0 focus:outline-brand/70 disabled:bg-canvas';

interface FieldProps {
  label: string;
  hint?: ReactNode;
  error?: string | undefined;
  optional?: boolean;
}

function Field({
  id,
  label,
  hint,
  error,
  optional,
  children,
}: FieldProps & { id: string; children: ReactNode }) {
  return (
    <div>
      <label
        htmlFor={id}
        className="mb-1.5 flex items-baseline justify-between text-sm font-medium"
      >
        {label}
        {optional ? <span className="font-normal text-muted">Optional</span> : null}
      </label>
      {children}
      {error ? (
        <p id={`${id}-note`} role="alert" className="mt-1.5 text-[0.8125rem] text-danger">
          {error}
        </p>
      ) : hint ? (
        <p id={`${id}-note`} className="mt-1.5 text-[0.8125rem] text-muted">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

export function TextField({
  label,
  hint,
  error,
  optional,
  prefix,
  suffix,
  className,
  ...props
}: ComponentProps<'input'> & FieldProps & { prefix?: string; suffix?: ReactNode }) {
  const id = useId();
  return (
    <Field id={id} {...{ label, hint, error }} optional={optional === true}>
      <div className="relative">
        {prefix ? (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 left-3.5 grid place-items-center font-medium text-muted"
          >
            {prefix}
          </span>
        ) : null}
        <input
          id={id}
          aria-invalid={Boolean(error)}
          aria-describedby={error || hint ? `${id}-note` : undefined}
          className={clsx(
            control,
            error ? 'border-danger' : 'border-line hover:border-faint',
            prefix && 'pl-8',
            suffix ? 'pr-12' : '',
            className,
          )}
          {...props}
        />
        {suffix ? (
          <div className="absolute inset-y-0 right-1.5 grid place-items-center">{suffix}</div>
        ) : null}
      </div>
    </Field>
  );
}

export function SelectField({
  label,
  hint,
  error,
  optional,
  children,
  ...props
}: ComponentProps<'select'> & FieldProps) {
  const id = useId();
  return (
    <Field id={id} {...{ label, hint, error }} optional={optional === true}>
      <div className="relative">
        <select
          id={id}
          aria-invalid={Boolean(error)}
          aria-describedby={error || hint ? `${id}-note` : undefined}
          className={clsx(
            control,
            'appearance-none truncate pr-10',
            error ? 'border-danger' : 'border-line hover:border-faint',
          )}
          {...props}
        >
          {children}
        </select>
        <ChevronDown
          aria-hidden="true"
          className="pointer-events-none absolute top-3.5 right-3.5 size-4 text-muted"
        />
      </div>
    </Field>
  );
}

/** A compact select for filter bars. */
export function FilterSelect({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: readonly (readonly [value: string, label: string])[];
}) {
  return (
    <label className="relative block">
      <span className="sr-only">{label}</span>
      <select
        value={value}
        onChange={(event) => {
          onChange(event.target.value);
        }}
        className="h-10 w-full appearance-none rounded-xl border border-line bg-white pr-9 pl-3.5 text-sm font-medium transition-colors hover:border-faint"
      >
        {options.map(([optionValue, optionLabel]) => (
          <option key={optionValue} value={optionValue}>
            {optionLabel}
          </option>
        ))}
      </select>
      <ChevronDown
        aria-hidden="true"
        className="pointer-events-none absolute top-3 right-3 size-4 text-muted"
      />
    </label>
  );
}

export function Segmented<T extends string | number>({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: T;
  onChange: (value: T) => void;
  options: readonly (readonly [value: T, label: string])[];
}) {
  return (
    <div role="group" aria-label={label} className="inline-flex rounded-xl bg-navy/5 p-1">
      {options.map(([optionValue, optionLabel]) => (
        <button
          key={optionValue}
          type="button"
          aria-pressed={optionValue === value}
          onClick={() => {
            onChange(optionValue);
          }}
          className={clsx(
            'h-8 rounded-lg px-3 text-sm font-medium transition-colors',
            optionValue === value ? 'bg-white text-navy shadow-card' : 'text-muted hover:text-ink',
          )}
        >
          {optionLabel}
        </button>
      ))}
    </div>
  );
}
