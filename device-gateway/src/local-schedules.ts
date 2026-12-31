import { Temporal } from '@js-temporal/polyfill';
import { isAbsolute } from 'node:path';
import { allowsEngineControl, exact, fail, GatewayError, hash, id, isRecord, launchScopeKey, permitsLaunchTarget, text, type LaunchScope } from './protocol.js';
import type { GatewayStoreView } from './context.js';
import type { Devices } from './devices.js';
import type { LocalResult, LocalTaskAccess } from './local-tasks.js';
import type { UpdatePreparation } from './update-preparation.js';
import { continueNative, nativeReceipt, type NativeSession } from './xagt/native-continuation.js';

type Json = Record<string, unknown>;
type Schedule = { kind: 'once'; at: string } | { kind: 'interval'; everySeconds: number }
  | { kind: 'daily'; timeOfDay: string } | { kind: 'weekly'; timeOfDay: string; dayOfWeek: number }
  | { kind: 'weekdays'; timeOfDay: string; days: number[] }
  | { kind: 'monthly'; timeOfDay: string; day: number | 'last' };

const calendarRule = (s: Schedule) => s.kind === 'weekdays' || s.kind === 'monthly';
const calendarRules = 'local-schedule-calendar-rules';
import {directories, checkDirectories, type Directory} from './workspace-selection.js';
type LaunchOptions = { additionalWorkspaces?:Directory[]; model?: string; modelName?: string; effort?: string; context?: number; cwd?: string };
type Configuration = {
  target: LaunchScope;
  instruction: string;
  schedule: Schedule;
  timezone: string;
  dstPolicy: 'fire' | 'skip';
  offlinePolicy: 'queue' | 'skip';
  catchUpSeconds: number;
  launch?: LaunchOptions;
};
type Continuation = { bindingId: string; session: NativeSession; botDeviceId?: string };
type PhoneBinding = { deviceId: string; grantRevision: number };
type Ownership = {
  scope: string;
  epoch: number;
  requestKey: string;
  cloud: Json;
  release?: { expectedRevision: number; configuration: Json };
};
type Rule = Configuration & {
  ruleId: string;
  requestDigest: string;
  owner: 'local';
  revision: number;
  paused: boolean;
  removed: boolean;
  nextFire: number | null;
  sequence: number;
  extended?: true;
  phone?: PhoneBinding;
  ownership?: Ownership;
  continuation?: Continuation;
};
type Occurrence = {
  id: string;
  ruleId: string;
  sequence: number;
  fireAt: number;
  validUntil: number;
  revision: number;
  target: LaunchScope;
  instruction: string;
  launch?: LaunchOptions;
  requestKey: string;
  extended?: true;
  phone?: PhoneBinding;
  ownershipEpoch?: number;
  state: 'pending' | 'submitting' | 'accepted' | 'succeeded' | 'failed' | 'cancelled'
    | 'skipped' | 'missed' | 'rejected';
  taskId?: string;
  sourceState?: string;
  code?: string;
  continuation?: Continuation;
};

const rules = 'local-schedule-rules';
const active = 'local-schedule-active';
// Previous Link builds only understand owner rules. Keep paired rules and
// dispatch records invisible to those schedulers if an update rolls back.
const pairedRules = 'local-schedule-phone-rules';
const pairedActive = 'local-schedule-phone-active';
// Old gateways see the outgoing rule as removed. Incoming rules and their
// unsettled commands live in kinds an old scheduler cannot process.
const transferredRules = 'local-schedule-transferred-rules';
const transferredActive = 'local-schedule-transferred-active';
const continuationRules = 'local-schedule-continuation-rules';
const continuationActive = 'local-schedule-continuation-active';
// An older scheduler must not run a new rule while ignoring its model choice.
const extendedRules = 'local-schedule-extended-rules';
const extendedActive = 'local-schedule-extended-active';
const activeKind = (occurrence: Occurrence) => occurrence.extended ? extendedActive
  : occurrence.continuation ? continuationActive : occurrence.ownershipEpoch !== undefined
  ? transferredActive : occurrence.phone ? pairedActive : active;
const history = (ruleId: string) => `local-schedule-history:${ruleId}`;
const live = new Set<Occurrence['state']>(['pending', 'submitting', 'accepted']);
const intervalMillis = 5_000;
const maxRulesPerTick = 50;
const hoursAndMinutes = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const configFields = ['target', 'instruction', 'schedule', 'timezone', 'dstPolicy', 'offlinePolicy', 'catchUpSeconds', 'launch'];
const nonConcreteModelNames = new Set(['default', 'default model', '默认', '默认模型', '沿用原模型', 'vendor-cli',
  'opus', 'sonnet', 'haiku', 'fable']);

function concreteModelName(model: Json): string | undefined {
  for (const raw of [model.resolvedModel, model.displayName, model.modelRef]) {
    if (typeof raw !== 'string') continue;
    const separator = raw.indexOf('→');
    const name = raw.slice(separator + 1).trim();
    if (name && !nonConcreteModelNames.has(name.toLowerCase())) return name;
  }
  return undefined;
}

function integer(value: unknown, minimum: number, maximum: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
    fail('INVALID_SCHEDULE', 400);
  }
  return value;
}

