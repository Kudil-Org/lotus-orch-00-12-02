// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { useState, type FormEvent } from 'react';
import type { OrchApiClient, UiCustomerRecord } from '../lib/orch-client';

interface OperatorPanelProps {
  customers: UiCustomerRecord[];
  client: OrchApiClient;
  onRefresh: () => Promise<void>;
}

export function OperatorPanel({ customers, client, onRefresh }: OperatorPanelProps) {
  const [inviteName, setInviteName] = useState('');
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteWorkflow, setInviteWorkflow] = useState('cloud-office');
  const [inviting, setInviting] = useState(false);
  const [selectedOutput, setSelectedOutput] = useState<string | null>(null);
  const [busyGuid, setBusyGuid] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  async function handleInvite(e: FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    if (!inviteName.trim() || !inviteEmail.trim() || !inviteWorkflow.trim()) {
      setErr('Name, email, and workflow ID are required.');
      return;
    }
    setInviting(true);
    setErr(null);
    try {
      const created = await client.createCustomer({
        name: inviteName.trim(),
        email: inviteEmail.trim(),
        workflow: inviteWorkflow.trim(),
      });
      setInviteName('');
      setInviteEmail('');
      setSelectedOutput(JSON.stringify(created, null, 2));
      await onRefresh();
    } catch (e2) {
      setErr(e2 instanceof Error ? e2.message : 'Invitation failed.');
    } finally {
      setInviting(false);
    }
  }

  async function runAction(customerGuid: string, fn: () => Promise<unknown>): Promise<void> {
    setBusyGuid(customerGuid);
    setErr(null);
    try {
      let res = await fn();
      for (
        let i = 0;
        i < 200 &&
        res &&
        typeof res === 'object' &&
        'job_guid' in res &&
        'status' in res &&
        res.status === 'working';
        i++
      ) {
        setSelectedOutput('Office job in progress. The result will appear here.');
        await new Promise((resolve) => setTimeout(resolve, 10000));
        res = await client.getJob(customerGuid, String(res.job_guid));
      }
      setSelectedOutput(JSON.stringify(res, null, 2));
      await onRefresh();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Action failed.');
    } finally {
      setBusyGuid(null);
    }
  }

  return (
    <div className="orch-card" data-testid="operator-panel">
      <div className="orch-header-row">
        <h2 className="orch-card-title">Customers</h2>
        <button
          type="button"
          className="orch-btn orch-btn-secondary"
          onClick={() => void onRefresh()}
          data-testid="operator-refresh-btn"
        >
          Refresh
        </button>
      </div>

      <form className="invite" onSubmit={handleInvite} data-testid="operator-invite-form">
        <input
          className="orch-input"
          type="text"
          placeholder="Customer name"
          value={inviteName}
          onChange={(ev) => setInviteName(ev.target.value)}
          data-testid="invite-name-input"
        />
        <input
          className="orch-input"
          type="email"
          placeholder="Customer email"
          value={inviteEmail}
          onChange={(ev) => setInviteEmail(ev.target.value)}
          data-testid="invite-email-input"
        />
        <input
          className="orch-input"
          type="text"
          placeholder="Workflow ID"
          value={inviteWorkflow}
          onChange={(ev) => setInviteWorkflow(ev.target.value)}
          data-testid="invite-workflow-input"
        />
        <button
          type="submit"
          className="orch-btn orch-btn-primary"
          disabled={inviting}
          data-testid="invite-submit-btn"
        >
          {inviting ? 'Inviting.' : 'Invite'}
        </button>
      </form>

      {busyGuid && (
        <div className="activity" role="status">
          <span className="dots">
            <i />
            <i />
            <i />
          </span>
          Checking the office
        </div>
      )}
      {err && (
        <div className="orch-error" role="alert">
          {err}
        </div>
      )}
      <div className="table-wrap">
        <table className="orch-table" data-testid="operator-customers-table">
          <thead>
            <tr>
              <th>Customer</th>
              <th>Status</th>
              <th>Step</th>
              <th>Office</th>
              <th>Care & Report</th>
            </tr>
          </thead>
          <tbody>
            {customers.map((c) => (
              <tr key={c.customer_guid}>
                <td>
                  <div>{c.name}</div>
                  <div className="orch-help">{c.email}</div>
                </td>
                <td>{c.status}</td>
                <td>{c.step ?? '-'}</td>
                <td>
                  {c.office.state}
                  {c.office.size ? ` (${c.office.size}, ${c.office.region})` : ''}
                </td>
                <td className="orch-action-cell">
                  <button
                    type="button"
                    className="orch-btn orch-btn-small"
                    disabled={busyGuid === c.customer_guid}
                    onClick={() => void runAction(c.customer_guid, () => client.getReport(c.customer_guid))}
                  >
                    Report
                  </button>
                  <button
                    type="button"
                    className="orch-btn orch-btn-small"
                    disabled={busyGuid === c.customer_guid || c.office.state !== 'ready'}
                    onClick={() =>
                      void runAction(c.customer_guid, () => client.startJob(c.customer_guid, 'check'))
                    }
                  >
                    Check
                  </button>
                  <button
                    type="button"
                    className="orch-btn orch-btn-small"
                    disabled={busyGuid === c.customer_guid || c.office.state !== 'ready'}
                    onClick={() =>
                      void runAction(c.customer_guid, () => client.startJob(c.customer_guid, 'update'))
                    }
                  >
                    Update
                  </button>
                  <button
                    type="button"
                    className="orch-btn orch-btn-small"
                    disabled={busyGuid === c.customer_guid || c.office.state !== 'ready'}
                    onClick={() =>
                      void runAction(c.customer_guid, () => client.startJob(c.customer_guid, 'restart'))
                    }
                  >
                    Restart
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {selectedOutput && (
        <pre className="orch-json-box" data-testid="operator-output">
          {selectedOutput}
        </pre>
      )}
    </div>
  );
}
