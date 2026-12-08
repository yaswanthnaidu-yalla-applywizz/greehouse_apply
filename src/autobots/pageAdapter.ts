import { createHash } from 'node:crypto';
import type { ElementHandle, Locator, Page } from 'playwright';
import {
  ADAPTER_CONTRACT_VERSION,
  type CommitFieldResult,
  type ControlOption,
  type InMemoryFileUpload,
  type NativeControlSnapshot,
  type PageControlObservation,
  type PageAdapterOptions,
  type ResolvedControlValue,
} from './contracts.js';

const targetBrand: unique symbol = Symbol('greenhouse-page-control-target');

export interface PageControlTarget {
  readonly referenceId: string;
  readonly [targetBrand]: true;
}

type ControlState = Readonly<{ documentTimeOrigin: number; control: NativeControlSnapshot }>;
type BrowserReadResult =
  | Readonly<{ ok: true; documentTimeOrigin: number; control: NativeControlSnapshot }>
  | Readonly<{ ok: false; reason: string }>;
type StoredObservation = Readonly<{ observation: PageControlObservation; controlJson: string; handle: ElementHandle; ownsHandle: boolean }>;
type ControlBinding = Readonly<{ locator: Locator }> | Readonly<{ handle: ElementHandle }>;

export class StaleObservationError extends Error {
  constructor() {
    super('The page control changed after it was observed. Observe it again before committing.');
    this.name = 'StaleObservationError';
  }
}

export class UnsupportedControlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedControlError';
  }
}

export class InvalidCommitValueError extends Error {
  constructor() {
    super('The resolved value does not match the observed native control or its current choices.');
    this.name = 'InvalidCommitValueError';
  }
}

