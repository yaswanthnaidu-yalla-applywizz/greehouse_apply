export type WizardAction = 'scan' | 'resolve' | 'apply';

export interface WizardIntent {
  action: WizardAction;
  url?: string;
  awlId?: string;
}

export interface WizardInputs {
  jobUrl?: string;
  awlId?: string;
}

const INTENT_PREFIX = /^(?:(?:please|can\s+you|please\s+can\s+you)\s+)*(scan|resolve|apply)\b/i;
const APPLY_SUFFIX = /\bapply\s+for\s+(?:this|the\s+job)\b/i;
const ACTION_WORD = /\b(scan|resolve|apply)\b/gi;
const URL_TOKEN = /https?:\/\/[^\s<>"']+/i;
const AWL_TOKEN = /\bAWL-\d+\b/i;

function cleanUrl(value: string | undefined): string | undefined {
  const cleaned = value?.replace(/[),.;!?]+$/, '').trim();
  return cleaned || undefined;
}

export function parseWizardIntent(message: string): WizardIntent | null {
  const bounded = message.trim();
  if (!bounded || bounded.length > 2000) return null;
  const prefix = INTENT_PREFIX.exec(bounded);
  const actions = [...bounded.matchAll(ACTION_WORD)];
  if (actions.length !== 1) return null;
  const suffix = APPLY_SUFFIX.exec(bounded);
  if (!prefix && (!suffix || !/^for\s+\S+\s+apply\s+for\s+(?:this|the\s+job)\b/i.test(bounded))) return null;
  if (/\b(?:do not|don't|never|not yet|not now|maybe)\b/i.test(bounded)) return null;

  const action = (prefix?.[1] || actions[0][1]).toLowerCase() as WizardAction;
  const url = cleanUrl(URL_TOKEN.exec(bounded)?.[0]);
  const awlId = AWL_TOKEN.exec(bounded)?.[0]?.toUpperCase();
  return { action, ...(url ? { url } : {}), ...(awlId ? { awlId } : {}) };
}

export function parseWizardInputs(message: string): WizardInputs {
  const bounded = message.trim();
  if (!bounded || bounded.length > 2000) return {};
  const intent = parseWizardIntent(bounded);
  const url = intent?.url || cleanUrl(URL_TOKEN.exec(bounded)?.[0]);
  const awlId = intent?.awlId || AWL_TOKEN.exec(bounded)?.[0]?.toUpperCase();
  return { ...(url ? { jobUrl: url } : {}), ...(awlId ? { awlId } : {}) };
}
