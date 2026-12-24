type Props = {
  id: string;
  label: string;
  type?: string;
  required?: boolean;
  defaultValue?: string | number;
  error?: string;
  hint?: string;
  autoComplete?: string;
  maxLength?: number;
  min?: number;
  max?: number;
  step?: string;
  inputMode?: "numeric" | "text" | "email" | "decimal";
  pattern?: string;
  placeholder?: string;
};

export function FormField({ id, label, error, hint, ...input }: Props) {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      <input
        id={id}
        name={id}
        aria-invalid={Boolean(error)}
        aria-describedby={error ? `${id}-error` : hint ? `${id}-hint` : undefined}
        className="h-11 rounded-lg border border-neutral-300 bg-transparent px-3 aria-[invalid=true]:border-red-500 dark:border-neutral-700"
        {...input}
      />
      {hint && !error && (
        <p id={`${id}-hint`} className="text-xs text-neutral-500">
          {hint}
        </p>
      )}
      {error && (
        <p id={`${id}-error`} className="text-sm text-red-600 dark:text-red-400">
          {error}
        </p>
      )}
    </div>
  );
}

export function FormError({ message }: { message?: string }) {
  if (!message) return null;
  return (
    <p role="alert" className="rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200">
      {message}
    </p>
  );
}

export function SubmitButton({ pending, children, pendingLabel }: { pending: boolean; children: React.ReactNode; pendingLabel: string }) {
  return (
    <button
      type="submit"
      disabled={pending}
      className="h-11 rounded-lg bg-neutral-900 px-5 font-medium text-white disabled:opacity-50 dark:bg-white dark:text-neutral-900"
    >
      {pending ? pendingLabel : children}
    </button>
  );
}
