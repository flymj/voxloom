import { useRef, useState } from "react";
import { isAbortError } from "../transport/api.ts";

/** Own one submit per mounted form, including submit events before React commits the disabled button. */
export function useEditorSubmit(fallback: string, initialError = "") {
  const submitted = useRef(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(initialError);

  async function submit(save: () => Promise<void>): Promise<void> {
    if (submitted.current) return;
    submitted.current = true;
    setSaving(true);
    setError("");
    try {
      await save();
    } catch (cause) {
      if (isAbortError(cause)) return;
      setError(cause instanceof Error && cause.message ? cause.message : fallback);
      submitted.current = false;
      setSaving(false);
    }
  }

  return { saving, error, setError, submit };
}
