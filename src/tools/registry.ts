import type {CodecMatch, CodecOperation, ManualResult, RegisteredCodec} from './contract';
import {BUILTIN_CODECS} from './builtins';

const DETECT_LIMIT = 4096;
const PREVIEW_LIMIT = 512;
const ENCODER = new TextEncoder();

/** Input is measured before decoding, including whitespace. */
export const MANUAL_LIMIT = 256 * 1024;
const OUTPUT_LIMIT = MANUAL_LIMIT * 3;

function unique(values: readonly string[], allowed: readonly string[]): boolean {
  return Array.isArray(values) && new Set(values).size === values.length &&
    values.every((value: unknown) => typeof value === 'string' && allowed.includes(value));
}

function validCapabilities(plugin: RegisteredCodec): boolean {
  if (plugin.detect !== undefined && typeof plugin.detect !== 'function') return false;
  if (plugin.apiVersion === 1) return typeof plugin.transform === 'function';
  return plugin.apiVersion === 2 && typeof plugin.convert === 'function' && plugin.streaming === false &&
    unique(plugin.binaryOperations, plugin.operations) && !plugin.binaryOperations.includes('decode') &&
    unique(plugin.repairs, ['whitespace', 'padding']) && (!plugin.repairs.length || plugin.operations.includes('decode')) &&
    (plugin.privateReport === undefined || typeof plugin.privateReport === 'boolean') && !(plugin.privateReport && plugin.detect);
}

function exceeds(input: string | Uint8Array, limit: number): boolean {
  return input.length > limit || (typeof input === 'string' && ENCODER.encode(input).length > limit);
}

/** Provides ordered, version-checked plugins and bounded auto-detection. */
export class CodecRegistry<Plugin extends RegisteredCodec = RegisteredCodec> {
  private readonly pluginsById = new Map<string, Plugin>();

  /** Registers plugins eagerly; invalid or duplicate contracts throw. */
  constructor(plugins: readonly Plugin[]) {
    for (const plugin of plugins) {
      if (!validCapabilities(plugin) || !/^[a-z][a-z0-9-]*$/.test(plugin.id) || !plugin.label.trim() ||
          !unique(plugin.operations, ['encode', 'decode', 'digest']) ||
          this.pluginsById.has(plugin.id) || !plugin.operations.length ||
          (plugin.detect && !plugin.operations.includes('decode'))) throw new Error('Invalid codec registration');
      this.pluginsById.set(plugin.id, plugin);
    }
  }

  /** Returns plugins in registration order. */
  list(): readonly Plugin[] { return [...this.pluginsById.values()]; }

  /** Returns a plugin by exact ID, if registered. */
  get(id: string): Plugin | undefined { return this.pluginsById.get(id); }

  /** Validates manual operations and adapts legacy text-only results. */
  run(id: string, operation: CodecOperation, input: string | Uint8Array, compatible = false): ManualResult {
    const plugin = this.get(id);
    const unsupported = {kind: 'error', error: 'unsupported'} as const;
    if (!plugin?.operations.includes(operation)) return unsupported;
    if (exceeds(input, MANUAL_LIMIT)) return {kind: 'error', error: 'too-large'};
    if (typeof input === 'string' && /[\uD800-\uDFFF]/u.test(input)) return {kind: 'error', error: 'invalid-input'};
    try {
      let result: ManualResult;
      if (plugin.apiVersion === 1) {
        if (typeof input !== 'string') return unsupported;
        const legacy = plugin.transform(operation, input);
        result = legacy.ok ? {kind: 'text', text: legacy.value} : {kind: 'error', error: legacy.error};
      } else {
        if (typeof input !== 'string' && !plugin.binaryOperations.includes(operation)) return unsupported;
        const repair = compatible && operation === 'decode' && plugin.repairs.length > 0;
        result = plugin.convert(operation, input, repair);
        if (result.kind === 'bytes' || result.kind === 'partial') {
          if (!(result.bytes instanceof Uint8Array) || !unique(result.warnings, repair ? plugin.repairs : [])) return unsupported;
          if (result.kind === 'partial') {
            const {offset, remainderStart, unit} = result.issue;
            if (typeof input !== 'string' || unit !== 'utf16' || !Number.isInteger(offset) || !Number.isInteger(remainderStart) ||
                remainderStart < 0 || remainderStart > offset || offset > input.length) return unsupported;
          }
        }
      }
      if (result.kind === 'error') return result;
      const value = result.kind === 'text' ? result.text : result.bytes;
      return exceeds(value, OUTPUT_LIMIT) ? {kind: 'error', error: 'output-limit'} : result;
    } catch {
      return {kind: 'error', error: 'invalid-input'};
    }
  }

  /** Returns up to two high-confidence previews; never interprets common digest shapes. */
  detect(value: string, disabled: ReadonlySet<string>): readonly CodecMatch[] {
    if (value.length > DETECT_LIMIT || ENCODER.encode(value).length > DETECT_LIMIT) return [];
    const input = value.trim();
    if (/^(?:[0-9a-f]{32}|[0-9a-f]{40}|[0-9a-f]{64})$/i.test(input)) return [];
    const matches: CodecMatch[] = [];
    for (const plugin of this.pluginsById.values()) {
      if (disabled.has(plugin.id) || !plugin.detect) continue;
      try {
        const match = plugin.detect(input);
        if (!match || !Number.isFinite(match.confidence) || match.confidence < 0.85) continue;
        const preview = [...match.preview];
        matches.push({id: plugin.id, label: plugin.label, confidence: match.confidence,
          preview: preview.slice(0, PREVIEW_LIMIT).join(''), truncated: preview.length > PREVIEW_LIMIT});
      } catch {
        // A single bad plugin must not break hover or the request workbench.
      }
    }
    return matches.sort((first, second) => second.confidence - first.confidence ||
      (first.id < second.id ? -1 : first.id > second.id ? 1 : 0)).slice(0, 2);
  }
}

/** Shared registry used by the sidebar and the offline prototype. */
export const CODEC_REGISTRY = new CodecRegistry(BUILTIN_CODECS);
