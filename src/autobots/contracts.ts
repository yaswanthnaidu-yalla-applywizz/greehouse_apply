export const ADAPTER_CONTRACT_VERSION = 1;

export type ControlOption = Readonly<{ label: string; value: string; disabled: boolean }>;
export type RadioOption = ControlOption & Readonly<{ index: number; checked: boolean }>;

type CommonControl = Readonly<{ required: boolean; disabled: boolean; readOnly: boolean; valid: boolean }>;

export type NativeControlSnapshot =
  | (CommonControl & Readonly<{ kind: 'text'; inputType: string; value: string; min: string | null; max: string | null; step: string | null; pattern: string | null; minLength: number; maxLength: number }>)
  | (CommonControl & Readonly<{ kind: 'textarea'; value: string; minLength: number; maxLength: number; pattern: string | null }>)
  | (CommonControl & Readonly<{ kind: 'select'; value: string; options: readonly ControlOption[] }>)
  | (CommonControl & Readonly<{ kind: 'checkbox'; checked: boolean; value: string }>)
  | (CommonControl & Readonly<{ kind: 'radio'; checked: boolean; value: string; label: string; targetIndex: number; options: readonly RadioOption[] }>)
  | (CommonControl & Readonly<{ kind: 'file'; files: readonly Readonly<{ name: string; size: number; mimeType: string }>[]; accept: string; multiple: boolean }>);

export type PageControlObservation = Readonly<{
  contractVersion: typeof ADAPTER_CONTRACT_VERSION;
  referenceId: string;
  revision: number;
  documentTimeOrigin: number;
  constraintsHash: string;
  control: NativeControlSnapshot;
}>;

export type InMemoryFileUpload = Readonly<{ kind: 'upload'; name: string; mimeType: string; bytes: Uint8Array }>;
export type PageAdapterOptions = Readonly<{ maxUploadBytes?: number }>;
export type ResolvedControlValue = string | boolean | InMemoryFileUpload;
export type CommitFieldResult = Readonly<{ committed: boolean; observation: PageControlObservation }>;