export function createGreenhousePageAdapter(page: Page, options: PageAdapterOptions = {}) {
  const maxUploadBytes = options.maxUploadBytes ?? 20 * 1024 * 1024;
  if (!Number.isSafeInteger(maxUploadBytes) || maxUploadBytes < 0) {
    throw new RangeError('maxUploadBytes must be a non-negative safe integer.');
  }
  const bindings = new WeakMap<PageControlTarget, ControlBinding>();
  const observations = new WeakMap<PageControlTarget, StoredObservation>();
  const references = new Set<string>();
  let revision = 0;

  async function observeHandle(target: PageControlTarget, handle: ElementHandle, ownsHandle: boolean): Promise<PageControlObservation> {
    const state = await readControlState(handle);
    const observation: PageControlObservation = Object.freeze({
      contractVersion: ADAPTER_CONTRACT_VERSION,
      referenceId: target.referenceId,
      revision: ++revision,
      documentTimeOrigin: state.documentTimeOrigin,
      constraintsHash: hashConstraints(state.control),
      control: freezeControl(state.control),
    });
    observations.set(target, { observation, controlJson: JSON.stringify(observation.control), handle, ownsHandle });
    return observation;
  }

  async function bindControl(input: { referenceId: string; locator: Locator } | { referenceId: string; handle: ElementHandle }): Promise<PageControlTarget> {
    const referenceId = input.referenceId.trim();
    if (!referenceId || referenceId.length > 200 || /[\u0000-\u001f]/.test(referenceId) || references.has(referenceId)) {
      throw new UnsupportedControlError('A unique non-empty control reference is required.');
    }
    if ('locator' in input) {
      if (input.locator.page() !== page) {
        throw new UnsupportedControlError('The control locator must belong to the caller-provided Page.');
      }
      if ((await input.locator.count()) !== 1 || !(await input.locator.isVisible())) {
        throw new UnsupportedControlError('The control locator must identify one visible control.');
      }
    } else {
      const ownerFrame = await input.handle.ownerFrame();
      if (!ownerFrame || !page.frames().includes(ownerFrame)) {
        throw new UnsupportedControlError('The control handle must belong to the caller-provided Page.');
      }
      if (!(await input.handle.evaluate((element) => element.isConnected)) || !(await input.handle.isVisible())) {
        throw new StaleObservationError();
      }
    }

    const target: PageControlTarget = { referenceId, [targetBrand]: true };
    Object.freeze(target);
    bindings.set(target, 'locator' in input ? { locator: input.locator } : { handle: input.handle });
    references.add(referenceId);
    return target;
  }

  async function observe(target: PageControlTarget): Promise<PageControlObservation> {
    const binding = getBinding(target);
    const ownsHandle = 'locator' in binding;
    const handle = ownsHandle ? await binding.locator.elementHandle() : binding.handle;
    if (!handle) throw new StaleObservationError();
    if (!ownsHandle && !(await handle.evaluate((element) => element.isConnected))) throw new StaleObservationError();
    const previous = observations.get(target);
    if (previous && previous.handle !== handle && previous.ownsHandle) await previous.handle.dispose();
    try {
      return await observeHandle(target, handle, ownsHandle ? true : false);
    } catch (error) {
      if (ownsHandle) await handle.dispose();
      throw error;
    }
  }

  async function commitField(input: {
    target: PageControlTarget;
    observation: PageControlObservation;
    value: ResolvedControlValue;
  }): Promise<CommitFieldResult> {
    const previous = observations.get(input.target);
    const supplied = input.observation;
    if (
      !previous ||
      previous.observation !== supplied ||
      supplied.contractVersion !== ADAPTER_CONTRACT_VERSION ||
      supplied.referenceId !== input.target.referenceId ||
      JSON.stringify(supplied.control) !== previous.controlJson
    ) {
      throw new StaleObservationError();
    }

    const handle = previous.handle;
    let expected: ExpectedReadback;
    try {
      const current = await readControlState(handle);
      if (
        current.documentTimeOrigin !== supplied.documentTimeOrigin ||
        JSON.stringify(current.control) !== previous.controlJson ||
        hashConstraints(current.control) !== supplied.constraintsHash
      ) {
        throw new StaleObservationError();
      }
      if (current.control.disabled || current.control.readOnly) {
        throw new UnsupportedControlError('Disabled or read-only controls cannot be committed.');
      }

      expected = await applyValue(handle, current.control, input.value, maxUploadBytes);
      const fresh = await observeHandle(input.target, handle, previous.ownsHandle);
      const constraintsUnchanged = current.control.kind !== 'file' || hashConstraints(fresh.control) === supplied.constraintsHash;
      return { committed: constraintsUnchanged && readbackMatches(fresh.control, expected), observation: fresh };
    } catch (error) {
      if (error instanceof StaleObservationError || error instanceof UnsupportedControlError || error instanceof InvalidCommitValueError) throw error;
      if (!(await handle.evaluate((element) => element.isConnected).catch(() => false))) throw new StaleObservationError();
      throw error;
    }
  }

  function getBinding(target: PageControlTarget): ControlBinding {
    const binding = bindings.get(target);
    if (!binding) throw new UnsupportedControlError('The control target was not created by this Page adapter.');
    return binding;
  }

  return Object.freeze({ contractVersion: ADAPTER_CONTRACT_VERSION, bindControl, observe, commitField });
}

