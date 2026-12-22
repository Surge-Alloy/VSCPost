/** File operations are opt-in and separate from the synchronous text API. */
export const FILE_OPERATIONS = [
  {id: 'base64-encode', codec: 'base64', label: 'Base64 编码', suffix: '.b64'},
  {id: 'base64-decode', codec: 'base64', label: 'Base64 解码', suffix: '.bin'},
  {id: 'hex-encode', codec: 'hex', label: 'Hex 编码', suffix: '.hex'},
  {id: 'hex-decode', codec: 'hex', label: 'Hex 解码', suffix: '.bin'},
] as const;

/** Registered transformations that require an output file. */
export type FileOperation = typeof FILE_OPERATIONS[number]['id'];

/** Upper bound for a valid, compact input. Decoded Base64 may be shorter due to padding. */
export function outputLimit(operation: FileOperation, size: number): number {
  switch (operation) {
    case 'hex-encode': return size * 2;
    case 'hex-decode': return Math.floor(size / 2);
    case 'base64-encode': return Math.ceil(size / 3) * 4;
    case 'base64-decode': return Math.floor(size / 4) * 3;
  }
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const HEX = '0123456789abcdef';

/** A malformed stream cannot be partially committed as a successful conversion. */
export class InvalidFileEncoding extends Error {}

/** Incremental bit packing. The caller owns the output buffer and consumes it before reuse. */
export class FileCodec {
  private pending = 0;
  private bits = 0;
  private padding = 0;
  private readonly alphabet: string;
  private readonly width: number;
  private readonly encode: boolean;
  private readonly values = new Int16Array(256).fill(-1);

  constructor(operation: FileOperation) {
    this.alphabet = operation.startsWith('hex') ? HEX : BASE64;
    this.width = this.alphabet === HEX ? 4 : 6;
    this.encode = operation.endsWith('encode');
    for (let i = 0; i < this.alphabet.length; i++) {
      this.values[this.alphabet.charCodeAt(i)] = i;
      if (this.alphabet === HEX) this.values[this.alphabet[i].toUpperCase().charCodeAt(0)] = i;
    }
  }

  /** The last call must set final, including for empty input. Output requires 2 * length + 4 bytes. */
  write(input: Uint8Array, output: Uint8Array, final: boolean): number {
    if (output.length < input.length * 2 + 4) throw new RangeError('Output buffer too small');
    const take = this.encode ? 8 : this.width;
    const emit = this.encode ? this.width : 8;
    let length = 0;
    for (const byte of input) {
      if (!this.encode && this.width === 6 && byte === 61) {
        if (++this.padding > 2) throw new InvalidFileEncoding();
        continue;
      }
      const value = this.encode ? byte : this.values[byte];
      if (value < 0 || this.padding) throw new InvalidFileEncoding();
      this.pending = (this.pending << take) | value;
      this.bits += take;
      while (this.bits >= emit) {
        this.bits -= emit;
        const unit = this.pending >>> this.bits;
        output[length++] = this.encode ? this.alphabet.charCodeAt(unit) : unit;
        this.pending &= (1 << this.bits) - 1;
      }
    }
    if (!final) return length;
    if (this.encode && this.bits) {
      output[length++] = this.alphabet.charCodeAt(this.pending << (6 - this.bits));
      for (let i = 0; i < (6 - this.bits) / 2; i++) output[length++] = 61;
    } else if (!this.encode) {
      // Base64 leaves 4 or 2 unused zero bits for two or one '='. Hex must end on a byte.
      if (this.pending || this.bits !== this.padding * 2) throw new InvalidFileEncoding();
    }
    return length;
  }
}