function launchOptions(value: unknown): LaunchOptions | undefined {
  if (value === undefined || value === null) return undefined;
  const body = exact(value, 'model', 'modelName', 'effort', 'context', 'cwd','additionalWorkspaces');
  const options: LaunchOptions = {};
  if(body.additionalWorkspaces!==undefined) options.additionalWorkspaces=directories(body.additionalWorkspaces);
  for (const [key, limit] of [['model', 300], ['modelName', 512], ['effort', 30], ['cwd', 1024]] as const) {
    if (body[key] === undefined) continue;
    const selected = text(body, key);
    if (!selected.trim() || Buffer.byteLength(selected) > limit) fail('INVALID_SCHEDULE', 400);
    options[key] = selected;
  }
  if (body.context !== undefined) options.context = integer(body.context, 1, 4_000_000);
  if (((options.modelName || options.effort || options.context) && !options.model) || (options.cwd && !isAbsolute(options.cwd))) {
    fail('INVALID_SCHEDULE', 400);
  }
  return Object.keys(options).length ? options : undefined;
}

function configuration(value: Json, prior?: Configuration): Configuration {
  const body = { ...prior, ...value };
  const scope = exact(body.target, 'backendStoreId', 'projectId', 'engineId');
  const target = { backendStoreId: text(scope, 'backendStoreId'), projectId: text(scope, 'projectId'),
    engineId: text(scope, 'engineId') };
  [target.backendStoreId, target.projectId, target.engineId].forEach(id);
  if (target.engineId === 'macos') fail('SCHEDULE_TARGET_UNSUPPORTED', 409);
  const instruction = body.instruction;
  if (typeof instruction !== 'string' || !instruction.trim() || Buffer.byteLength(instruction) > 16_384) {
    fail('INVALID_INSTRUCTION', 400);
  }
  const timezone = text(body, 'timezone');
  if (!/^[A-Za-z]/.test(timezone)) fail('INVALID_SCHEDULE', 400);
  try { new Intl.DateTimeFormat('en', { timeZone: timezone }); }
  catch { fail('INVALID_SCHEDULE', 400); }
  const dstPolicy = body.dstPolicy ?? 'fire';
  const offlinePolicy = body.offlinePolicy ?? 'queue';
  if ((dstPolicy !== 'fire' && dstPolicy !== 'skip') || (offlinePolicy !== 'queue' && offlinePolicy !== 'skip')) {
    fail('INVALID_SCHEDULE', 400);
  }
  const catchUpSeconds = integer(body.catchUpSeconds ?? 3600, 0, 86_400);
  const raw = body.schedule;
  if (!isRecord(raw)) fail('INVALID_SCHEDULE', 400);
  let schedule: Schedule;
  if (raw.kind === 'once') {
    exact(raw, 'kind', 'at');
    try {
      schedule = { kind: 'once', at: Temporal.Instant.from(text(raw, 'at')).toString() };
    } catch { fail('INVALID_SCHEDULE', 400); }
  } else if (raw.kind === 'interval') {
    exact(raw, 'kind', 'everySeconds');
    schedule = { kind: 'interval', everySeconds: integer(raw.everySeconds, 300, 2_592_000) };
  } else {
    const timeOfDay = raw.timeOfDay;
    if (typeof timeOfDay !== 'string' || !hoursAndMinutes.test(timeOfDay)) fail('INVALID_SCHEDULE', 400);
    if (raw.kind === 'daily') {
      exact(raw, 'kind', 'timeOfDay');
      schedule = { kind: 'daily', timeOfDay };
    } else if (raw.kind === 'weekdays') {
      exact(raw, 'kind', 'days', 'timeOfDay');
      if (!Array.isArray(raw.days) || !raw.days.length || raw.days.length > 7) fail('INVALID_SCHEDULE', 400);
      const days = raw.days.map(day => integer(day, 0, 6)).sort((a,b) => a - b);
      if (new Set(days).size !== days.length) fail('INVALID_SCHEDULE', 400);
      schedule = { kind: 'weekdays', timeOfDay, days };
    } else if (raw.kind === 'monthly') {
      exact(raw, 'kind', 'day', 'timeOfDay');
      schedule = { kind: 'monthly', timeOfDay, day: raw.day === 'last' ? 'last' : integer(raw.day, 1, 31) };
    } else if (raw.kind === 'weekly') {
      exact(raw, 'kind', 'timeOfDay', 'dayOfWeek');
      schedule = { kind: 'weekly', timeOfDay, dayOfWeek: integer(raw.dayOfWeek, 0, 6) };
    } else fail('INVALID_SCHEDULE', 400);
  }
  return { target, instruction, schedule, timezone, dstPolicy, offlinePolicy, catchUpSeconds, launch: launchOptions(body.launch) };
}

export function nextLocalFire(rule: Pick<Configuration, 'schedule' | 'timezone' | 'dstPolicy'>, after: number): number | null {
  if (rule.schedule.kind === 'once') {
    const at = Date.parse(rule.schedule.at);
    return at > after ? at : null;
  }
  if (rule.schedule.kind === 'interval') return after + rule.schedule.everySeconds * 1000;

  const { schedule, timezone, dstPolicy } = rule;
  const firstDay = Temporal.Instant.fromEpochMilliseconds(after).toZonedDateTimeISO(timezone).toPlainDate();
  // The compatible mapping chooses the first side of a fold and moves a gap
  // forward by the change in offset, matching the Hosted wall-clock rules.
  for (let offset = 0; offset < (schedule.kind === 'monthly' ? 370 : 16); offset++) {
    const day = firstDay.add({ days: offset });
    if (schedule.kind === 'weekly' && day.dayOfWeek - 1 !== schedule.dayOfWeek) continue;
    if (schedule.kind === 'weekdays' && !schedule.days.includes(day.dayOfWeek - 1)) continue;
    if (schedule.kind === 'monthly' && day.day !== (schedule.day === 'last' ? day.daysInMonth : schedule.day)) continue;
    const wall = day.toPlainDateTime(schedule.timeOfDay);
    const candidate = wall.toZonedDateTime(timezone, { disambiguation: 'compatible' });
    if (dstPolicy === 'skip' && !candidate.toPlainDateTime().equals(wall)) continue;
    if (candidate.epochMilliseconds > after) return candidate.epochMilliseconds;
  }
  fail('INVALID_SCHEDULE', 400);
}

