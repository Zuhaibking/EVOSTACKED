/**
 * `lib/use-record-form.ts` of every generated Next.js project: one tested implementation of the form
 * lifecycle, supplied by EvoStack instead of being written again (differently, and often wrongly) by
 * the model for each form. It costs no output tokens and keeps "success" tied to a stored record.
 */
export const FORM_HELPER_PATH = 'lib/use-record-form.ts'
const IMPORTS_HELPER = /from\s+['"](?:@\/|~\/|(?:\.\.?\/)+)(?:lib\/)?use-record-form['"]/

export const FORM_HELPER_SOURCE = `import { useRef, useState } from 'react';
import type { FormEvent } from 'react';

export type FormValues = Record<string, string>;
export type FieldErrors = Record<string, string | undefined>;
type Status = 'idle' | 'submitting' | 'success' | 'error';

type Options = {
  /** Return a message per invalid field name; return {} when everything is fine. */
  validate?: (values: FormValues) => FieldErrors;
  /** Values that are not inputs, such as cart items and the total. */
  extra?: Record<string, unknown>;
  /** Runs only after the record was stored. */
  onSuccess?: (values: FormValues) => void;
};

type EvoClient = {
  submit: (
    collection: string,
    data: Record<string, unknown>,
    options?: { toast?: boolean },
  ) => Promise<unknown>;
};

const NOT_CONNECTED = 'This form is not connected to a backend yet, so nothing was sent.';

function readValues(form: HTMLFormElement): FormValues {
  const values: FormValues = {};
  new FormData(form).forEach((value, name) => {
    if (typeof value !== 'string') return;
    const text = value.trim();
    values[name] = values[name] ? \`\${values[name]}, \${text}\` : text;
  });
  return values;
}

/**
 * Submits a form to a collection of the project's backend.
 * Success is reported only once the record is stored; after an error the visitor's input is kept.
 */
export function useRecordForm(collection: string, options: Options = {}) {
  const [status, setStatus] = useState<Status>('idle');
  const [error, setError] = useState('');
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const sending = useRef(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (sending.current) return;

    const form = event.currentTarget;
    const values = readValues(form);
    const invalid = Object.entries(options.validate?.(values) ?? {}).filter(([, message]) => message);
    setFieldErrors(Object.fromEntries(invalid));
    if (invalid.length > 0) {
      setStatus('error');
      setError('Please check the highlighted fields.');
      return;
    }

    sending.current = true;
    setStatus('submitting');
    setError('');
    try {
      const client = (window as unknown as { evo?: EvoClient }).evo;
      if (!client) throw new Error(NOT_CONNECTED);
      await client.submit(collection, { ...values, ...options.extra }, { toast: false });
      form.reset();
      setStatus('success');
      options.onSuccess?.(values);
    } catch (cause) {
      setStatus('error');
      setError(cause instanceof Error && cause.message ? cause.message : 'Something went wrong. Please try again.');
    } finally {
      sending.current = false;
    }
  }

  function reset() {
    setStatus('idle');
    setError('');
    setFieldErrors({});
  }

  return {
    status,
    error,
    fieldErrors,
    isSubmitting: status === 'submitting',
    isSuccess: status === 'success',
    reset,
    formProps: {
      onSubmit: handleSubmit,
      'data-evo-collection': collection,
      'data-evo-managed': 'true',
      'aria-busy': status === 'submitting',
    },
  };
}
`

type SourceFile = { file_path: string; file_content: string }
export const isFormHelper = (path: string) => /^(?:\.\/)?lib\/use-record-form\.tsx?$/.test(path.replace(/\\/g, '/'))

/** Adds the helper (always the current version) to projects that import it. */
export function withFormHelper<T extends SourceFile>(files: T[]): (T | SourceFile)[] {
  if (!files.some((file) => IMPORTS_HELPER.test(file.file_content))) return files
  const helper = { file_path: FORM_HELPER_PATH, file_content: FORM_HELPER_SOURCE }
  const at = files.findIndex((file) => isFormHelper(file.file_path))
  return at < 0 ? [...files, helper] : files.map((file, i) => (i === at ? helper : file))
}
