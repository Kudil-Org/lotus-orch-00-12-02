// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { useState, type FormEvent } from 'react';
import { validateUiForm, type UiFormTemplate } from '../lib/form-validator';
import { resolveFormButtonHref } from '../lib/form-link';

interface DynamicFormCardProps {
  demo?: boolean;
  form: UiFormTemplate;
  accessGrantAddress: string | null;
  submitting: boolean;
  serverError: string | null;
  draft?: Record<string, string | boolean>;
  onDraftChange?: (draft: Record<string, string | boolean>) => void;
  conversational?: boolean;
  reviewReady?: boolean;
  onSubmit: (answers: Record<string, string | boolean>) => Promise<void>;
}

export function DynamicFormCard({
  demo,
  form,
  accessGrantAddress,
  submitting,
  serverError,
  onSubmit,
  draft,
  onDraftChange,
  conversational = false,
  reviewReady = false,
}: DynamicFormCardProps) {
  const [localValues, setLocalValues] = useState<Record<string, string | boolean>>(() => {
    const init: Record<string, string | boolean> = {};
    for (const f of form.fields) {
      init[f.id] = f.kind === 'yes' ? false : '';
    }
    return init;
  });
  const values = draft ?? localValues;
  const setValues = (update: (prev: Record<string, string | boolean>) => Record<string, string | boolean>) => {
    const next = update(values);
    if (onDraftChange) onDraftChange(next);
    else setLocalValues(next);
  };
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [manual, setManual] = useState(false);
  const expanded = !conversational || manual || reviewReady;

  const demoGrant = !!demo && form.button?.opens === 'access-grant';
  const buttonHref = resolveFormButtonHref(form.button, accessGrantAddress, !!demo);

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const complete = Object.fromEntries(form.fields.map(f => [f.id, values[f.id] ?? (f.kind === "yes" ? false : "")]));
    const validationErrors = validateUiForm(form, complete);
    setErrors(validationErrors);
    if (Object.keys(validationErrors).length > 0) {
      return;
    }
    await onSubmit(complete);
  }

  return (
    <div className="orch-card" data-testid={`form-card-${form.id}`}>
      <h2 className="orch-card-title">{form.title}</h2>
      {expanded && <p className="orch-card-intro">{demoGrant
        ? 'Open the real AWS CloudFormation console to see the AWS sign-in or console page. Return here to complete the simulated access grant. Do not create a real stack for this demo.'
        : demo && form.button?.opens === 'address'
          ? 'Open the official page to see how this step works. For the local demo you can return here without creating a real account and use sample details.'
          : form.intro}</p>}

      {form.button && buttonHref && (
        <div className="orch-action-row">
            <a
              href={buttonHref}
              target="_blank"
              rel="noopener noreferrer"
              className="orch-btn orch-btn-secondary"
              data-testid={`form-button-${form.id}`}
            >
              {demoGrant ? 'Open AWS CloudFormation console' : form.button.label}
            </a>
        </div>
      )}
      {demoGrant && <p className="orch-help demo-external-notice" data-testid="demo-aws-preview-note">Local demo only: no AWS permissions are granted. Enter a sample account number and tick the simulated confirmation below when ready.</p>}

      {conversational && !reviewReady && <button type="button" className="link form-review-toggle" aria-expanded={expanded} onClick={()=>setManual(v=>!v)}>{manual?'Hide full form':'Review or fill the form manually'}</button>}
      <form hidden={!expanded} onSubmit={handleSubmit} noValidate>
        {form.fields.map((field) => {
          const val = values[field.id] ?? (field.kind === "yes" ? false : "");
          const err = errors[field.id];
          const inputId = `field-${form.id}-${field.id}`;

          return (
            <div className="orch-field" key={field.id}>
              {field.kind === 'yes' ? (
                <label className="orch-checkbox-label" htmlFor={inputId}>
                  <input
                    id={inputId}
                    name={field.id}
                    type="checkbox"
                    checked={Boolean(val)}
                    onChange={(ev) => setValues((prev) => ({ ...prev, [field.id]: ev.target.checked }))}
                  />
                  <span>{demoGrant && field.id === 'done' ? 'Simulate AWS showing CREATE_COMPLETE' : field.label}</span>
                </label>
              ) : (
                <>
                  <label className="orch-label" htmlFor={inputId}>
                    {demoGrant && field.id === 'account' ? 'Sample AWS account number' : field.label}
                  </label>
                  {field.kind === 'choice' ? (
                    <select
                      id={inputId}
                      name={field.id}
                      className="orch-input"
                      value={typeof val === 'string' ? val : ''}
                      onChange={(ev) => setValues((prev) => ({ ...prev, [field.id]: ev.target.value }))}
                    >
                      <option value="">Select an option.</option>
                      {(field.choices ?? []).map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.label}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      id={inputId}
                      name={field.id}
                      className="orch-input"
                      type={field.kind === 'email' ? 'email' : 'text'}
                      inputMode={field.kind === 'digits' ? 'numeric' : undefined}
                      value={typeof val === 'string' ? val : ''}
                      onChange={(ev) => setValues((prev) => ({ ...prev, [field.id]: ev.target.value }))}
                    />
                  )}
                </>
              )}
              {field.help && <div className="orch-help">{demoGrant && field.id === 'account' ? 'Use twelve sample digits, for example 111122223333.' : demoGrant && field.id === 'done' ? 'This confirmation is simulated; it does not grant any AWS access.' : field.help}</div>}
              {err && (
                <div className="orch-error" role="alert" data-testid={`field-error-${field.id}`}>
                  {err}
                </div>
              )}
            </div>
          );
        })}

        {serverError && (
          <div className="orch-error" role="alert" data-testid="form-server-error">
            {serverError}
          </div>
        )}

        <button
          type="submit"
          className="orch-btn orch-btn-primary"
          disabled={submitting}
          data-testid={`form-submit-${form.id}`}
        >
          {submitting ? 'Sending.' : form.send_label}
        </button>
      </form>
    </div>
  );
}