const compact = (target: LaunchScope): Json => ({ projectId: target.projectId, engineId: target.engineId });
const terminal = new Map<string, Occurrence['state']>([
  ['SUCCEEDED', 'succeeded'], ['FAILED', 'failed'], ['TIMED_OUT', 'failed'], ['CANCELLED', 'cancelled'],
]);

export class LocalSchedules {
  authorizeContinuation?: (bindingId: string) => boolean;
  authorizeBotContinuation?: (bindingId: string, session: NativeSession, deviceId: string) => boolean;
  private timer?: ReturnType<typeof setTimeout>;
  private stopping = false;
  private ticking = false;
  private readonly startedAt: number;

  constructor(private readonly store: GatewayStoreView, private readonly hostId: string,
    private readonly tasks: Pick<LocalTaskAccess, 'ownerCatalog' | 'linkTargets' | 'nativeCall'>,
    private readonly updates?: UpdatePreparation, private readonly now: () => number = Date.now,
    private readonly devices?: Pick<Devices, 'activeDevice' | 'appendLaunchedTask'>) {
    this.startedAt = this.now();
  }

  start(): void {
    const repeat = (): void => {
      if (!this.stopping) this.timer = setTimeout(() => void this.tick().catch(() => {}).finally(repeat), intervalMillis);
      this.timer?.unref();
    };
    repeat();
  }

  stop(): void {
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
  }

  private phoneGrant(deviceId: string, target?: LaunchScope) {
    let device;
    try { device = this.devices?.activeDevice(deviceId); }
    catch (error) {
      if (error instanceof GatewayError && error.httpStatus === 401) return undefined;
      throw error;
    }
    const grant = device?.localScheduleGrant;
    if (!device || !device.actions?.includes('LAUNCH') || grant?.deviceRevision !== device.revision
        || !grant.launchScopes.length) return undefined;
    if (target && (!permitsLaunchTarget(grant, target) || !permitsLaunchTarget(device, target))) return undefined;
    const keys = new Set((device.launchScopes ?? []).map(launchScopeKey));
    const launchScopes = grant.launchScopes.filter(scope =>
      allowsEngineControl(device, scope.engineId) && keys.has(launchScopeKey(scope)));
    return launchScopes.length ? { device, grant: { ...grant, launchScopes } } : undefined;
  }

  private requirePhoneGrant(deviceId: string, target?: LaunchScope) {
    const access = this.phoneGrant(deviceId, target);
    if (!access) fail('SCHEDULE_GRANT_REQUIRED', 403);
    return access.grant;
  }

  phoneTargets(deviceId: string): LaunchScope[] {
    return this.phoneGrant(deviceId)?.grant.launchScopes ?? [];
  }

  hasPhoneGrant(deviceId: string): boolean {
    return this.phoneGrant(deviceId) !== undefined;
  }

  private authorizedPhone(binding: PhoneBinding, target: LaunchScope) {
    const access = this.phoneGrant(binding.deviceId, target);
    return access?.grant.revision === binding.grantRevision ? access.device : undefined;
  }

  private canRun(rule: Rule): boolean {
    if (rule.continuation?.botDeviceId) {
      const { bindingId, session, botDeviceId } = rule.continuation;
      return this.authorizeBotContinuation?.(bindingId, session, botDeviceId) === true;
    }
    if (rule.continuation) return this.authorizeContinuation?.(rule.continuation.bindingId) === true;
    return !rule.phone || (this.authorizedPhone(rule.phone, rule.target) !== undefined &&
      (rule.launch?.additionalWorkspaces??[]).every(s=>this.authorizedPhone(rule.phone!,s)!==undefined));
  }

  private view(rule: Rule): Json {
    const { requestDigest: _digest, nextFire, phone, ownership, continuation, extended: _extended, ...publicRule } = rule;
    const authorizationRequired = !this.canRun(rule);
    return { ...publicRule,
      ...(phone && { deviceGrantId: phone.deviceId, authorizationRequired }),
      ...(continuation?.botDeviceId && { deviceGrantId: continuation.botDeviceId, authorizationRequired, delivery: 'session' }),
      ...(continuation && !continuation.botDeviceId && { continuation }),
      ...(ownership && { epoch: ownership.epoch, ...(ownership.release && { transferred: true }) }),
      nextFireAt: rule.removed || authorizationRequired || nextFire === null ? null : new Date(nextFire).toISOString() };
  }

  preview(value: Json, deviceId?: string): Json {
    if (deviceId) this.requirePhoneGrant(deviceId);
    const fields = exact(value, 'schedule', 'timezone', 'dstPolicy');
    const config = configuration({ ...fields, target: { backendStoreId: 'preview', projectId: 'preview', engineId: 'preview' },
      instruction: 'preview' });
    const dates: string[] = [];
    let cursor = this.now();
    for (let i = 0; i < 3; i++) {
      const fire = nextLocalFire(config, cursor);
      if (fire === null) break;
      dates.push(Temporal.Instant.fromEpochMilliseconds(fire).toZonedDateTimeISO(config.timezone)
        .toPlainDateTime().toString({ smallestUnit: 'second' }));
      cursor = fire;
    }
    return { schemaVersion: 'local-schedule-preview/1', timezone: config.timezone, dates };
  }

