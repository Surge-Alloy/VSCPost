import type {EventSnapshot, StreamEvent} from './protocol';

const MAX_EVENTS = 500;

/** Parses complete UTF-8 SSE records and retains a bounded display window. */
export class EventWindow {
  private readonly line: Buffer;
  private length = 0;
  private overflow = false;
  private afterCr = false;
  private first = true;
  private id = '';
  private name = '';
  private data: string[] = [];
  private dataBytes = 0;
  private oversized = false;
  private readonly records: {event: StreamEvent; bytes: number}[] = [];
  private bytes = 0;
  private omitted = 0;

  constructor(private readonly limit: number, private readonly mask: (text: string) => string) {
    this.line = Buffer.allocUnsafe(limit + 10);
  }

  /** Carries partial lines and split CRLF across chunks. EOF never dispatches a partial event. */
  push(chunk: Buffer): boolean {
    let changed = false;
    for (const byte of chunk) {
      if (this.afterCr) {
        this.afterCr = false;
        if (byte === 10) continue;
      }
      if (byte === 10 || byte === 13) {
        changed = this.finishLine() || changed;
        this.afterCr = byte === 13;
        this.length = 0;
        this.overflow = false;
      } else if (this.length < this.line.length) this.line[this.length++] = byte;
      else this.overflow = true;
    }
    return changed;
  }

  /** Returns the current window in dispatch order. */
  snapshot(): EventSnapshot {
    return {events: this.records.map(record => record.event), omitted: this.omitted};
  }

  private finishLine(): boolean {
    let line = this.line.toString('utf8', 0, this.length);
    if (this.first) {this.first = false; line = line.replace(/^\uFEFF/, '');}
    if (!line) return this.dispatch();
    const separator = line.indexOf(':');
    const key = separator < 0 ? line : line.slice(0, separator);
    const value = separator < 0 ? '' : line.slice(separator + 1).replace(/^ /, '');
    if (key === 'id' && !value.includes('\0')) {
      this.id = this.overflow || Buffer.byteLength(value) > this.limit ? '' : value;
    } else if (key === 'event') {
      this.name = value;
      if (this.overflow) this.oversized = true;
    } else if (key === 'data' && !this.oversized) {
      this.dataBytes += Buffer.byteLength(value) + (this.data.length ? 1 : 0);
      if (this.overflow || this.dataBytes > this.limit) this.oversized = true;
      else this.data.push(value);
    }
    return false;
  }

  private dispatch(): boolean {
    const changed = this.oversized || this.data.length > 0;
    if (this.oversized) this.omitted++;
    else if (this.data.length) {
      const event = {id: this.mask(this.id), name: this.mask(this.name || 'message'), data: this.mask(this.data.join('\n'))};
      const bytes = Buffer.byteLength(event.id) + Buffer.byteLength(event.name) + Buffer.byteLength(event.data);
      if (bytes > this.limit) this.omitted++;
      else {
        this.records.push({event, bytes}); this.bytes += bytes;
        while (this.bytes > this.limit || this.records.length > MAX_EVENTS) {
          const oldest = this.records.shift();
          if (oldest) {this.bytes -= oldest.bytes; this.omitted++;}
        }
      }
    }
    this.name = ''; this.data = []; this.dataBytes = 0; this.oversized = false;
    return changed;
  }
}
