import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { REPORT_STATUSES } from '../../orders/model.ts';
import { writeAtomic } from './agy-workspace.ts';

/**
 * The JSON schema agy enforces on a worker run's final answer (`--json-schema <file>`, agy 1.5.18): the answer arrives as the
 * result's `structured_output` object, which Alba reads as the report (see stream.ts). It mirrors the report fields of
 * orders/report.ts loosely: the shape of nested values (options, monitor, subtasks) is left to validateReport, which still
 * runs on the object and gives the exact error the worker would see for a hand-written block.
 */
export function agyReportSchema(): Record<string, unknown> {
  // Gemini takes an OpenAPI subset: every array names its items and every object its properties, or the request is refused (400).
  const text = { type: 'string' };
  const texts = { type: 'array', items: text };
  const criterion = {
    type: 'object',
    description: 'Exactly one of these fields.',
    properties: {
      exit_code: { type: 'integer' }, file_exists: text, output_matches: text, after: { type: 'string', description: 'ISO 8601 timestamp.' },
      order_stage: { type: 'object', properties: { tag: text, stage: texts }, required: ['tag', 'stage'] },
    },
  };
  return {
    type: 'object',
    properties: {
      run: text,
      status: { type: 'string', enum: [...REPORT_STATUSES] },
      summary: { type: 'string', description: 'One line: what the run did or why it stopped.' },
      question: text,
      options: { type: 'array', description: '2 to 4 choices, the recommended one first; only with a question.', items: { type: 'object', properties: { label: text, note: text, images: texts }, required: ['label'] } },
      waiting_for: { type: 'string', enum: ['card', 'answer'] },
      scope: { type: 'string', enum: ['order', 'project'] },
      evidence: texts,
      commits: texts,
      revision: text,
      design_changes: texts,
      skill_suggestions: { type: 'array', items: { type: 'object', properties: { path: text, reason: text }, required: ['path', 'reason'] } },
      monitor: {
        type: 'object', description: 'Only with status monitoring.',
        properties: { check: texts, cwd: text, done_when: criterion, fail_when: criterion, deadline_minutes: { type: 'number' }, note: text, pid: { type: 'integer' } },
        required: ['done_when', 'deadline_minutes'],
      },
      plan: text,
      subtasks: { type: 'array', items: { type: 'object', properties: { key: text, title: text, kind: text, body: text, needs: texts }, required: ['key', 'title', 'kind', 'body'] } },
    },
    required: ['status', 'summary'],
  };
}

/** Writes the schema to `<stateDir>/agy/report.schema.json` when it changed and returns its path (forward slashes, as agy takes it). */
export function writeAgyReportSchema(stateDir: string): string {
  const dir = path.resolve(stateDir, 'agy');
  const file = path.join(dir, 'report.schema.json');
  const text = `${JSON.stringify(agyReportSchema(), null, 2)}\n`;
  let current: string | undefined;
  try { current = readFileSync(file, 'utf8'); } catch { /* not written yet */ }
  if (current !== text) { mkdirSync(dir, { recursive: true }); writeAtomic(file, text); }
  return file.replace(/\\/g, '/');
}