  list(deviceId?: string, continuationId?: string): Json {
    const grant = deviceId ? this.requirePhoneGrant(deviceId) : undefined;
    const items = this.allRules().filter(rule => {
      if (rule.removed) return false;
      if (deviceId && rule.continuation?.botDeviceId === deviceId) return true;
      return rule.continuation?.bindingId === continuationId &&
        (!grant || (rule.phone?.deviceId === deviceId && permitsLaunchTarget(grant, rule.target)));
    });
    return { schemaVersion: 'link-local-schedule-list/1',
      items: items.map(rule => this.view(rule)), ...(grant && { targets: grant.launchScopes }) };
  }

  private allRules(): Rule[] {
    const transferred = this.store.list<Rule>(transferredRules);
    const calendar = this.store.list<Rule>(calendarRules);
    const extended = this.store.list<Rule>(extendedRules);
    const superseded = new Set(calendar.map(rule => rule.ruleId));
    const replaced = new Set([...transferred, ...extended].map(rule => rule.ruleId));
    return [rules, pairedRules, continuationRules].flatMap(kind => this.store.list<Rule>(kind))
      .filter(rule => !replaced.has(rule.ruleId)).concat(transferred, extended)
      .filter(rule => !superseded.has(rule.ruleId)).concat(calendar);
  }

  private saveRule(rule: Rule): void {
    const kind = calendarRule(rule.schedule) ? calendarRules : rule.extended ? extendedRules : rule.continuation ? continuationRules
      : rule.ownership ? transferredRules : rule.phone ? pairedRules : rules;
    this.store.put(kind, rule.ruleId, rule);
  }

  private requireRule(ruleId: string, deviceId?: string): Rule {
    id(ruleId);
    const value = this.store.get<Rule>(calendarRules, ruleId) ?? this.store.get<Rule>(extendedRules, ruleId) ?? this.store.get<Rule>(transferredRules, ruleId) ?? this.store.get<Rule>(pairedRules, ruleId)
      ?? this.store.get<Rule>(continuationRules, ruleId) ?? (!deviceId ? this.store.get<Rule>(rules, ruleId) : undefined);
    if (!value || (deviceId && value.phone?.deviceId !== deviceId && value.continuation?.botDeviceId !== deviceId)) fail('NOT_FOUND', 404);
    if (deviceId) this.requirePhoneGrant(deviceId, value.continuation ? undefined : value.target);
    return value;
  }

  get(ruleId: string, deviceId?: string): Json {
    return this.view(this.requireRule(ruleId, deviceId));
  }

  occurrences(ruleId: string, deviceId?: string): Json {
    this.requireRule(ruleId, deviceId);
    const grant = deviceId ? this.requirePhoneGrant(deviceId) : undefined;
    const items = this.store.listOrdered<Occurrence>(history(ruleId), 0, 100)
      .filter(({ value }) => !grant || value.continuation?.botDeviceId === deviceId || permitsLaunchTarget(grant, value.target))
      .map(({ value }) => {
        const { instruction: _instruction, validUntil: _validUntil, phone: _phone,
          continuation: _continuation, extended: _extended, fireAt, ...record } = value;
        return { ...record, ...(_continuation && !_continuation.botDeviceId && { continuation: _continuation }),
          fireAt: new Date(fireAt).toISOString() };
      });
    return { schemaVersion: 'link-local-schedule-occurrences/1', items };
  }

  private async requireTarget(target: LaunchScope): Promise<void> {
    const choices = this.tasks.linkTargets(await this.tasks.ownerCatalog()).targets;
    if (!Array.isArray(choices) || !choices.some(t => isRecord(t) && t.sourceKind === 'NATIVE' &&
        t.backendId === target.backendStoreId && t.projectId === target.projectId && t.engineId === target.engineId)) {
      fail('TARGET_UNAVAILABLE', 409);
    }
  }

  private async preflight(target: LaunchScope, options?: LaunchOptions, deviceId?:string): Promise<string> {
    if(options?.additionalWorkspaces) await checkDirectories(options.additionalWorkspaces,target,deviceId,async scope=>{
      if(deviceId) this.requirePhoneGrant(deviceId,scope);
      await this.requireTarget(scope);
      const reply=await this.tasks.nativeCall(scope.backendStoreId,'POST','/task-preflights',compact(scope));
      return reply.status===200?reply.body:null;
    },options.cwd);
    const result = await this.tasks.nativeCall(target.backendStoreId, 'POST', '/task-preflights', compact(target));
    if (result.status >= 500) fail('LOCAL_SOURCE_UNAVAILABLE', 503);
    const spec = result.body;
    if (result.status !== 200 || !isRecord(spec) || typeof spec.optionsRevision !== 'string' || !spec.optionsRevision) {
      fail('SCHEDULE_TARGET_UNAVAILABLE', 409);
    }
    if (options?.model) {
      const model = Array.isArray(spec.models) && spec.models.find(item => isRecord(item) && item.modelRef === options.model);
      if (!isRecord(model)) fail('SCHEDULE_MODEL_UNAVAILABLE', 409);
      if (options.modelName && concreteModelName(model) !== options.modelName) fail('SCHEDULE_MODEL_UNAVAILABLE', 409);
      if (options.effort && (!Array.isArray(model.efforts) || !model.efforts.includes(options.effort))) {
        fail('SCHEDULE_EFFORT_UNAVAILABLE', 409);
      }
      if (options.context && (!Array.isArray(model.contexts) || !model.contexts.includes(options.context))) {
        fail('SCHEDULE_MODEL_UNAVAILABLE', 409);
      }
    }
    if (options?.cwd && options.cwd !== spec.workspaceRoot &&
        (!Array.isArray(spec.workspaces) || !spec.workspaces.includes(options.cwd))) fail('SCHEDULE_WORKSPACE_UNAVAILABLE', 409);
    return spec.optionsRevision;
  }

