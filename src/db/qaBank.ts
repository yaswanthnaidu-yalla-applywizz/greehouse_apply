/**
 * @fileoverview Database operations for candidate question-and-answer bank (V2).
 * Table: `candidate_qa_bank`
 */

import fs from 'fs';
import path from 'path';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getDbClient, isSupabaseConfigured } from './client.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('QA Bank');

export interface QABankRow {
  id?: string;
  applywizz_id: string;
  question_fingerprint: string;
  question_label: string;
  field_type: string;
  value: string;
  source: 'ai' | 'manual';
  confidence?: number;
  created_at?: string;
  updated_at?: string;
}

/**
 * Retrieves a single cached QA answer by candidate ApplyWizz ID and question fingerprint.
 */
export async function getAnswer(
  applywizzId: string,
  questionFingerprint: string
): Promise<QABankRow | null> {
  if (isSupabaseConfigured()) {
    try {
      const supabase = getDbClient();
      const { data, error } = await supabase
        .from('gh_candidate_qa_bank')
        .select('*')
        .eq('applywizz_id', applywizzId)
        .eq('question_fingerprint', questionFingerprint)
        .maybeSingle();

      if (!error && data) {
        return data as QABankRow;
      }
    } catch (err: unknown) {
      log.warn('[QA Bank] Failed to fetch answer from Supabase:', err instanceof Error ? err.message : String(err));
    }
  }

  // Local JSON fallback (cache/qa_bank/{applywizzId}.json)
  const localPath = path.resolve(process.cwd(), 'cache', 'qa_bank', `${applywizzId}.json`);
  if (fs.existsSync(localPath)) {
    try {
      const answers = JSON.parse(fs.readFileSync(localPath, 'utf-8'));
      if (Array.isArray(answers)) {
        const found = answers.find(
          (a) =>
            a.question_fingerprint === questionFingerprint ||
            (a as any).questionFingerprint === questionFingerprint
        );
        if (found) return found as QABankRow;
      }
    } catch {}
  }

  return null;
}

/**
 * Upserts a QA answer into the candidate QA bank.
 * Keyed by unique constraint (applywizz_id, question_fingerprint).
 */
export async function upsertAnswer(entry: QABankRow): Promise<void> {
  const payload = {
    ...entry,
    updated_at: new Date().toISOString(),
  };

  if (isSupabaseConfigured()) {
    try {
      const supabase = getDbClient();
      const { error } = await supabase
        .from('gh_candidate_qa_bank')
        .upsert(payload, { onConflict: 'applywizz_id,question_fingerprint' });
      if (error) {
        throw new Error(error.message);
      }
      return;
    } catch (err: unknown) {
      log.warn('[QA Bank] Failed to fetch answer from Supabase:', err instanceof Error ? err.message : String(err));
    }
  }

  // Local JSON fallback
  try {
    const qaDir = path.resolve(process.cwd(), 'cache', 'qa_bank');
    if (!fs.existsSync(qaDir)) {
      fs.mkdirSync(qaDir, { recursive: true });
    }
    const localPath = path.join(qaDir, `${entry.applywizz_id}.json`);
    let list: QABankRow[] = [];
    if (fs.existsSync(localPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(localPath, 'utf-8'));
        if (Array.isArray(parsed)) list = parsed;
      } catch {}
    }
    const idx = list.findIndex((x) => x.question_fingerprint === entry.question_fingerprint);
    if (idx >= 0) {
      list[idx] = payload;
    } else {
      list.push(payload);
    }
    fs.writeFileSync(localPath, JSON.stringify(list, null, 2), 'utf-8');
  } catch {}
}

/** Upserts an answer to Supabase and fails unless the durable write is confirmed. */
export async function upsertAnswerConfirmed(entry: QABankRow, client?: SupabaseClient): Promise<void> {
  if (!client && !isSupabaseConfigured()) {
    throw new Error('QA answer was not saved: Supabase is not configured.');
  }

  const supabase = client ?? getDbClient();
  const { data, error } = await supabase
    .from('gh_candidate_qa_bank')
    .upsert({ ...entry, updated_at: new Date().toISOString() }, { onConflict: 'applywizz_id,question_fingerprint' })
    .select('applywizz_id,question_fingerprint')
    .maybeSingle();

  if (error) throw new Error(`QA answer was not saved to Supabase: ${error.message}`);
  if (!data?.applywizz_id || data.question_fingerprint !== entry.question_fingerprint) {
    throw new Error('QA answer was not saved: Supabase did not confirm the upsert.');
  }
}