async function readControlState(locator: ElementHandle): Promise<ControlState> {
  if (!(await locator.isVisible())) throw new StaleObservationError();

  const result = await locator.evaluate((node): BrowserReadResult => {
    const element = node as Element;
    const documentTimeOrigin = element.ownerDocument.defaultView?.performance.timeOrigin;
    if (documentTimeOrigin === undefined) return { ok: false, reason: 'The control has no active document.' };

    if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement)) {
      return { ok: false, reason: 'Only visible native form controls are supported.' };
    }
    const radioGroup = element instanceof HTMLInputElement && element.type === 'radio'
      ? Array.from(element.ownerDocument.querySelectorAll('input[type="radio"]')).filter(
          (candidate): candidate is HTMLInputElement =>
            candidate instanceof HTMLInputElement && candidate.name === element.name && candidate.form === element.form,
        )
      : [];
    const common = {
      required: element instanceof HTMLInputElement && element.type === 'radio' ? radioGroup.some((radio) => radio.required) : element.required,
      disabled: element.matches(':disabled'),
      readOnly: element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement ? element.readOnly : false,
      valid: element.checkValidity(),
    };

    let control: NativeControlSnapshot;
    if (element instanceof HTMLInputElement) {
      if (element.type === 'password' || element.type === 'hidden') {
        return { ok: false, reason: 'Password and hidden inputs are unsupported.' };
      }
      if (element.type === 'checkbox') {
        control = { kind: 'checkbox', ...common, checked: element.checked, value: element.value };
      } else if (element.type === 'radio') {
        const group = Array.from(element.ownerDocument.querySelectorAll('input[type="radio"]')).filter(
          (candidate): candidate is HTMLInputElement =>
            candidate instanceof HTMLInputElement && candidate.name === element.name && candidate.form === element.form,
        );
        const radios = element.name ? group : [element];
        const options = radios.map((radio, index) => ({
          index,
          label: Array.from(radio.labels ?? []).map((label) => label.textContent?.trim() ?? '').filter(Boolean).join(' '),
          value: radio.value,
          disabled: radio.matches(':disabled'),
          checked: radio.checked,
        }));
        const targetIndex = radios.indexOf(element);
        control = {
          kind: 'radio',
          ...common,
          checked: element.checked,
          value: element.value,
          label: options.find((option) => option.index === targetIndex)?.label ?? '',
          targetIndex,
          options,
        };
      } else if (element.type === 'file') {
        control = {
          kind: 'file',
          ...common,
          files: Array.from(element.files ?? []).map((file) => ({ name: file.name, size: file.size, mimeType: file.type })),
          accept: element.accept,
          multiple: element.multiple,
        };
      } else if (['text', 'email', 'tel', 'url', 'search', 'number', 'date', 'time', 'month', 'week'].includes(element.type)) {
        control = {
          kind: 'text',
          ...common,
          inputType: element.type,
          value: element.value,
          min: element.getAttribute('min'),
          max: element.getAttribute('max'),
          step: element.getAttribute('step'),
          pattern: element.getAttribute('pattern'),
          minLength: element.minLength,
          maxLength: element.maxLength,
        };
      } else {
        return { ok: false, reason: `Input type '${element.type}' is unsupported.` };
      }
    } else if (element instanceof HTMLTextAreaElement) {
      control = {
        kind: 'textarea',
        ...common,
        value: element.value,
        minLength: element.minLength,
        maxLength: element.maxLength,
        pattern: element.getAttribute('pattern'),
      };
    } else if (element instanceof HTMLSelectElement) {
      control = {
        kind: 'select',
        ...common,
        value: element.value,
        options: Array.from(element.options).map((option) => ({
          label: option.label.trim(),
          value: option.value,
          disabled: option.matches(':disabled'),
        })),
      };
    } else {
      return { ok: false, reason: 'Only visible native form controls are supported.' };
    }

    return { ok: true, documentTimeOrigin, control };
  });

  if (!result.ok) throw new UnsupportedControlError(result.reason);
  return result;
}

async function applyValue(locator: ElementHandle, control: NativeControlSnapshot, value: ResolvedControlValue, maxUploadBytes: number): Promise<ExpectedReadback> {
  if (control.kind === 'text' || control.kind === 'textarea') {
    if (typeof value !== 'string') throw new InvalidCommitValueError();
    await locator.fill(value);
    return { kind: 'value', value };
  }
  if (control.kind === 'select') {
    if (typeof value !== 'string') throw new InvalidCommitValueError();
    const option = resolveOption(control.options, value);
    if (option.disabled) throw new InvalidCommitValueError();
    await locator.selectOption({ value: option.value });
    return { kind: 'value', value: option.value };
  }
  if (control.kind === 'checkbox') {
    if (typeof value !== 'boolean') throw new InvalidCommitValueError();
    await locator.setChecked(value);
    return { kind: 'checked', value };
  }
  if (control.kind === 'radio') {
    if (typeof value !== 'string') throw new InvalidCommitValueError();
    const matching = control.options.filter((option) => option.value === value || (option.label && option.label === value));
    const unique = [...new Map(matching.map((option) => [option.index, option])).values()];
    if (unique.length !== 1 || unique[0].index !== control.targetIndex || unique[0].disabled) throw new InvalidCommitValueError();
    await locator.check();
    return { kind: 'checked', value: true };
  }
  if (control.kind === 'file') {
    if (!isUpload(value)) throw new InvalidCommitValueError();
    if (value.bytes.byteLength > maxUploadBytes || !matchesAccept(value.name, value.mimeType, control.accept)) throw new InvalidCommitValueError();
    await locator.setInputFiles({ name: value.name, mimeType: value.mimeType, buffer: Buffer.from(value.bytes) });
    return { kind: 'file', name: value.name, size: value.bytes.byteLength, mimeType: value.mimeType };
  }
  return assertNever(control);
}