  async create(value: Json, deviceId?: string, continuation?: Continuation): Promise<Json> {
    const body = exact(value, 'requestKey', ...configFields);
    const key = text(body, 'requestKey');
    id(key);
    const config = configuration(body);
    if (continuation && config.launch) fail('INVALID_SCHEDULE', 400);
    const requestDigest = hash(JSON.stringify(config));
    const keyScope = continuation ? JSON.stringify([this.hostId, continuation.bindingId, key])
      : deviceId ? JSON.stringify([this.hostId, deviceId, key]) : `${this.hostId}:${key}`;
    const ruleId = `local-sched-${hash(keyScope)}`;
    const replay = (): Rule | undefined => {
      const prior = this.store.get<Rule>(calendarRules, ruleId) ?? this.store.get<Rule>(extendedRules, ruleId)
        ?? this.store.get<Rule>(continuation ? continuationRules : deviceId ? pairedRules : rules, ruleId);
      if (prior && prior.requestDigest !== requestDigest) fail('IDEMPOTENCY_PAYLOAD_MISMATCH', 409);
      return prior && (this.store.get<Rule>(transferredRules, ruleId) ?? prior);
    };
    if (deviceId) this.requirePhoneGrant(deviceId, config.target);
    const prior = replay();
    if (prior) return this.view(prior);
    if (!continuation) await this.requireTarget(config.target);
    if (config.launch) await this.preflight(config.target, config.launch,deviceId);
    return this.store.transaction(() => {
      const phone = deviceId
        ? { deviceId, grantRevision: this.requirePhoneGrant(deviceId, config.target).revision } : undefined;
      const raced = replay();
      if (raced) return this.view(raced);
      const nextFire = nextLocalFire(config, this.now());
      if (nextFire === null) fail('SCHEDULE_TIME_PASSED', 409);
      const extended = calendarRule(config.schedule) || config.schedule.kind === 'once' || config.launch || continuation?.botDeviceId ? true : undefined;
      const rule: Rule = { ...config, ruleId, requestDigest, owner: 'local', revision: 1,
        paused: false, removed: false, nextFire, sequence: 0, phone, continuation, extended };
      if (continuation && !this.canRun(rule)) fail('SCHEDULE_GRANT_REQUIRED', 403);
      this.saveRule(rule);
      return this.view(rule);
    });
  }

  async update(ruleId: string, value: Json, remove = false, deviceId?: string): Promise<Json> {
    const body = exact(value, 'expectedRevision', ...(!remove ? ['paused', ...configFields] : []));
    const revision = integer(body.expectedRevision, 1, Number.MAX_SAFE_INTEGER);
    const prior = this.requireRule(ruleId, deviceId);
    if (revision !== prior.revision || prior.removed) fail('REVISION_CONFLICT', 409);
    if (!remove && Object.keys(body).length === 1) fail('INVALID_SCHEDULE', 400);
    if (body.paused !== undefined && typeof body.paused !== 'boolean') fail('INVALID_SCHEDULE', 400);
    const config = configuration(body, prior);
    // A legacy editor must not overwrite an unrecognised calendar as a daily rule.
    if (calendarRule(prior.schedule) && !calendarRule(config.schedule)) fail('SCHEDULE_TARGET_UNSUPPORTED', 409);
    if (calendarRule(config.schedule) && (prior.ownership || prior.continuation)) fail('SCHEDULE_TARGET_UNSUPPORTED', 409);
    const targetChanged = JSON.stringify(prior.target) !== JSON.stringify(config.target);
    if (prior.continuation && (targetChanged || config.launch)) fail('SCHEDULE_TARGET_UNSUPPORTED', 409);
    if (prior.ownership && (config.launch || config.schedule.kind === 'once')) fail('SCHEDULE_TARGET_UNSUPPORTED', 409);
    if (deviceId && targetChanged) this.requirePhoneGrant(deviceId, config.target);
    if (targetChanged) await this.requireTarget(config.target);
    if (config.launch && (targetChanged || 'launch' in body)) await this.preflight(config.target, config.launch,deviceId);
    return this.store.transaction(() => {
      const current = this.requireRule(ruleId, deviceId);
      if (current.revision !== revision || current.removed) fail('REVISION_CONFLICT', 409);
      const paused = remove || (typeof body.paused === 'boolean' ? body.paused : current.paused);
      let phone = current.phone;
      if (phone && (targetChanged || body.paused === false)) {
        const grant = this.requirePhoneGrant(phone.deviceId, config.target);
        if (body.paused === false && grant.revision !== phone.grantRevision) {
          phone = { ...phone, grantRevision: grant.revision };
        }
      }
      const scheduleChanged = JSON.stringify(config.schedule) !== JSON.stringify(current.schedule);
      const recompute = scheduleChanged || config.schedule.kind !== 'once' &&
        (['schedule', 'timezone', 'dstPolicy'].some(field => field in body) || (current.paused && !paused) || phone !== current.phone);
      const nextFire = recompute ? nextLocalFire(config, this.now()) : current.nextFire;
      if (recompute && nextFire === null) fail('SCHEDULE_TIME_PASSED', 409);
      const extended = calendarRule(config.schedule) || current.extended || config.schedule.kind === 'once' || config.launch ? true : undefined;
      if (extended && (!current.extended || (calendarRule(config.schedule) && !calendarRule(current.schedule)))) this.saveRule({ ...current, removed: true, paused: true, revision: revision + 1 });
      const fresh: Rule = { ...current, ...config, phone, paused, removed: remove,
        revision: revision + 1, nextFire, extended };
      this.saveRule(fresh);
      return this.view(fresh);
    });
  }

