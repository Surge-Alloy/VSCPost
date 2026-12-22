/** Operation exposed by a built-in VSCPost tool. */
export type CodecOperation = 'encode' | 'decode' | 'digest';

/** A bounded result; errors never echo user input. */
export type TransformResult =
  | {readonly ok: true; readonly value: string}
  | {readonly ok: false; readonly error: 'unsupported' | 'invalid-input' | 'too-large'};

/** Candidate preview for one reversible encoding. */
export interface DecodeMatch {
  readonly preview: string;
  readonly confidence: number;
}

/** Pure built-in plugin, identified by a stable, versioned contract. */
export interface CodecPlugin {
  readonly id: string;
  readonly apiVersion: 1;
  readonly label: string;
  readonly operations: readonly CodecOperation[];
  /** Converts only the text supplied by the caller. */
  transform(operation: CodecOperation, input: string): TransformResult;
  /** Recognizes one short field; returns nothing if uncertain. */
  detect?(input: string): DecodeMatch | undefined;
}

/** An identified format with safe preview metadata. */
export interface CodecMatch extends DecodeMatch {
  readonly id: string;
  readonly label: string;
  readonly truncated: boolean;
}

/** Explicit manual repairs. Detection never requests these. */
export type Repair = 'whitespace' | 'padding';

/** Zero-based offsets refer to the original input, before any repairs. */
export interface DecodeIssue {
  readonly code: 'hex' | 'odd' | 'percent' | 'alphabet' | 'padding' | 'tail';
  readonly offset: number;
  readonly remainderStart: number;
  readonly unit: 'utf16';
}

/** A partial result contains only confirmed bytes and cannot be chained. */
export type ManualResult =
  | {readonly kind: 'text'; readonly text: string}
  | {readonly kind: 'bytes'; readonly bytes: Uint8Array; readonly warnings: readonly Repair[]}
  | {readonly kind: 'partial'; readonly bytes: Uint8Array; readonly warnings: readonly Repair[]; readonly issue: DecodeIssue}
  | {readonly kind: 'error'; readonly error: 'unsupported' | 'invalid-input' | 'too-large' | 'output-limit'};

/** Audited local codecs declare exactly which operations accept binary input. */
export interface CodecPluginV2 extends Omit<CodecPlugin, 'apiVersion' | 'transform'> {
  readonly apiVersion: 2;
  readonly binaryOperations: readonly CodecOperation[];
  readonly repairs: readonly Repair[];
  readonly streaming: false;
  /** Private reports suppress hover and further transformation. */
  readonly privateReport?: boolean;
  /** Converts the full input. Only decoding may use declared repairs. */
  convert(operation: CodecOperation, input: string | Uint8Array, compatible: boolean): ManualResult;
}

/** Plugins are supplied at build time, never loaded from user data. */
export type RegisteredCodec = CodecPlugin | CodecPluginV2;
