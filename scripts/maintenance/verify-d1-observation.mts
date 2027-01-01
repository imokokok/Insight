#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TARGET_REPOSITORY = 'imokokok/Insight';
export const TARGET_WORKFLOW_ID = 446690746;
const TARGET_WORKFLOW_PATH = '.github/workflows/d1-price-records-observation.yml@refs/heads/main';
const REQUIRED_DAYS = 7;
const UTC_DAY_MS = 24 * 60 * 60 * 1000;
const MAX_SCHEDULE_DELAY_MINUTES = 60;
const ZONED_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i;

export interface DailyWorkflowSchedule {
  cron: string;
  minute: number;
  hour: number;
}

type RunCategory = 'success' | 'failure' | 'cancelled' | 'other';

interface SlotRun {
  runId: string;
  conclusion: string;
  status: string;
  category: RunCategory;
}

interface SlotResult {
  date: string;
  label: string;
  state: 'MISSING' | 'SUCCESS' | 'FAILED';
  runs: SlotRun[];
}

interface RunIssue {
  slot: string;
  runId: string;
  conclusion: string;
  status: string;
}

export interface ObservationVerification {
  passed: boolean;
  repository: string;
  workflowPath: string;
  workflowId: number;
  cron: string;
  firstSlot: string;
  lastSlot: string;
  expectedDays: number;
  successfulDays: number;
  missingSlots: string[];
  failedRuns: RunIssue[];
  cancelledRuns: RunIssue[];
  otherNonSuccessRuns: RunIssue[];
  ignored: {
    manual: number;
    otherEvent: number;
    nonMainBranch: number;
    wrongRepository: number;
    wrongWorkflow: number;
    wrongWorkflowId: number;
    offTime: number;
    outsideWindow: number;
  };
  slots: SlotResult[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stringField(row: Record<string, unknown>, names: string[]): string | null {
  for (const name of names) {
    const value = row[name];
    if (typeof value === 'string' && value.length > 0) return value;
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return null;
}

function parseCronTime(cron: string): DailyWorkflowSchedule {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5 || fields[2] !== '*' || fields[3] !== '*' || fields[4] !== '*') {
    throw new Error(
      'the D1 observation workflow must have one daily cron expression in minute hour * * * form'
    );
  }

  if (!/^\d+$/.test(fields[0]) || !/^\d+$/.test(fields[1])) {
    throw new Error('the daily cron minute and hour must be numeric values');
  }

  const minute = Number(fields[0]);
  const hour = Number(fields[1]);
  if (minute < 0 || minute > 59 || hour < 0 || hour > 23) {
    throw new Error('the daily cron minute or hour is outside its valid range');
  }

  return { cron: fields.join(' '), minute, hour };
}

export function parseWorkflowSchedule(workflowText: string): DailyWorkflowSchedule {
  const lines = workflowText.split(/\r?\n/);
  let insideOn = false;
  let insideSchedule = false;
  const cronExpressions: string[] = [];

  for (const line of lines) {
    if (!insideOn) {
      if (/^on:\s*(?:#.*)?$/.test(line)) insideOn = true;
      continue;
    }

    if (/^\S/.test(line) && !line.startsWith('#')) break;

    if (/^  schedule:\s*(?:#.*)?$/.test(line)) {
      insideSchedule = true;
      continue;
    }

    if (/^  [A-Za-z0-9_-]+:\s*(?:#.*)?$/.test(line)) {
      insideSchedule = false;
      continue;
    }

    if (!insideSchedule) continue;

    const match = line.match(/^\s{4}-\s*cron:\s*(?:(['"])(.*?)\1|([^#\s]+))\s*(?:#.*)?$/);
    if (match) cronExpressions.push(match[2] ?? match[3]);
  }

  if (cronExpressions.length !== 1) {
    throw new Error('expected exactly one cron schedule under the workflow on.schedule section');
  }

  return parseCronTime(cronExpressions[0]);
}

function isValidCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const timestamp = Date.parse(value + 'T00:00:00.000Z');
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value;
}

export function parseStartDate(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error('start date must use YYYY-MM-DD format');
  }
  if (!isValidCalendarDate(value)) {
    throw new Error('start date is not a valid calendar date');
  }

  return value;
}

function extractRuns(metadata: unknown): unknown[] {
  if (Array.isArray(metadata)) return metadata;
  if (isRecord(metadata)) {
    if (Array.isArray(metadata.workflow_runs)) return metadata.workflow_runs;
    if (Array.isArray(metadata.runs)) return metadata.runs;
  }
  throw new Error('run metadata must be an array or contain a workflow_runs/runs array');
}

function slotLabel(date: string, schedule: DailyWorkflowSchedule): string {
  const hour = String(schedule.hour).padStart(2, '0');
  const minute = String(schedule.minute).padStart(2, '0');
  return date + ' ' + hour + ':' + minute + ' UTC';
}

function runCategory(conclusion: string, status: string): RunCategory {
  if (status !== 'completed') return 'other';
  if (conclusion === 'success') return 'success';
  if (conclusion === 'failure') return 'failure';
  if (conclusion === 'cancelled') return 'cancelled';
  return 'other';
}

export function verifyRunMetadata(
  metadata: unknown,
  startDateValue: string,
  schedule: DailyWorkflowSchedule
): ObservationVerification {
  const startDate = parseStartDate(startDateValue);
  const startTimestamp = Date.parse(startDate + 'T00:00:00.000Z');
  const slots: SlotResult[] = Array.from({ length: REQUIRED_DAYS }, (_, index) => {
    const date = new Date(startTimestamp + index * UTC_DAY_MS).toISOString().slice(0, 10);
    return {
      date,
      label: slotLabel(date, schedule),
      state: 'MISSING',
      runs: [],
    };
  });
  const slotByDate = new Map(slots.map((slot) => [slot.date, slot]));
  const ignored = {
    manual: 0,
    otherEvent: 0,
    nonMainBranch: 0,
    wrongRepository: 0,
    wrongWorkflow: 0,
    wrongWorkflowId: 0,
    offTime: 0,
    outsideWindow: 0,
  };

  for (const [index, value] of extractRuns(metadata).entries()) {
    if (!isRecord(value)) {
      throw new Error('run metadata entry ' + String(index) + ' must be an object');
    }

    const repository = isRecord(value.repository)
      ? stringField(value.repository, ['full_name'])
      : null;
    if (repository !== TARGET_REPOSITORY) {
      ignored.wrongRepository += 1;
      continue;
    }

    const workflowPath = stringField(value, ['path']);
    if (workflowPath !== TARGET_WORKFLOW_PATH) {
      ignored.wrongWorkflow += 1;
      continue;
    }

    const workflowId = stringField(value, ['workflow_id']);
    if (workflowId !== String(TARGET_WORKFLOW_ID)) {
      ignored.wrongWorkflowId += 1;
      continue;
    }

    const event = stringField(value, ['event']);
    if (!event) throw new Error('run metadata entry ' + String(index) + ' is missing event');
    if (event === 'workflow_dispatch') {
      ignored.manual += 1;
      continue;
    }
    if (event !== 'schedule') {
      ignored.otherEvent += 1;
      continue;
    }

    const branch = stringField(value, ['head_branch', 'headBranch']);
    if (!branch) {
      throw new Error('scheduled run metadata entry ' + String(index) + ' is missing head branch');
    }
    if (branch !== 'main') {
      ignored.nonMainBranch += 1;
      continue;
    }

    const createdAt = stringField(value, ['created_at', 'createdAt']);
    if (!createdAt) {
      throw new Error(
        'scheduled main run metadata entry ' + String(index) + ' is missing created_at'
      );
    }
    if (!ZONED_TIMESTAMP.test(createdAt)) {
      throw new Error(
        'scheduled main run metadata entry ' +
          String(index) +
          ' created_at must include Z or an explicit UTC offset'
      );
    }
    if (!isValidCalendarDate(createdAt.slice(0, 10))) {
      throw new Error(
        'scheduled main run metadata entry ' + String(index) + ' has an invalid calendar date'
      );
    }
    const timestamp = Date.parse(createdAt);
    if (!Number.isFinite(timestamp)) {
      throw new Error(
        'scheduled main run metadata entry ' + String(index) + ' has an invalid timestamp'
      );
    }

    const instant = new Date(timestamp);
    const scheduledMinute = schedule.hour * 60 + schedule.minute;
    const actualMinute = instant.getUTCHours() * 60 + instant.getUTCMinutes();
    const delayMinutes = (actualMinute - scheduledMinute + 24 * 60) % (24 * 60);
    if (delayMinutes >= MAX_SCHEDULE_DELAY_MINUTES) {
      ignored.offTime += 1;
      continue;
    }

    let date = instant.toISOString().slice(0, 10);
    if (actualMinute < scheduledMinute) {
      date = new Date(Date.parse(date + 'T00:00:00.000Z') - UTC_DAY_MS).toISOString().slice(0, 10);
    }
    const slot = slotByDate.get(date);
    if (!slot) {
      ignored.outsideWindow += 1;
      continue;
    }

    const conclusion = stringField(value, ['conclusion']) ?? 'none';
    const status = (stringField(value, ['status']) ?? 'unknown').toLowerCase();
    slot.runs.push({
      runId:
        stringField(value, ['databaseId', 'id', 'run_id', 'runId', 'run_number', 'runNumber']) ??
        'unknown',
      conclusion,
      status,
      category: runCategory(conclusion, status),
    });
  }

  let successfulDays = 0;
  const missingSlots: string[] = [];
  const failedRuns: RunIssue[] = [];
  const cancelledRuns: RunIssue[] = [];
  const otherNonSuccessRuns: RunIssue[] = [];

  for (const slot of slots) {
    if (slot.runs.length === 0) {
      missingSlots.push(slot.label);
      continue;
    }

    for (const run of slot.runs) {
      const issue = {
        slot: slot.label,
        runId: run.runId,
        conclusion: run.conclusion,
        status: run.status,
      };
      if (run.category === 'failure') failedRuns.push(issue);
      else if (run.category === 'cancelled') cancelledRuns.push(issue);
      else if (run.category === 'other') otherNonSuccessRuns.push(issue);
    }

    if (slot.runs.every((run) => run.category === 'success')) {
      slot.state = 'SUCCESS';
      successfulDays += 1;
    } else {
      slot.state = 'FAILED';
    }
  }

  const passed =
    successfulDays === REQUIRED_DAYS &&
    missingSlots.length === 0 &&
    failedRuns.length === 0 &&
    cancelledRuns.length === 0 &&
    otherNonSuccessRuns.length === 0;

  return {
    passed,
    repository: TARGET_REPOSITORY,
    workflowPath: TARGET_WORKFLOW_PATH,
    workflowId: TARGET_WORKFLOW_ID,
    cron: schedule.cron,
    firstSlot: slots[0].label,
    lastSlot: slots[slots.length - 1].label,
    expectedDays: REQUIRED_DAYS,
    successfulDays,
    missingSlots,
    failedRuns,
    cancelledRuns,
    otherNonSuccessRuns,
    ignored,
    slots,
  };
}

function appendIssues(lines: string[], title: string, issues: RunIssue[]): void {
  lines.push(title + ':');
  if (issues.length === 0) {
    lines.push('  none');
    return;
  }

  for (const issue of issues) {
    lines.push(
      '  ' +
        issue.slot +
        ' run ' +
        issue.runId +
        ' conclusion=' +
        issue.conclusion +
        ' status=' +
        issue.status
    );
  }
}

export function formatVerificationReport(result: ObservationVerification): string {
  const lines = [
    'D1 observation schedule-continuity verification: ' + (result.passed ? 'PASS' : 'FAIL'),
    'Repository: ' + result.repository,
    'Workflow path: ' + result.workflowPath,
    'Workflow ID: ' + result.workflowId,
    'Schedule: ' +
      result.cron +
      ' (UTC; accepted through the first 60 minutes after the cron slot)',
    'Scope: seven-day schedule continuity only; this does not establish rows_returned=0 or table emptiness.',
    'First slot: ' + result.firstSlot,
    'Last slot: ' + result.lastSlot,
    'Days: ' + result.successfulDays + '/' + result.expectedDays + ' successful',
  ];

  lines.push('Missing slots:');
  if (result.missingSlots.length === 0) lines.push('  none');
  else for (const slot of result.missingSlots) lines.push('  ' + slot);

  appendIssues(lines, 'Failed runs', result.failedRuns);
  appendIssues(lines, 'Cancelled runs', result.cancelledRuns);
  appendIssues(lines, 'Other non-success runs', result.otherNonSuccessRuns);

  lines.push(
    'Ignored runs: manual=' +
      result.ignored.manual +
      ', other-event=' +
      result.ignored.otherEvent +
      ', non-main-branch=' +
      result.ignored.nonMainBranch +
      ', wrong-repository=' +
      result.ignored.wrongRepository +
      ', wrong-workflow-path=' +
      result.ignored.wrongWorkflow +
      ', wrong-workflow-id=' +
      result.ignored.wrongWorkflowId +
      ', off-time=' +
      result.ignored.offTime +
      ', outside-window=' +
      result.ignored.outsideWindow
  );
  lines.push('Slot results:');
  for (const slot of result.slots) {
    const runLabels = slot.runs.map((run) => 'run ' + run.runId + ' ' + run.conclusion);
    lines.push(
      '  ' +
        slot.label +
        ' ' +
        slot.state +
        (runLabels.length ? ' (' + runLabels.join(', ') + ')' : '')
    );
  }

  return lines.join('\n');
}

const USAGE =
  'Usage: node scripts/maintenance/verify-d1-observation.mts --start-date YYYY-MM-DD --workflow-id ID <runs.json|->\n' +
  'Reads GitHub Actions API metadata exported for the exact repository and workflow.';

function parseArguments(args: string[]): {
  startDate: string;
  workflowId: number;
  inputPath: string;
  help: boolean;
} {
  let startDate = '';
  let workflowId = 0;
  let inputPath = '';
  let help = false;

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--help' || argument === '-h') {
      help = true;
    } else if (argument === '--start-date') {
      const value = args[index + 1];
      if (!value) throw new Error('--start-date requires a YYYY-MM-DD value');
      startDate = value;
      index += 1;
    } else if (argument === '--workflow-id') {
      const value = args[index + 1];
      if (!value || !/^\d+$/.test(value)) {
        throw new Error(
          '--workflow-id requires a positive integer from an independent trusted source'
        );
      }
      workflowId = Number(value);
      if (!Number.isSafeInteger(workflowId) || workflowId <= 0) {
        throw new Error('--workflow-id must be a positive safe integer');
      }
      index += 1;
    } else if (argument.startsWith('-') && argument !== '-') {
      throw new Error('unknown option ' + argument);
    } else if (!inputPath) {
      inputPath = argument;
    } else {
      throw new Error('provide exactly one run metadata file');
    }
  }

  if (help) return { startDate, workflowId, inputPath, help };
  if (!startDate) throw new Error('--start-date is required to pin the seven-day window');
  if (workflowId === 0)
    throw new Error('--workflow-id is required to pin the target workflow identity');
  if (workflowId !== TARGET_WORKFLOW_ID) {
    throw new Error('--workflow-id must equal the pinned target workflow ID ' + TARGET_WORKFLOW_ID);
  }
  if (!inputPath) throw new Error('a run metadata JSON file is required');
  return { startDate, workflowId, inputPath, help };
}

function runCli(): void {
  try {
    const args = parseArguments(process.argv.slice(2));
    if (args.help) {
      console.log(USAGE);
      return;
    }

    const raw = readFileSync(args.inputPath === '-' ? 0 : args.inputPath, 'utf8');
    const metadata = JSON.parse(raw) as unknown;
    // P2 closed 2027-01-01: the workflow no longer carries a schedule, but this
    // verifier is retained as a historical tool. Pin its slot so the CLI stays
    // self-contained instead of failing to parse an (intentionally absent)
    // on.schedule section.
    const schedule = { cron: '17 13 * * *', minute: 17, hour: 13 };
    const result = verifyRunMetadata(metadata, args.startDate, schedule);
    console.log(formatVerificationReport(result));
    if (!result.passed) process.exitCode = 1;
  } catch (error) {
    console.error(
      'D1 schedule-continuity verifier error: ' +
        (error instanceof Error ? error.message : String(error))
    );
    console.error(USAGE);
    process.exitCode = 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