  private save(occurrence: Occurrence): void {
    this.store.transaction(() => {
      this.store.putOrdered(history(occurrence.ruleId), occurrence.id, occurrence);
      if (live.has(occurrence.state)) this.store.put(activeKind(occurrence), occurrence.id, occurrence);
      else this.store.delete(activeKind(occurrence), occurrence.id);
    });
  }

  private activeOccurrences(): Occurrence[] {
    return [active, pairedActive, transferredActive, continuationActive, extendedActive].flatMap(kind => this.store.list<Occurrence>(kind));
  }

  private handoffConfiguration(rule: Rule): Json {
    if (rule.extended || rule.nextFire === null) fail('SCHEDULE_TRANSFER_UNSUPPORTED', 409);
    return {
      ...Object.fromEntries(configFields.map(field => [field, rule[field as keyof Configuration]])),
      sequence: rule.sequence, paused: rule.paused, nextFireAt: new Date(rule.nextFire).toISOString(),
      cloud: rule.ownership?.cloud ?? {},
    };
  }

  pendingOwnershipRelease(ruleId: string, scope: string, requestKey: string, expectedRevision: number): Json | undefined {
    if (this.requireRule(ruleId).ownership?.release) {
      return this.releaseOwnership(ruleId, scope, requestKey, expectedRevision);
    }
    return undefined;
  }

  releaseOwnership(ruleId: string, scope: string, requestKey: string, expectedRevision: number): Json {
    id(requestKey);
    return this.store.transaction(() => {
      const rule = this.requireRule(ruleId);
      if (rule.continuation) fail('SCHEDULE_TARGET_UNSUPPORTED', 409);
      const previous = rule.ownership;
      if (previous && previous.scope !== scope) fail('CLOUD_SESSION_CHANGED', 409);
      if (previous?.release) {
        if (previous.requestKey !== requestKey || previous.release.expectedRevision !== expectedRevision) {
          fail('SCHEDULE_OWNERSHIP_CONFLICT', 409);
        }
        return { sourceEpoch: previous.epoch, configuration: previous.release.configuration };
      }
      if (rule.revision !== expectedRevision || rule.removed) fail('REVISION_CONFLICT', 409);
      if (this.activeOccurrences().some(item => item.ruleId === ruleId)) fail('SCHEDULE_WORK_IN_PROGRESS', 409);
      const configuration = this.handoffConfiguration(rule);
      const epoch = previous?.epoch ?? 1;
      const frozen = { ...rule, removed: true, paused: true, revision: rule.revision + 1 };
      // Keep the tombstone in the original kind for versions that do not
      // understand the transfer record. These writes commit together.
      if (!previous) this.saveRule(frozen);
      this.saveRule({ ...frozen, ownership: { scope, epoch, requestKey, cloud: previous?.cloud ?? {},
        release: { expectedRevision, configuration } } });
      return { sourceEpoch: epoch, configuration };
    });
  }

  private incoming(value: Json): { config: Configuration; nextFire: number; sequence: number; paused: boolean; cloud: Json } {
    const body = exact(value, ...configFields, 'sequence', 'paused', 'nextFireAt', 'cloud');
    const config = configuration(body);
    if (config.schedule.kind === 'once' || config.launch) fail('SCHEDULE_TRANSFER_UNSUPPORTED', 409);
    const nextFire = typeof body.nextFireAt === 'string' ? Date.parse(body.nextFireAt) : NaN;
    if (!Number.isFinite(nextFire) || typeof body.paused !== 'boolean') fail('INVALID_SCHEDULE', 400);
    const cloud = exact(body.cloud ?? {}, 'title', 'queueForSeconds');
    return { config, nextFire, sequence: integer(body.sequence, 0, 2_147_483_646), paused: body.paused, cloud };
  }

  async checkIncomingOwnership(value: Json): Promise<void> {
    await this.requireTarget(this.incoming(value).config.target);
  }

