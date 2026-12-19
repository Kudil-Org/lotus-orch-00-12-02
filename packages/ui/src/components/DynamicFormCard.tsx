// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { useState, type FormEvent } from 'react';
import { validateUiForm, type UiFormTemplate } from '../lib/form-validator';

interface DynamicFormCardProps {
  form: UiFormTemplate;
  accessGrantAddress: string | null;
  submitting: boolean;
  serverError: string | null;
  onSubmit: (answers: Record<string, string | boolean>) => Promise<void>;
}

export function DynamicFormCard({
  form,
  accessGrantAddress,
  submitting,
  serverError,
  onSubmit,
}: DynamicFormCardProps) {
  const [values, setValues] = useState<Record<string, string | boolean>>(() => {
    const init: Record<string, string | boolean> = {};
    for (const f of form.fields) {
      init[f.id] = f.kind === 'yes' ? false : '';
    }
    return init;
  });
  const [errors, setErrors] = useState<Record<string, string>>({});

  const buttonHref =
    form.button?.opens === 'access-grant'
      ? accessGrantAddress
      : form.button?.opens === 'address'
        ? form.button.address
        : null;

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const validationErrors = validateUiForm(form, values);
    setErrors(validationErrors);
    if (Object.keys(validationErrors).length > 0) {
      return;
    }
    await onSubmit(values);
  }

  return (
    <div className="orch-card" data-testid={`form-card-${form.id}`}>
      <h2 className="orch-card-title">{form.title}</h2>
      <p className="orch-card-intro">{form.intro}</p>

      {form.button && buttonHref && (
        <div className="orch-action-row">
          <a
            href={buttonHref}
            target="_blank"
            rel="noopener noreferrer"
            className="orch-btn orch-btn-secondary"
            data-testid={`form-button-${form.id}`}
          >
            {form.button.label}
          </a>
        </div>
      )}

      <form onSubmit={handleSubmit} noValidate>
        {form.fields.map((field) => {
          const val = values[field.id];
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
                    onChange={(ev) =>
                      setValues((prev) => ({ ...prev, [field.id]: ev.target.checked }))
                    }
                  />
                  <span>{field.label}</span>
                </label>
              ) : (
                <>
                  <label className="orch-label" htmlFor={inputId}>
                    {field.label}
                  </label>
                  {field.kind === 'choice' ? (
                    <select
                      id={inputId}
                      name={field.id}
                      className="orch-input"
                      value={typeof val === 'string' ? val : ''}
                      onChange={(ev) =>
                        setValues((prev) => ({ ...prev, [field.id]: ev.target.value }))
                      }
                    >
                      <option value="">Select an option…</option>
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
                      onChange={(ev) =>
                        setValues((prev) => ({ ...prev, [field.id]: ev.target.value }))
                      }
                    />
                  )}
                </>
              )}
              {field.help && <div className="orch-help">{field.help}</div>}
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
          {submitting ? 'Sending…' : form.send_label}
        </button>
      </form>
    </div>
  );
}
