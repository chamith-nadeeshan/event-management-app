"use client";

import { useActionState } from "react";
import { Field, FormAlert, SubmitButton } from "@/components/form";
import { joinEvent, type JoinFormState } from "./actions";

export function JoinForm({ code }: { code: string }) {
  const [state, action] = useActionState<JoinFormState, FormData>(joinEvent.bind(null, code), {});
  const privacyError = state.fieldErrors?.privacy;

  return (
    <form action={action} className="space-y-4" noValidate>
      {state.error ? <FormAlert>{state.error}</FormAlert> : null}
      <Field
        label="Your name"
        name="displayName"
        autoComplete="name"
        hint="Shown to the organizer next to your photos."
        defaultValue={state.values?.displayName}
        error={state.fieldErrors?.displayName}
      />
      <div className="space-y-1.5">
        <label className="flex items-start gap-3 text-sm">
          <input
            type="checkbox"
            name="privacy"
            required
            aria-invalid={privacyError ? true : undefined}
            aria-describedby={privacyError ? "privacy-error" : undefined}
            className="mt-0.5 size-4 shrink-0 accent-brand"
          />
          <span className="text-muted">
            I understand the organizer can see, download and remove the photos I add, and may use them
            in the event album. I&apos;ll only add photos I&apos;m happy to share.
          </span>
        </label>
        {privacyError ? (
          <p id="privacy-error" className="text-sm text-danger">
            {privacyError}
          </p>
        ) : null}
      </div>
      <SubmitButton pendingLabel="Joining…">Join and add photos</SubmitButton>
    </form>
  );
}