  async acquireOwnership(ruleId: string, scope: string, requestKey: string, epoch: number, value: Json): Promise<Json> {
    id(ruleId);
    id(requestKey);
    integer(epoch, 2, 2_147_483_647);
    const incoming = this.incoming(value);
    const priorTransfer = (): Rule | undefined => {
      const found = this.store.get<Rule>(transferredRules, ruleId);
      if (found?.ownership?.scope === scope && !found.ownership.release
          && found.ownership.epoch === epoch && found.ownership.requestKey === requestKey) return found;
      return undefined;
    };
    const replay = priorTransfer();
    if (replay) return this.view(replay);
    await this.requireTarget(incoming.config.target);
    return this.store.transaction(() => {
      const raced = priorTransfer();
      if (raced) return this.view(raced);
      const prior = this.store.get<Rule>(transferredRules, ruleId);
      const ownership = prior?.ownership;
      if (prior ? !ownership?.release || ownership.scope !== scope || epoch !== ownership.epoch + 2
        : this.store.get<Rule>(rules, ruleId) || this.store.get<Rule>(pairedRules, ruleId)) {
        fail('SCHEDULE_OWNERSHIP_CONFLICT', 409);
      }
      const latest = this.store.listOrdered<Occurrence>(history(ruleId), 0, 1)[0]?.value;
      if (incoming.sequence < (prior?.sequence ?? 0) || (latest && incoming.nextFire <= latest.fireAt)) {
        fail('SCHEDULE_OWNERSHIP_CONFLICT', 409);
      }
      const rule: Rule = { ...incoming.config, ruleId, requestDigest: prior?.requestDigest ?? '',
        owner: 'local', revision: (prior?.revision ?? 0) + 1, paused: incoming.paused, removed: false,
        nextFire: incoming.nextFire, sequence: incoming.sequence, phone: prior?.phone,
        ownership: { epoch, scope, requestKey, cloud: incoming.cloud } };
      this.saveRule(rule);
      return this.view(rule);
    });
  }

  private reserve(ruleId: string): void {
    this.store.transaction(() => {
      const rule = this.requireRule(ruleId);
      const now = this.now();
      if (rule.paused || rule.removed || rule.nextFire === null || rule.nextFire > now || !this.canRun(rule)) return;
      const fireAt = rule.nextFire;
      const sequence = rule.sequence + 1;
      const id = `${rule.ruleId}:${sequence}`;
      // One missed record covers an expired backlog. Keep interval rules on
      // their original cadence and resume at the first eligible occurrence.
      const windowStart = now - rule.catchUpSeconds * 1000;
      let advanceFrom = fireAt;
      if (fireAt < windowStart) {
        if (rule.schedule.kind === 'interval') {
          const step = rule.schedule.everySeconds * 1000;
          advanceFrom += Math.max(0, Math.ceil((windowStart - fireAt) / step) - 1) * step;
        } else advanceFrom = Math.max(fireAt, windowStart - 1);
      }
      this.save({ id, ruleId, sequence, fireAt, validUntil: fireAt + rule.catchUpSeconds * 1000,
        revision: rule.revision, target: rule.target, instruction: rule.instruction, launch: rule.launch, phone: rule.phone,
        continuation: rule.continuation, extended: rule.extended,
        ownershipEpoch: rule.ownership?.epoch,
        requestKey: `local-schedule-${hash(id)}`,
        state: fireAt < windowStart ? 'missed'
          : rule.offlinePolicy === 'skip' && fireAt < this.startedAt ? 'skipped' : 'pending' });
      this.saveRule({ ...rule, sequence, nextFire: nextLocalFire(rule, advanceFrom) });
    });
  }

  private async process(row: Occurrence): Promise<void> {
    if (row.continuation) return this.processContinuation(row, row.continuation.session);
    const backend = row.target.backendStoreId;
    if (row.state === 'accepted') {
      const result = await this.tasks.nativeCall(backend, 'GET', `/tasks/${row.taskId}`, null);
      if (result.status === 200 && isRecord(result.body) && result.body.taskId === row.taskId
          && typeof result.body.state === 'string' && this.store.get<Occurrence>(activeKind(row), row.id)?.taskId === row.taskId) {
        const sourceState = result.body.state;
        const state = terminal.get(sourceState) ?? 'accepted';
        if (sourceState !== row.sourceState || state !== row.state) this.save({ ...row, sourceState, state });
      }
      return;
    }

    if (row.state === 'submitting') {
      const receipt = await this.tasks.nativeCall(backend, 'GET', `/task-requests/${row.requestKey}`, null);
      if (receipt.status === 200) this.accept(row, receipt);
      return;
    }
    const canStart = (): Rule => {
      const rule = this.requireRule(row.ruleId);
      if (rule.revision !== row.revision || rule.ownership?.epoch !== row.ownershipEpoch || rule.paused || rule.removed) {
        fail('SCHEDULE_SUPERSEDED', 409);
      }
      if (!this.canRun(rule)) fail('SCHEDULE_GRANT_REQUIRED', 403);
      if (this.now() > row.validUntil) fail('SCHEDULE_OCCURRENCE_EXPIRED', 409);
      return rule;
    };
    let submitting = false;
    try {
      canStart();
      const selection = compact(row.target);
      const optionsRevision = await this.preflight(row.target, row.launch,row.phone?.deviceId);
      const { modelName: _modelName, ...workerOptions } = row.launch ?? {};
      const submit = { ...selection, requestKey: row.requestKey, instruction: row.instruction,
        optionsRevision, ...workerOptions };
      const begin = (): number => this.store.transaction(() => {
        if (this.stopping) fail('SCHEDULE_STOPPING', 503);
        canStart();
        const current = this.store.get<Occurrence>(activeKind(row), row.id);
        if (current?.state !== 'pending') fail('SCHEDULE_OUTCOME_UNCONFIRMED', 409);
        this.save({ ...row, state: 'submitting' });
        submitting = true;
        return this.now() + 15_000;
      });
      const result = await this.tasks.nativeCall(backend, 'POST', '/tasks', submit, row.requestKey, undefined, begin);
      if (result.status >= 200 && result.status < 300) this.accept(row, result);
      else if ([400, 403, 409, 422, 428].includes(result.status) &&
               this.store.get<Occurrence>(activeKind(row), row.id)?.state === 'submitting') {
        const code = isRecord(result.body) && typeof result.body.code === 'string' ? result.body.code : 'LOCAL_LAUNCH_REJECTED';
        this.save({ ...row, state: 'rejected', code });
      }
    } catch (error) {
      if (submitting || !(error instanceof GatewayError) || this.stopping) return;
      const { code, httpStatus } = error;
      if (code === 'SCHEDULE_SUPERSEDED' || code === 'SCHEDULE_GRANT_REQUIRED') {
        this.save({ ...row, state: 'cancelled', code });
      }
      else if (code === 'SCHEDULE_OCCURRENCE_EXPIRED') this.save({ ...row, state: 'missed', code });
      else if (httpStatus >= 500 && this.requireRule(row.ruleId).offlinePolicy === 'skip') {
        this.save({ ...row, state: 'skipped', code });
      } else if (httpStatus < 500 && code !== 'SCHEDULE_OUTCOME_UNCONFIRMED') this.save({ ...row, state: 'rejected', code });
    }
  }

