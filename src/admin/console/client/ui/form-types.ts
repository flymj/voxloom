// Pure form data contracts. Domain adapters may depend on these without
// importing the browser renderer (or its DOM types) into server-side tests.
export type FormValues = Record<string, string | boolean>;
export interface FormField {
  key: string; label: string; kind?: "text" | "password" | "url" | "number" | "textarea" | "select" | "checkbox" | "datetime-local" | "time";
  required?: boolean; disabled?: boolean; hint?: string; options?: Array<[string, string]>;
  min?: string; max?: string; step?: string;
  /* Fields sharing a section render as one dense block instead of one stacked
     row each, which keeps a long catalog scannable. */
  section?: string; meta?: string; tag?: string;
}
export interface FormSection { title: string; hint?: string; filterable?: boolean; }
