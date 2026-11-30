import React, { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../../hooks/useSession.js';
import type { AssistantCat } from './CatLaunchers.js';
import { parseWizardInputs, parseWizardIntent } from './wizardIntent.js';

type AssistantAction = 'scan' | 'resolve' | 'apply';
interface AssistantRun {
  id: string;
  action: AssistantAction;
  url: string | null;
  awlId: string | null;
  state: string;
  version: number;
}
interface AssistantEvent {
  id: number;
  type: string;
  payload: unknown;
  createdAt: string;
}
interface ChatMessage {
  id: string;
  role: 'assistant' | 'user';
  text: string;
}
interface Props {
  cat: AssistantCat;
  onClose(): void;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function isTemplateRequest(message: string): boolean {
  return /\b(?:show|share)\b.{0,40}\btemplate\b|\btemplate\b.{0,40}\b(?:show|share)\b/i.test(message.trim());
}

async function responseError(response: Response): Promise<string> {
  try {
    const body = await response.json() as { error?: string };
    return body.error || `Request failed (${response.status}).`;
  } catch {
    return `Request failed (${response.status}).`;
  }
}

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const response = await apiFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(await responseError(response));
  return response.json() as Promise<T>;
}

function eventText(event: AssistantEvent): string | null {
  const payload = asRecord(event.payload);
  switch (event.type) {
    case 'input_required': {
      const fields = Array.isArray(payload.fields) ? payload.fields : [];
      return `I need ${fields.map((field) => field === 'job_url' ? 'a Greenhouse or Ashby job URL' : 'an AWL candidate ID').join(' and ')} to continue.`;
    }
    case 'scan_started': return 'Checking the job link and starting a fresh scan…';
    case 'template_ready': return typeof payload.message === 'string' ? payload.message : 'Scanned template is ready.';
    case 'resolution_started': return 'Resolving the required fields against candidate answers…';
    case 'resolution_ready': {
      if (payload.synthetic === true) return 'Synthetic local confirmation preview; no candidate record or application exists.';
      const missing = Array.isArray(payload.unresolvedRequiredFingerprints) ? payload.unresolvedRequiredFingerprints.length : 0;
      return missing ? `Candidate and job are matched. ${missing} required answer${missing === 1 ? '' : 's'} need your input.` : 'Candidate and job are matched. Review the details before confirming any application.';
    }
    case 'answer_saved': return 'Answer saved to the candidate QA bank.';
    case 'wizard_failed': return typeof payload.message === 'string' ? payload.message : 'The workflow failed. No successful result was reported.';
    case 'awaiting_submission_confirmation': return payload.synthetic === true ? 'This fixture preview cannot submit; no application will be sent.' : 'Review the candidate and job below. Submitting requires your confirmation.';
    case 'submission_confirmed': return 'The application is confirmed.';
    case 'submission_unconfirmed': return 'Submission could not be confirmed. The system will not submit again automatically.';
    case 'captcha_required': return 'An interactive challenge stopped this run. Same-session challenge handoff is not available yet.';
    case 'recovery_finished': return typeof payload.message === 'string' ? payload.message : 'Recovery finished; check the run status for the result.';
    default: return null;
  }
}

export function AssistantPanel({ cat, onClose }: Props) {
  const isWizard = cat === 'wizard';
  const [action, setAction] = useState<AssistantAction>('scan');
  const [jobUrl, setJobUrl] = useState('');
  const [awlId, setAwlId] = useState('');
  const [text, setText] = useState('');
  const [run, setRun] = useState<AssistantRun | null>(null);
  const [events, setEvents] = useState<AssistantEvent[]>([]);
  const [messages, setMessages] = useState<ChatMessage[]>([{ id: 'welcome', role: 'assistant', text: isWizard
    ? 'I can guide a Greenhouse or Ashby job. Type “scan <job URL>”, “resolve <job URL> AWL-123”, or “apply for this <job URL> AWL-123”, or use the workflow form.'
    : 'I can answer questions about recent activity, application status, and recorded failure evidence.' }]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [template, setTemplate] = useState<unknown | null>(null);
  const [showTemplate, setShowTemplate] = useState(false);
  const [proofUrl, setProofUrl] = useState('');
  const [answerValues, setAnswerValues] = useState<Record<string, string>>({});
  const lastEventId = useRef(0);
  const messageListRef = useRef<HTMLDivElement>(null);

  const appendMessage = useCallback((role: ChatMessage['role'], value: string) => {
    if (!value.trim()) return;
    setMessages((current) => [...current, { id: `${Date.now()}-${Math.random()}`, role, text: value }]);
  }, []);

  useEffect(() => {
    messageListRef.current?.scrollTo({ top: messageListRef.current.scrollHeight, behavior: 'smooth' });
  }, [messages, events]);

  useEffect(() => {
    if (!run) return;
    let disposed = false;
    const refresh = async () => {
      try {
        const [runResponse, eventResponse] = await Promise.all([
          apiFetch(`/api/assistant/${encodeURIComponent(run.id)}`),
          apiFetch(`/api/assistant/${encodeURIComponent(run.id)}/events?after=${lastEventId.current}`),
        ]);
        if (!runResponse.ok || !eventResponse.ok) throw new Error(await responseError(!runResponse.ok ? runResponse : eventResponse));
        const [runBody, eventBody] = await Promise.all([runResponse.json(), eventResponse.json()]) as [
          { run: AssistantRun }, { events: AssistantEvent[] },
        ];
        if (disposed) return;
        setRun(runBody.run);
        const incoming = eventBody.events || [];
        if (incoming.length) {
          lastEventId.current = Math.max(lastEventId.current, ...incoming.map((event) => event.id));
          setEvents((current) => {
            const known = new Set(current.map((event) => event.id));
            return [...current, ...incoming.filter((event) => !known.has(event.id))];
          });
          incoming.forEach((event) => {
            const line = eventText(event);
            if (line) appendMessage('assistant', line);
          });
        }
      } catch (cause) {
        if (!disposed) setError(cause instanceof Error ? cause.message : 'Could not refresh this assistant run.');
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 1800);
    return () => { disposed = true; window.clearInterval(timer); };
  }, [run?.id, appendMessage]);

  const createWizardRun = async (input: { action: AssistantAction; url?: string; awlId?: string }) => {
    setEvents([]);
    setTemplate(null);
    setShowTemplate(false);
    setProofUrl('');
    lastEventId.current = 0;
    setAction(input.action);
    setJobUrl(input.url || '');
    setAwlId(input.awlId || '');
    setRun(null);
    try {
      const body = await postJson<{ run: AssistantRun }>('/api/assistant', { action: input.action, url: input.url, awlId: input.awlId });
      setRun(body.run);
      appendMessage('assistant', 'Run created. I will report only results returned by the protected assistant service.');
    } catch (cause) {
      setRun(null);
      setError(cause instanceof Error ? cause.message : 'Could not start the workflow.');
      appendMessage('assistant', cause instanceof Error ? cause.message : 'Could not start the workflow.');
    }
  };

  const startRun = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    appendMessage('user', `${action[0].toUpperCase()}${action.slice(1)}${jobUrl ? ` · ${jobUrl}` : ''}${awlId ? ` · ${awlId}` : ''}`);
    try { await createWizardRun({ action, url: jobUrl.trim() || undefined, awlId: awlId.trim() || undefined }); }
    finally { setBusy(false); }
  };

  const sendInput = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!text.trim()) return;
    const answer = text.trim();
    setText('');
    setBusy(true);
    setError('');
    appendMessage('user', answer);
    try {
      if (!isWizard) {
        const body = await postJson<{ answer?: { text?: string; evidenceIds?: string[] } }>('/api/assistant/vinsmoke', { text: answer });
        appendMessage('assistant', body.answer?.text || 'No answer was returned from application records.');
      } else if (!run) {
        if (isTemplateRequest(answer)) {
          appendMessage('assistant', 'There is no Wizard run to share a template from yet. Start a scan first.');
          return;
        }
        const intent = parseWizardIntent(answer);
        if (!intent) {
          appendMessage('assistant', 'I can only start scan, resolve, or apply workflows. Try “scan <job URL>”, “resolve <job URL> AWL-123”, or “apply for this <job URL> AWL-123”. Apply still requires a separate confirmation after I show the candidate and job.');
          return;
        }
        await createWizardRun(intent);
      } else if (isTemplateRequest(answer)) {
        await loadTemplate(true);
      } else if (run.state === 'awaiting_input') {
        const requested = [...events].reverse().find((item) => item.type === 'input_required');
        const fields = asRecord(requested?.payload).fields;
        const missing = Array.isArray(fields) ? fields : [];
        const parsed = parseWizardInputs(answer);
        const intent = parseWizardIntent(answer);
        if (intent && intent.action !== run.action) {
          appendMessage('assistant', `This run is for ${run.action}. Close it before starting a different workflow.`);
          return;
        }
        const jobUrlInput = missing.includes('job_url') ? parsed.jobUrl : undefined;
        const awlIdInput = missing.includes('awl_id') ? parsed.awlId : undefined;
        if (!jobUrlInput && !awlIdInput) {
          appendMessage('assistant', `I still need ${missing.map((field) => field === 'job_url' ? 'a Greenhouse or Ashby job URL' : 'a candidate AWL ID').join(' and ')}. Type the missing URL or AWL ID here, use the input above, ask to show/share a ready template, or close this run to start a different workflow.`);
          return;
        }
        const result = await postJson<{ run: AssistantRun }>(`/api/assistant/${encodeURIComponent(run.id)}/input`, { jobUrl: jobUrlInput, awlId: awlIdInput });
        setRun(result.run);
      } else {
        appendMessage('assistant', 'I do not process free-form messages during a run. Supported follow-ups: show or share this run’s scanned template, provide the missing job URL or AWL ID requested by the run, or close it and start a new scan/resolve/apply request. An apply still needs the separate confirmation button.');
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'The assistant request failed.';
      setError(message);
      appendMessage('assistant', message);
    } finally { setBusy(false); }
  };

  const submitAnswer = async (fingerprint: string) => {
    if (!run || !answerValues[fingerprint]?.trim()) return;
    setBusy(true);
    setError('');
    try {
      await postJson(`/api/assistant/${encodeURIComponent(run.id)}/input`, { fingerprint, answer: answerValues[fingerprint].trim() });
      setAnswerValues((values) => ({ ...values, [fingerprint]: '' }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The answer could not be saved.');
    } finally { setBusy(false); }
  };

  const continueWithMissingInputs = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!run) return;
    setBusy(true);
    setError('');
    try {
      const result = await postJson<{ run: AssistantRun }>(`/api/assistant/${encodeURIComponent(run.id)}/input`, {
        jobUrl: jobUrl.trim() || undefined,
        awlId: awlId.trim() || undefined,
      });
      setRun(result.run);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'The workflow could not continue.';
      setError(message);
      appendMessage('assistant', message);
    } finally { setBusy(false); }
  };

  const confirmRun = async () => {
    if (!run) return;
    const ready = [...events].reverse().find((event) => event.type === 'resolution_ready');
    const data = asRecord(ready?.payload);
    const confirmation = {
      candidateName: String(data.candidateName || ''), awlId: String(data.awlId || run.awlId || ''),
      companyName: String(data.companyName || ''), jobTitle: String(data.jobTitle || ''), jobUrl: String(data.jobUrl || run.url || ''),
    };
    setBusy(true);
    setError('');
    try {
      const result = await postJson<{ run: AssistantRun }>(`/api/assistant/${encodeURIComponent(run.id)}/confirm`, { expectedVersion: run.version, confirmation });
      setRun(result.run);
      appendMessage('assistant', 'Confirmation was sent to the submission service. I will report its returned outcome.');
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'Submission confirmation failed.';
      setError(message);
      appendMessage('assistant', message);
    } finally { setBusy(false); }
  };

  const loadTemplate = async (announce = false) => {
    if (!run) return;
    setBusy(true);
    setError('');
    try {
      const response = await apiFetch(`/api/assistant/${encodeURIComponent(run.id)}/template`);
      if (!response.ok) throw new Error(await responseError(response));
      const body = await response.json() as { template: unknown };
      setTemplate(body.template);
      setShowTemplate(true);
      if (announce) appendMessage('assistant', asRecord(body.template).synthetic === true
        ? 'Here is the synthetic fixture template returned for this local test.'
        : 'Here is the scanned template returned for this run.');
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Template is unavailable.'); }
    finally { setBusy(false); }
  };

  const loadProof = async () => {
    if (!run) return;
    setBusy(true);
    setError('');
    try {
      const response = await apiFetch(`/api/assistant/${encodeURIComponent(run.id)}/proof`);
      if (!response.ok) throw new Error(await responseError(response));
      const body = await response.json() as { proofUrl: string };
      setProofUrl(body.proofUrl);
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Proof is unavailable.'); }
    finally { setBusy(false); }
  };

  const latestResolution = [...events].reverse().find((event) => event.type === 'resolution_ready');
  const resolution = asRecord(latestResolution?.payload);
  const unresolved = new Set(Array.isArray(resolution.unresolvedRequiredFingerprints) ? resolution.unresolvedRequiredFingerprints.filter((value): value is string => typeof value === 'string') : []);
  const requiredFields = Array.isArray(resolution.requiredFields) ? resolution.requiredFields.map(asRecord) : [];
  const missingFields = requiredFields.filter((field) => !String(field.value || '').trim() || field.source === 'unresolved');
  const confirmationPending = run?.state === 'awaiting_confirmation';
  const terminal = run && ['confirmed', 'unconfirmed', 'failed', 'cancelled'].includes(run.state);

  return (
    <aside className="assistant-panel" aria-label={`${isWizard ? 'Wizard' : 'Mr. Vinsmoke'} chat`}>
      <header className="assistant-panel__header">
        <div>
          <p className="assistant-panel__eyebrow">ApplyWizz assistant</p>
          <h2>{isWizard ? 'Wizard' : 'Mr. Vinsmoke'}</h2>
          <p>{isWizard ? 'Guided Greenhouse and Ashby workflows' : 'Read-only application records'}</p>
        </div>
        <button type="button" className="assistant-icon-button" onClick={onClose} aria-label="Close assistant">×</button>
      </header>

      <div className="assistant-messages" ref={messageListRef} aria-live="polite" aria-relevant="additions text">
        {messages.map((message) => <div key={message.id} className={`assistant-message assistant-message--${message.role}`}>{message.text}</div>)}
        {events.map((event) => <div key={`event-${event.id}`} className="assistant-event-label">Run {run?.state || 'active'} · {new Date(event.createdAt).toLocaleTimeString()}</div>)}
      </div>

      {error && <div className="assistant-error" role="alert">{error}</div>}
      {run && <div className="assistant-run-status" role="status"><span className={`assistant-status-dot ${terminal ? 'assistant-status-dot--done' : ''}`} />Run status: {run.state}</div>}

      {isWizard && run && (
        <section className="assistant-actions" aria-label="Wizard run actions">
          {run.state === 'awaiting_input' && (() => {
            const request = [...events].reverse().find((event) => event.type === 'input_required');
            const fields = asRecord(request?.payload).fields;
            const requiredInputs = Array.isArray(fields) ? fields : [];
            return <form className="assistant-input-form" onSubmit={(event) => void continueWithMissingInputs(event)}>
              <p className="assistant-helper">I need a little more information to continue this workflow.</p>
              {requiredInputs.includes('job_url') && <><label htmlFor="assistant-missing-url">Greenhouse or Ashby job URL</label><input id="assistant-missing-url" type="url" value={jobUrl} onChange={(event) => setJobUrl(event.target.value)} required /></>}
              {requiredInputs.includes('awl_id') && <><label htmlFor="assistant-missing-awl">Candidate AWL ID</label><input id="assistant-missing-awl" value={awlId} onChange={(event) => setAwlId(event.target.value)} required /></>}
              <button type="submit" disabled={busy}>Continue</button>
            </form>;
          })()}
          {missingFields.map((field, index) => {
            const label = String(field.label || 'Required answer');
            const fingerprint = String(field.fingerprint || [...unresolved][index] || '');
            const key = fingerprint || label;
            return (
              <form className="assistant-answer" key={key} onSubmit={(event) => { event.preventDefault(); void submitAnswer(fingerprint); }}>
                <label htmlFor={`assistant-answer-${key}`}>{label}</label>
                <div className="assistant-answer__row">
                  <input id={`assistant-answer-${key}`} value={answerValues[fingerprint] || ''} onChange={(event) => setAnswerValues((values) => ({ ...values, [fingerprint]: event.target.value }))} />
                  <button type="submit" disabled={busy || !fingerprint}>Save</button>
                </div>
              </form>
            );
          })}
          {confirmationPending && <section className="assistant-confirm" aria-label="Submission confirmation">
            <strong>{resolution.synthetic === true ? 'Synthetic application preview' : 'Confirm this application'}</strong>
            <p>Candidate: {String(resolution.candidateName || run.awlId)} · {String(resolution.jobTitle || 'Job title unavailable')} at {String(resolution.companyName || 'Company unavailable')}</p>
            <p className="assistant-confirm__url">Job URL: {String(resolution.jobUrl || run.url || 'Job URL unavailable')}</p>
            <p className="assistant-helper">{resolution.synthetic === true ? 'Local fixture only. No job page or candidate record was contacted.' : 'This action requests a live application. The service may reject it if submission is disabled.'}</p>
            <button type="button" disabled={busy} onClick={() => void confirmRun()}>{resolution.synthetic === true ? 'Confirm fixture preview' : 'Confirm and submit'}</button>
          </section>}
          <div className="assistant-action-row">
            {run.state === 'scanning' || run.state === 'resolving' ? <span className="assistant-helper">Working…</span> : null}
            {events.some((event) => event.type === 'template_ready') && <button type="button" className="assistant-secondary-button" disabled={busy} onClick={() => void loadTemplate()}>{showTemplate ? 'Refresh template' : 'Show scanned fields'}</button>}
            {run.state === 'confirmed' && <button type="button" className="assistant-secondary-button" disabled={busy} onClick={() => void loadProof()}>View proof</button>}
          </div>
          {showTemplate && <pre className="assistant-template">{JSON.stringify(template, null, 2)}</pre>}
          {proofUrl && <div className="assistant-proof"><img src={proofUrl} alt="Application web proof screenshot" /><a href={proofUrl} target="_blank" rel="noreferrer">Open web proof</a></div>}
          {events.some((event) => event.type === 'captcha_required') && <p className="assistant-helper">Interactive CAPTCHA control is unavailable; this run remains paused or failed according to server status.</p>}
        </section>
      )}

      {!run && isWizard && <form className="assistant-start-form" onSubmit={(event) => void startRun(event)}>
        <label htmlFor="assistant-action">Workflow</label>
        <select id="assistant-action" value={action} onChange={(event) => setAction(event.target.value as AssistantAction)}>
          <option value="scan">Scan a job</option><option value="resolve">Resolve a candidate</option><option value="apply">Prepare an application</option>
        </select>
        <label htmlFor="assistant-job-url">Greenhouse or Ashby job URL</label>
        <input id="assistant-job-url" type="url" value={jobUrl} onChange={(event) => setJobUrl(event.target.value)} placeholder="https://…" />
        {action !== 'scan' && <><label htmlFor="assistant-awl-id">Candidate AWL ID</label><input id="assistant-awl-id" value={awlId} onChange={(event) => setAwlId(event.target.value)} placeholder="AWL-…" /></>}
        <button type="submit" disabled={busy}>{busy ? 'Starting…' : 'Start workflow'}</button>
      </form>}

      {!run && isWizard && <form className="assistant-composer" onSubmit={(event) => void sendInput(event)}>
        <label className="sr-only" htmlFor="assistant-message">Message</label>
        <input id="assistant-message" value={text} onChange={(event) => setText(event.target.value)} placeholder="Type a scan, resolve, or apply request…" />
        <button type="submit" disabled={busy || !text.trim()} aria-label="Send message">Send</button>
      </form>}

      {run && <form className="assistant-composer" onSubmit={(event) => void sendInput(event)}>
        {!isWizard && <p className="assistant-helper">Ask about status, failure evidence, or recent activity.</p>}
        <label className="sr-only" htmlFor="assistant-message">Message</label>
        <input id="assistant-message" value={text} onChange={(event) => setText(event.target.value)} placeholder={isWizard ? 'Add context or a missing detail…' : 'Ask about an application…'} />
        <button type="submit" disabled={busy || !text.trim()} aria-label="Send message">Send</button>
      </form>}
      {!run && !isWizard && <form className="assistant-composer" onSubmit={(event) => {
        // Vinsmoke requests do not create runs; use the same protected read-only endpoint directly.
        void (async () => {
          event.preventDefault();
          const question = text.trim();
          if (!question) return;
          setText(''); setBusy(true); setError(''); appendMessage('user', question);
          try { const result = await postJson<{ answer?: { text?: string } }>('/api/assistant/vinsmoke', { text: question }); appendMessage('assistant', result.answer?.text || 'No answer was returned from application records.'); }
          catch (cause) { const message = cause instanceof Error ? cause.message : 'The assistant request failed.'; setError(message); appendMessage('assistant', message); }
          finally { setBusy(false); }
        })();
      }}>
        <p className="assistant-helper">Three read-only topics: status, failure evidence, and recent activity.</p>
        <label className="sr-only" htmlFor="assistant-message">Message</label>
        <input id="assistant-message" value={text} onChange={(event) => setText(event.target.value)} placeholder="Ask about an application…" />
        <button type="submit" disabled={busy || !text.trim()} aria-label="Send message">Send</button>
      </form>}
    </aside>
  );
}