  private async processContinuation(row: Occurrence, session: NativeSession): Promise<void> {
    const authorize = () => {
      const rule = this.requireRule(row.ruleId);
      if (rule.revision !== row.revision || rule.paused || rule.removed || !this.canRun(rule)) {
        fail('SCHEDULE_SUPERSEDED', 409);
      }
      if (this.stopping || this.now() > row.validUntil) fail('SCHEDULE_OCCURRENCE_EXPIRED', 409);
    };
    const observe = (receipt: Json | undefined) => {
      if (!receipt) return;
      const execution = isRecord(receipt.result) ? receipt.result.executionState : undefined;
      const state = typeof execution === 'string' ? terminal.get(execution) : undefined;
      this.save({ ...row, taskId: session.taskId, state: state ?? (execution === 'UNKNOWN' || execution === 'PAUSED' ? 'failed' : 'accepted'),
        sourceState: typeof execution === 'string' ? execution : undefined });
    };
    if (row.state !== 'pending') {
      const receipt = await nativeReceipt(this.tasks, session, row.requestKey);
      if (!receipt && this.now() > row.validUntil) this.save({ ...row, state: 'failed', code: 'SCHEDULE_OUTCOME_UNCONFIRMED' });
      else observe(receipt);
      return;
    }
    let submitted = false;
    try {
      authorize();
      observe(await continueNative(this.tasks, session, row.requestKey,
        `[Link 定时检查] 按用户保存的规则继续：\n${row.instruction}`, authorize, () => {
          this.save({ ...row, state: 'submitting' });
          submitted = true;
        }));
    } catch (error) {
      if (!(error instanceof GatewayError)) return;
      const { code, httpStatus } = error;
      if (code === 'TASK_BUSY') { if (submitted) this.save(row); }
      else if (code === 'SCHEDULE_SUPERSEDED') this.save({ ...row, state: 'cancelled', code });
      else if (code === 'SCHEDULE_OCCURRENCE_EXPIRED') this.save({ ...row, state: 'missed', code });
      else if (httpStatus < 500 && code !== 'LOCAL_SOURCE_IDENTITY_CHANGED') this.save({ ...row, state: 'rejected', code });
      else if (!submitted && this.requireRule(row.ruleId).offlinePolicy === 'skip') this.save({ ...row, state: 'skipped', code });
    }
  }

  private accept(row: Occurrence, result: LocalResult): void {
    const body = result.body;
    if (this.store.get<Occurrence>(activeKind(row), row.id)?.state !== 'submitting') return;
    if (!isRecord(body) || body.requestKey !== row.requestKey || body.operation !== 'LAUNCH' ||
        body.state !== 'ACCEPTED' || typeof body.taskId !== 'string' || !/^native-[\w.-]{1,120}$/.test(body.taskId)) return;
    const accepted = isRecord(body.result) ? body.result : body;
    if (accepted.taskId === body.taskId && accepted.engineId === row.target.engineId) {
      const taskId = body.taskId;
      this.store.transaction(() => {
        const device = row.phone && this.authorizedPhone(row.phone, row.target);
        if (device) {
          const { backendStoreId, projectId, engineId } = row.target;
          try { this.devices?.appendLaunchedTask(device.id, device.revision, backendStoreId, projectId, engineId, taskId); }
          catch (error) {
            if (!(error instanceof GatewayError) || error.code !== 'SCOPE_RESOURCE_LIMIT') throw error;
          }
        }
        this.save({ ...row, state: 'accepted', taskId });
      });
    }
  }

  async tick(): Promise<void> {
    if (this.stopping || this.ticking || this.updates?.preparing) return;
    const finish = this.updates?.admit();
    this.ticking = true;
    try {
      const candidates = this.allRules()
        .filter((rule): rule is Rule & { nextFire: number } =>
          !rule.paused && !rule.removed && rule.nextFire !== null && rule.nextFire <= this.now() && this.canRun(rule))
        .sort((a, b) => a.nextFire - b.nextFire).slice(0, maxRulesPerTick);
      for (const rule of candidates) this.reserve(rule.ruleId);
      for (const row of this.activeOccurrences()) {
        if (this.stopping) break;
        try { await this.process(row); } catch { /* retain the original receipt for the next poll */ }
      }
    } finally {
      this.ticking = false;
      finish?.();
    }
  }
}
