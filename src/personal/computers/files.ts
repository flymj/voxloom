// Files of one computer, for `machines.copy`: read in pieces, and written next to the destination first, so that what is
// at the destination is always either the old file or the whole new one. The resident agent serves its computer with this,
// and the main voxloom uses it directly for the computer it runs on.
import { createHash, type Hash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, link, open, realpath, rename, stat, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { COMPUTER_FILE_CHUNK_BYTES, COMPUTER_FILE_MAX_BYTES, type ComputerFileError } from "./protocol.ts";

export class ComputerFileFailure extends Error { constructor(readonly code: ComputerFileError) { super(code); } }

export interface FilePiece { data: Buffer; size: number; mode: number; version: string }
export interface FileWrite { transfer: string; path: string; name: string; overwrite: boolean; offset: number; data: Buffer; end?: { sha256: string; mode: number } }
/** One end of a copy. `write` answers with the full destination path. */
export interface ComputerFiles {
  read(path: string, offset: number): Promise<FilePiece>;
  write(piece: FileWrite): Promise<string>;
  drop(transfer: string): void;
}

const failure = (error: unknown): ComputerFileFailure => {
  if (error instanceof ComputerFileFailure) return error;
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return new ComputerFileFailure(code === "ENOENT" || code === "ENOTDIR" ? "machine_file_not_found" : code === "EEXIST" ? "machine_file_exists" : "machine_file_unusable");
};

interface Transfer { handle: FileHandle; part: string; path: string; replaces: number | null; written: number; hash: Hash }

export class LocalFiles implements ComputerFiles {
  readonly #home: string;
  readonly #open = new Map<string, Transfer>();
  /** Every operation on one transfer waits for the one before it. */
  readonly #turns = new Map<string, Promise<unknown>>();

  constructor(home: string) { this.#home = home; }

  /** Absolute, or from the home directory, as in the person's own shell. */
  #full(path: string): string { return path === "~" ? this.#home : path.startsWith("~/") ? join(this.#home, path.slice(2)) : isAbsolute(path) ? path : join(this.#home, path); }

  async read(path: string, offset: number): Promise<FilePiece> {
    let handle: FileHandle | null = null;
    try {
      const full = this.#full(path);
      // Asked before opening: opening a FIFO or a device would wait or have effects.
      if (!(await stat(full)).isFile()) throw new ComputerFileFailure("machine_file_unusable");
      handle = await open(full, constants.O_RDONLY | constants.O_NONBLOCK);
      const info = await handle.stat({ bigint: true });
      if (!info.isFile() || info.size > BigInt(COMPUTER_FILE_MAX_BYTES)) throw new ComputerFileFailure("machine_file_unusable");
      const size = Number(info.size);
      const data = Buffer.alloc(Math.max(0, Math.min(COMPUTER_FILE_CHUNK_BYTES, size - offset)));
      for (let have = 0; have < data.length;) {
        const { bytesRead } = await handle.read(data, have, data.length - have, offset + have);
        if (bytesRead === 0) throw new ComputerFileFailure("machine_file_changed");
        have += bytesRead;
      }
      return { data, size, mode: Number(info.mode) & 0o777, version: `${info.dev}.${info.ino}.${info.size}.${info.mtimeNs}` };
    } catch (error) { throw failure(error); }
    finally { await handle?.close().catch(() => undefined); }
  }

  write(piece: FileWrite): Promise<string> {
    return this.#turn(piece.transfer, async () => {
      try { return await this.#write(piece); }
      catch (error) { await this.#discard(piece.transfer); throw failure(error); }
    });
  }

  drop(transfer: string): void { void this.#turn(transfer, () => this.#discard(transfer)); }

  /** Nobody finishes what is still open. */
  async dropAll(): Promise<void> { await Promise.all([...new Set([...this.#open.keys(), ...this.#turns.keys()])].map((id) => this.#turn(id, () => this.#discard(id)))); }

  #turn<T>(transfer: string, work: () => Promise<T>): Promise<T> {
    const next = (this.#turns.get(transfer) ?? Promise.resolve()).then(work, work);
    const settled = next.catch(() => undefined).then(() => { if (this.#turns.get(transfer) === settled) this.#turns.delete(transfer); });
    this.#turns.set(transfer, settled);
    return next;
  }

  async #discard(id: string): Promise<void> {
    const transfer = this.#open.get(id);
    if (transfer === undefined) return;
    this.#open.delete(id);
    await transfer.handle.close().catch(() => undefined);
    await unlink(transfer.part).catch(() => undefined);
  }

  async #begin(piece: FileWrite): Promise<Transfer> {
    let path = this.#full(piece.path);
    const existing = async (at: string) => await stat(at).catch((error: unknown) => { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; });
    let there = await existing(path);
    if (there?.isDirectory() === true || path.endsWith("/")) {
      if (there === null || basename(piece.name) !== piece.name || piece.name === "." || piece.name === "..") throw new ComputerFileFailure("machine_file_not_found");
      path = join(path, piece.name);
      there = await existing(path);
    }
    if (there !== null && !there.isFile()) throw new ComputerFileFailure("machine_file_unusable");
    if (there !== null && !piece.overwrite) throw new ComputerFileFailure("machine_file_exists");
    // Through a link, the file it points at is replaced and the link stays.
    if (there !== null) path = await realpath(path);
    const part = join(dirname(path), `.flybots-${piece.transfer}.part`);
    const handle = await open(part, "wx", 0o600);
    const transfer: Transfer = { handle, part, path, replaces: there === null ? null : there.mode & 0o777, written: 0, hash: createHash("sha256") };
    this.#open.set(piece.transfer, transfer);
    return transfer;
  }

  async #write(piece: FileWrite): Promise<string> {
    const transfer = this.#open.get(piece.transfer) ?? (piece.offset === 0 ? await this.#begin(piece) : null);
    if (transfer === null || piece.offset !== transfer.written) throw new ComputerFileFailure("machine_file_unusable");
    for (let done = 0; done < piece.data.length;) done += (await transfer.handle.write(piece.data, done, piece.data.length - done, transfer.written + done)).bytesWritten;
    transfer.written += piece.data.length;
    transfer.hash.update(piece.data);
    if (piece.end === undefined) return transfer.path;
    if (transfer.hash.digest("hex") !== piece.end.sha256) throw new ComputerFileFailure("machine_file_changed");
    await transfer.handle.sync();
    await transfer.handle.close();
    await chmod(transfer.part, transfer.replaces ?? piece.end.mode);
    if (piece.overwrite) await rename(transfer.part, transfer.path);
    else {
      // `link` never replaces, also when another program made the file meanwhile. Some file systems have no links.
      try { await link(transfer.part, transfer.path); await unlink(transfer.part); }
      catch (error) {
        if (!["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        if (await stat(transfer.path).then(() => true, () => false)) throw new ComputerFileFailure("machine_file_exists");
        await rename(transfer.part, transfer.path);
      }
    }
    this.#open.delete(piece.transfer);
    return transfer.path;
  }
}