/** Upserts only while the caller still owns the durable Wizard answer reservation. */
export async function upsertReservedAnswerConfirmed(
  entry: QABankRow,
  reservation: { runId: string; ownerId: string; version: number },
  client?: SupabaseClient,
): Promise<void> {
  if (!client && !isSupabaseConfigured()) {
    throw new Error('QA answer was not saved: Supabase is not configured.');
  }
  const { data, error } = await (client ?? getDbClient()).rpc('assistant_save_reserved_answer', {
    p_run_id: reservation.runId,
    p_owner_id: reservation.ownerId,
    p_expected_version: reservation.version,
    p_fingerprint: entry.question_fingerprint,
    p_question_label: entry.question_label,
    p_field_type: entry.field_type,
    p_answer: entry.value,
  });
  if (error) throw new Error(`QA answer was not saved to Supabase: ${error.message}`);
  const row = Array.isArray(data) ? data[0] : data;
  if (!row || typeof row !== 'object' ||
      (row as Record<string, unknown>).applywizz_id !== entry.applywizz_id ||
      (row as Record<string, unknown>).question_fingerprint !== entry.question_fingerprint ||
      (row as Record<string, unknown>).value !== entry.value) {
    throw new Error('QA answer was not saved: the Wizard answer reservation was no longer current.');
  }
}

/**
 * Retrieves all stored QA answers for a candidate.
 */
export async function findAnswersByCandidate(applywizzId: string): Promise<QABankRow[]> {
  if (isSupabaseConfigured()) {
    try {
      const supabase = getDbClient();
      const { data, error } = await supabase
        .from('gh_candidate_qa_bank')
        .select('*')
        .eq('applywizz_id', applywizzId)
        .order('updated_at', { ascending: false });

      if (!error && data && data.length > 0) {
        return data as QABankRow[];
      }
    } catch (err: unknown) {
      log.warn('[QA Bank] Failed to fetch answer from Supabase:', err instanceof Error ? err.message : String(err));
    }
  }

  // Local JSON fallback
  const localPath = path.resolve(process.cwd(), 'cache', 'qa_bank', `${applywizzId}.json`);
  if (fs.existsSync(localPath)) {
    try {
      const data = JSON.parse(fs.readFileSync(localPath, 'utf-8'));
      if (Array.isArray(data)) return data as QABankRow[];
    } catch {}
  }

  return [];
}


export const findAnswerByFingerprint = getAnswer;

/**
 * Deletes a QA answer from gh_candidate_qa_bank ONLY IF the stored value exactly
 * matches expectedValue. Pre-existing rows or manually modified answers remain untouched.
 *
 * @returns true if matching row was deleted, false otherwise.
 */
export async function deleteAnswerIfMatching(
  applywizzId: string,
  questionFingerprint: string,
  expectedValue: string
): Promise<boolean> {
  if (isSupabaseConfigured()) {
    try {
      const supabase = getDbClient();
      const { data, error } = await supabase
        .from('gh_candidate_qa_bank')
        .delete()
        .eq('applywizz_id', applywizzId)
        .eq('question_fingerprint', questionFingerprint)
        .eq('value', expectedValue)
        .select();

      if (!error && data && data.length > 0) {
        return true;
      }
      return false;
    } catch {
      // Fall through to local fallback
    }
  }

  // Local JSON fallback
  const localPath = path.resolve(process.cwd(), 'cache', 'qa_bank', `${applywizzId}.json`);
  if (fs.existsSync(localPath)) {
    try {
      const list = JSON.parse(fs.readFileSync(localPath, 'utf-8'));
      if (Array.isArray(list)) {
        const idx = list.findIndex(
          (a) =>
            (a.question_fingerprint === questionFingerprint ||
              (a as any).questionFingerprint === questionFingerprint) &&
            a.value === expectedValue
        );
        if (idx >= 0) {
          list.splice(idx, 1);
          fs.writeFileSync(localPath, JSON.stringify(list, null, 2), 'utf-8');
          return true;
        }
      }
    } catch {}
  }

  return false;
}


