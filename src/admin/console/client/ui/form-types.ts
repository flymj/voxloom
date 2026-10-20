// Pure form data contracts. Domain adapters may depend on these without
// importing the browser renderer (or its DOM types) into server-side tests.
export type FormValues = Record<string, string | boolean>;
export interface FormField {
  key: string; label: string; kind?: "text" | "password" | "url" | "number" | "textarea" | "select" | "multiselect" | "checkbox" | "datetime-local" | "time";
  required?: boolean; disabled?: boolean; hint?: string; options?: Array<[string, string]>;
  min?: string; max?: string; step?: string;
  /* Fields sharing a section render as one dense block instead of one stacked
     row each, which keeps a long catalog scannable. */
  section?: string; meta?: string; tag?: string;
  /* For non-checkbox section fields: the values that count as "selected" in
     the section counter (for example an access mode other than "off"). */
  selectedValues?: string[];
  /* Name of a collapsed group (FeatureFormDefinition.folds) the field is rendered inside. A fold is for low-frequency,
     safe-default fields only; it opens by itself when a save or validation error is shown. */
  fold?: string;
}
export interface FormFold { title: string; summary?: (values: FormValues) => string; }
export interface FormSection { title: string; hint?: string; filterable?: boolean; countLabel?: string; wide?: boolean; }
