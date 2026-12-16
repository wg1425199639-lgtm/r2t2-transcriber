import type { FileHandle } from "node:fs/promises";

// One sequential writer, one independent consumer. Keep only the latest frame
// in RAM. Positioned reads never disturb the writer or expose partial frames.
export class AudioSpool {
  private committed = 0;
  private latest?: Buffer;
  private cursor = 0;

  constructor(private readonly file: FileHandle, private readonly frameBytes: number) {}

  get readBytes(): number { return this.cursor; }
  get backlog(): number { return (this.committed - this.cursor) / this.frameBytes; }

  async append(frame: Buffer): Promise<void> {
    if (frame.length !== this.frameBytes) throw new Error("Invalid PCM frame length");
    let offset = 0;
    while (offset < frame.length) {
      const { bytesWritten } = await this.file.write(frame, offset, frame.length - offset, this.committed + offset);
      if (!bytesWritten) throw new Error("PCM write stalled");
      offset += bytesWritten;
    }
    this.latest = frame;
    this.committed += offset;
  }

  async next(): Promise<Buffer> {
    if (!this.backlog) throw new Error("PCM backlog is empty");
    let frame = this.latest;
    if (this.backlog !== 1 || !frame) {
      frame = Buffer.allocUnsafe(this.frameBytes);
      let offset = 0;
      while (offset < this.frameBytes) {
        const { bytesRead } = await this.file.read(frame, offset, this.frameBytes - offset, this.cursor + offset);
        if (!bytesRead) throw new Error("Truncated PCM recording");
        offset += bytesRead;
      }
    }
    this.cursor += this.frameBytes;
    return frame;
  }
}
