// The budget-results wiring, read from the repository: .github/budget-results.yaml
// against the budgets files, workflows, justfile and Nx targets. Every problem is
// returned as one sentence; an empty list means the wiring holds.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parse } from 'yaml';
import { root, loadWorkflows, evaluate, resolve } from './workflow-graph.mjs';

export const COLLECTOR = 'budget-results';
export const COLLECTOR_PERMISSIONS = { contents: 'read', actions: 'read', 'pull-requests': 'write' };
const ACTION = 'nickderobertis/onebudgetspec-github-action@';
const MEASURED_KEYS = ['recipe', 'target', 'report', 'workflow', 'job', 'artifact'];

/** Everything the contract reads, from the repository at `directory`. */
export function loadState(directory = root) {
  const tracked = execFileSync('git', ['ls-files', '-z', '--', '*budgets.yaml'], { cwd: directory, encoding: 'utf8' })
    .split('\0').filter(path => basename(path) === 'budgets.yaml');
  const read = path => readFileSync(join(directory, path), 'utf8');
  const object = (value, path) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${path} must hold an object`);
    return value;
  };
  const projects = {};
  for (const path of execFileSync('git', ['ls-files', '-z', '--', '*project.json'], { cwd: directory, encoding: 'utf8' }).split('\0')) {
    if (basename(path) !== 'project.json') continue;
    const project = object(JSON.parse(read(path)), path);
    if (typeof project.name !== 'string') throw new Error(`${path} names no project`);
    projects[project.name] = project;
  }
  const workflows = loadWorkflows(join(directory, '.github/workflows'));
  for (const [file, workflow] of Object.entries(workflows)) object(workflow, `.github/workflows/${file}`);
  return {
    list: parse(read('.github/budget-results.yaml')),
    budgetsFiles: Object.fromEntries(tracked.map(path => [path, parse(read(path))])),
    workflows,
    projects,
    nx: object(JSON.parse(read('nx.json')), 'nx.json'),
    justfile: read('justfile'),
  };
}

/** The body of a justfile recipe: its indented lines after the `name ...:` header. */
function recipeBody(justfile, recipe) {
  const lines = justfile.split('\n');
  const start = lines.findIndex(line => new RegExp(`^${recipe}(\\s[^:]*)?:`).test(line));
  if (start < 0) return undefined;
  const body = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() && !/^\s/.test(line)) break;
    body.push(line);
  }
  return body.join('\n');
}

/** Whether a recipe body runs Nx target `name` of `project`, by name or among the targets it sweeps. */
function reaches(body, project, name) {
  const word = `(^|[\\s(])${name}([\\s)]|$)`;
  return body.includes(`${project}:${name}`) || new RegExp(`-t${word}`, 'm').test(body) || new RegExp(`targets=\\([^)]*${word}`, 'm').test(body);
}

// GitHub runs an `if` naming no status function as `success() && (if)`.
const condition = expression => {
  const source = (expression ?? '').trim().replace(/^\$\{\{\s*|\s*\}\}$/g, '');
  if (!source) return 'success()';
  return /\b(always|success|failure|cancelled)\s*\(/.test(source) ? source : `success() && (${source})`;
};
const glob = pattern => new RegExp(`^${pattern.split('*').map(p => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
const covers = (path, report) => path === report || report.startsWith(path.replace(/\/?$/, '/'));

function measuredProblems(entry, state) {
  const problems = [];
  const where = entry.file;
  const missing = MEASURED_KEYS.filter(key => typeof entry[key] !== 'string' || !entry[key]);
  if (missing.length) return [`${where}: a measured entry needs ${missing.join(', ')}`];
  // Both name things in regular expressions below, so they stay plain identifiers.
  const identifier = /^[A-Za-z0-9_-]+$/;
  if (!identifier.test(entry.recipe) || !/^[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/.test(entry.target)) {
    return [`${where}: recipe must be a justfile recipe name and target a project:target pair`];
  }
  if (entry.artifact !== `budget-check-results-${entry.job}`) problems.push(`${where}: artifact ${entry.artifact} must be budget-check-results-${entry.job}`);

  const [projectName, targetName] = entry.target.split(':');
  const target = state.projects[projectName]?.targets?.[targetName];
  if (!target) problems.push(`${where}: no Nx target ${entry.target}`);
  else {
    const command = target.options?.command ?? '';
    if (!command.split(/\s+/).join(' ').includes(`--save-results ${entry.report}`)) problems.push(`${where}: ${entry.target} does not save its report with --save-results ${entry.report}`);
    const cached = target.cache ?? state.nx.targetDefaults?.[targetName]?.cache ?? false;
    if (cached && !(target.outputs ?? []).some(output => covers(output.replace('{workspaceRoot}/', ''), entry.report))) {
      problems.push(`${where}: ${entry.target} is cached but its outputs do not name ${entry.report}`);
    }
  }
  const body = recipeBody(state.justfile, entry.recipe);
  if (body === undefined) problems.push(`${where}: no justfile recipe ${entry.recipe}`);
  else if (!reaches(body, projectName, targetName)) problems.push(`${where}: just ${entry.recipe} does not run ${entry.target}`);

  const job = state.workflows[entry.workflow]?.jobs?.[entry.job];
  if (!job) return [...problems, `${where}: no job ${entry.job} in ${entry.workflow}`];
  const steps = job.steps ?? [];
  const measure = steps.findIndex(step => new RegExp(`(^|\\s)just ${entry.recipe}(\\s|$)`, 'm').test(step.run ?? ''));
  if (measure < 0) problems.push(`${where}: job ${entry.job} runs no \`just ${entry.recipe}\``);
  const upload = steps.findIndex((step, index) => index > measure && step.uses?.startsWith('actions/upload-artifact@') && step.with?.name === entry.artifact);
  if (upload < 0) return [...problems, `${where}: job ${entry.job} does not upload ${entry.artifact} after \`just ${entry.recipe}\``];
  const step = steps[upload];
  if (!covers(step.with.path ?? '', entry.report)) problems.push(`${where}: ${entry.artifact} does not upload ${entry.report}`);
  // After the measuring step failed, on the cell that measures: a Linux one where the job has a matrix.
  const failed = { github: { event_name: 'pull_request' }, matrix: { os: 'ubuntu-latest' }, needs: { measure: { result: 'failure' } } };
  if (!evaluate(condition(step.if), failed)) problems.push(`${where}: ${entry.artifact} is skipped when \`just ${entry.recipe}\` fails`);
  return problems;
}

function collectorProblems(state, measured) {
  const problems = [];
  const ci = state.workflows['ci.yml']?.jobs?.[COLLECTOR];
  if (!ci) return [`ci.yml has no ${COLLECTOR} job`];
  const needs = [ci.needs ?? []].flat();
  for (const entry of measured.filter(e => e.workflow === 'ci.yml')) {
    if (!needs.includes(entry.job)) problems.push(`${COLLECTOR} does not wait for ${entry.job}`);
  }
  for (const result of ['success', 'failure', 'cancelled', 'skipped']) {
    const context = { github: { event_name: 'pull_request' }, needs: Object.fromEntries(needs.map(id => [id, { result }])) };
    if (!evaluate(condition(ci.if), context)) problems.push(`${COLLECTOR} does not run on a pull request when its needs ended ${result}`);
  }
  if (evaluate(condition(ci.if), { github: { event_name: 'push' }, needs: Object.fromEntries(needs.map(id => [id, { result: 'success' }])) })) problems.push(`${COLLECTOR} runs on push in ci.yml, whose next push cancels it`);
  const pattern = collectStep(ci)?.with?.['saved-results-artifacts'];
  for (const entry of measured.filter(e => e.workflow === 'ci.yml')) {
    if (!pattern || !String(pattern).split(/[,\n]/).some(p => p.trim() && glob(p.trim()).test(entry.artifact))) problems.push(`${COLLECTOR} does not read ${entry.artifact}`);
  }
  problems.push(...collectOnly('ci.yml', ci));

  const onPush = job => evaluate(condition(job.if), { github: { event_name: 'push' }, needs: {} });
  const pushes = Object.entries(state.workflows).filter(([, wf]) => wf.on?.push && wf.jobs?.[COLLECTOR] && onPush(wf.jobs[COLLECTOR]));
  if (pushes.length !== 1) return [...problems, `exactly one workflow must run ${COLLECTOR} on push to main (found ${pushes.length})`];
  const [file, wf] = pushes[0];
  if (JSON.stringify(Object.keys(wf.on)) !== '["push"]' || JSON.stringify(wf.on.push) !== '{"branches":["main"]}') problems.push(`${file} must run only on push to main`);
  if (Object.keys(wf.jobs).length !== 1) problems.push(`${file} must hold ${COLLECTOR} alone`);
  const job = wf.jobs[COLLECTOR];
  if (job.needs || job.if) problems.push(`${file}: ${COLLECTOR} must run on every push, needing no other job`);
  for (const [scope, concurrency] of [['workflow', wf.concurrency], ['job', job.concurrency]]) {
    const group = sha => resolve(concurrency?.group ?? '', { github: { sha, ref: 'refs/heads/main', event_name: 'push' } });
    if (!concurrency?.group || group('a'.repeat(40)) === group('b'.repeat(40))) problems.push(`${file}: two pushes share one ${scope} concurrency group`);
    if (concurrency?.['cancel-in-progress'] !== false) problems.push(`${file}: the ${scope} concurrency group must not cancel in progress`);
  }
  problems.push(...collectOnly(file, job));
  return problems;
}

const collectStep = job => (job.steps ?? []).find(step => step.uses?.startsWith(ACTION));

/** Collect-only, with the three permissions alone, and no command of its own. */
function collectOnly(file, job) {
  const problems = [];
  if (JSON.stringify(Object.entries(job.permissions ?? {}).sort()) !== JSON.stringify(Object.entries(COLLECTOR_PERMISSIONS).sort())) {
    problems.push(`${file}: ${COLLECTOR} permissions must be exactly ${JSON.stringify(COLLECTOR_PERMISSIONS)}`);
  }
  const step = collectStep(job);
  if (!step) problems.push(`${file}: ${COLLECTOR} does not use ${ACTION}`);
  else if (String(step.with?.['collect-only']) !== 'true') problems.push(`${file}: ${COLLECTOR} is not collect-only`);
  if ((job.steps ?? []).some(s => s.run)) problems.push(`${file}: ${COLLECTOR} runs a command of its own`);
  return problems;
}

const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const optional = (value, test) => value === undefined || test(value);
const isString = value => typeof value === 'string';
const isStrings = value => Array.isArray(value) && value.every(isString);

/** The fields the contract reads, each of the type it reads it as. */
function shapeProblems(state) {
  const problems = [];
  if (!isObject(state.nx) || !optional(state.nx.targetDefaults, isObject)) problems.push('nx.json: targetDefaults must be an object');
  else for (const [name, defaults] of Object.entries(state.nx.targetDefaults ?? {})) {
    if (!isObject(defaults) || !optional(defaults.cache, v => typeof v === 'boolean')) problems.push(`nx.json: targetDefaults.${name}.cache must be a boolean`);
  }
  for (const [name, project] of Object.entries(state.projects)) {
    if (!isObject(project) || !optional(project.targets, isObject)) { problems.push(`project ${name}: targets must be an object`); continue; }
    for (const [id, target] of Object.entries(project.targets ?? {})) {
      const valid = isObject(target) && optional(target.cache, v => typeof v === 'boolean') && optional(target.outputs, isStrings)
        && optional(target.options, isObject) && optional(target.options?.command, isString);
      if (!valid) problems.push(`project ${name}: target ${id} needs a boolean cache, string outputs and a string command`);
    }
  }
  for (const [file, workflow] of Object.entries(state.workflows)) {
    if (!isObject(workflow) || !isObject(workflow.jobs)) { problems.push(`${file}: jobs must be an object`); continue; }
    const concurrency = value => optional(value, v => isString(v) || (isObject(v) && optional(v.group, isString)));
    if (!concurrency(workflow.concurrency)) problems.push(`${file}: concurrency group must be a string`);
    for (const [id, job] of Object.entries(workflow.jobs)) {
      const valid = isObject(job) && optional(job.needs, v => isString(v) || isStrings(v)) && optional(job.if, isString)
        && optional(job.permissions, isObject) && concurrency(job.concurrency) && optional(job.steps, Array.isArray)
        && (job.steps ?? []).every(step => isObject(step) && ['uses', 'run', 'if', 'name'].every(key => optional(step[key], isString))
          && optional(step.with, isObject) && optional(step.with?.name, isString) && optional(step.with?.path, isString));
      if (!valid) problems.push(`${file}: job ${id} has a field of the wrong type (needs, if, permissions, concurrency or steps)`);
    }
  }
  if (!isString(state.justfile)) problems.push('the justfile must be text');
  return problems;
}

/** Every way the list, the budgets files and the CI wiring disagree. */
export function budgetResultsProblems(state) {
  const shape = shapeProblems(state);
  if (shape.length) return shape;
  const problems = [];
  const entries = state.list?.files;
  if (!Array.isArray(entries) || !entries.every(e => typeof e?.file === 'string' && Array.isArray(e.budgets) && e.budgets.every(id => typeof id === 'string'))) {
    return ['.github/budget-results.yaml must hold `files:`, each with a `file` path and its `budgets` ids'];
  }
  const listed = new Map(entries.map(entry => [entry.file, entry]));
  for (const file of Object.keys(state.budgetsFiles)) if (!listed.has(file)) problems.push(`budgets file ${file} is missing from .github/budget-results.yaml`);
  for (const entry of entries) {
    const budgets = state.budgetsFiles[entry.file];
    if (!budgets || typeof budgets !== 'object') { problems.push(`${entry.file} is listed but is no budgets file`); continue; }
    if (!Array.isArray(budgets.budgets) || !budgets.budgets.every(b => typeof b?.id === 'string')) {
      problems.push(`${entry.file} must hold \`budgets:\`, each with a string \`id\``);
      continue;
    }
    const ids = budgets.budgets.map(b => b.id);
    const named = entry.budgets ?? [];
    for (const id of ids) if (!named.includes(id)) problems.push(`${entry.file}: budget ${id} is missing from the list`);
    for (const id of named) if (!ids.includes(id)) problems.push(`${entry.file}: listed budget ${id} is in no budgets file`);
    if ('unmeasured' in entry) {
      if (typeof entry.unmeasured !== 'string' || !entry.unmeasured.trim()) problems.push(`${entry.file}: unmeasured needs its reason`);
      if (MEASURED_KEYS.some(key => key in entry)) problems.push(`${entry.file}: an unmeasured entry names no report or job`);
    } else problems.push(...measuredProblems(entry, state));
  }
  return [...problems, ...collectorProblems(state, entries.filter(entry => !('unmeasured' in entry)))];
}