function matchesAccept(name: string, mimeType: string, accept: string): boolean {
  const tokens = accept.split(',').map((token) => token.trim().toLowerCase()).filter(Boolean);
  if (tokens.length === 0) return true;
  const normalizedType = mimeType.split(';', 1)[0].trim().toLowerCase();
  const lowerName = name.toLowerCase();
  return tokens.some((token) => {
    if (token.startsWith('.')) return lowerName.endsWith(token);
    if (/^[^/\s]+\/\*$/.test(token)) return normalizedType.startsWith(token.slice(0, -1));
    if (/^[^/\s]+\/[^/\s]+$/.test(token)) return normalizedType === token;
    return false;
  });
}

function resolveOption(options: readonly ControlOption[], value: string): ControlOption {
  const byValue = options.filter((option) => option.value === value);
  if (byValue.length === 1) return byValue[0];
  if (byValue.length > 1) throw new InvalidCommitValueError();
  const byLabel = options.filter((option) => option.label === value);
  if (byLabel.length !== 1) throw new InvalidCommitValueError();
  return byLabel[0];
}

type ExpectedReadback =
  | Readonly<{ kind: 'value'; value: string }>
  | Readonly<{ kind: 'checked'; value: boolean }>
  | Readonly<{ kind: 'file'; name: string; size: number; mimeType: string }>;

function readbackMatches(control: NativeControlSnapshot, expected: ExpectedReadback): boolean {
  if (!control.valid || control.disabled || control.readOnly) return false;
  switch (expected.kind) {
    case 'value':
      return (control.kind === 'text' || control.kind === 'textarea' || control.kind === 'select') && control.value === expected.value;
    case 'checked':
      return (control.kind === 'checkbox' || control.kind === 'radio') && control.checked === expected.value;
    case 'file':
      return control.kind === 'file' && control.files.length === 1 &&
        control.files[0].name === expected.name && control.files[0].size === expected.size && control.files[0].mimeType === expected.mimeType;
    default:
      return assertNever(expected);
  }
}

function hashConstraints(control: NativeControlSnapshot): string {
  const shared = { kind: control.kind, required: control.required, disabled: control.disabled, readOnly: control.readOnly };
  let constraints: unknown;
  switch (control.kind) {
    case 'text':
      constraints = { ...shared, inputType: control.inputType, min: control.min, max: control.max, step: control.step, pattern: control.pattern, minLength: control.minLength, maxLength: control.maxLength };
      break;
    case 'textarea':
      constraints = { ...shared, minLength: control.minLength, maxLength: control.maxLength, pattern: control.pattern };
      break;
    case 'select':
      constraints = { ...shared, options: control.options };
      break;
    case 'checkbox':
      constraints = shared;
      break;
    case 'radio':
      constraints = { ...shared, options: control.options.map(({ index, label, value, disabled }) => ({ index, label, value, disabled })) };
      break;
    case 'file':
      constraints = { ...shared, accept: control.accept, multiple: control.multiple };
      break;
    default:
      return assertNever(control);
  }
  return createHash('sha256').update(JSON.stringify(constraints)).digest('hex');
}

function freezeControl(control: NativeControlSnapshot): NativeControlSnapshot {
  if (control.kind === 'select' || control.kind === 'radio') {
    for (const option of control.options) Object.freeze(option);
    Object.freeze(control.options);
  } else if (control.kind === 'file') {
    for (const file of control.files) Object.freeze(file);
    Object.freeze(control.files);
  }
  return Object.freeze(control);
}

function isUpload(value: ResolvedControlValue): value is InMemoryFileUpload {
  return typeof value === 'object' && value !== null && value.kind === 'upload' &&
    typeof value.name === 'string' && value.name.length > 0 && typeof value.mimeType === 'string' && value.bytes instanceof Uint8Array;
}

function assertNever(_value: never): never {
  throw new UnsupportedControlError('Unsupported adapter value kind.');
}
