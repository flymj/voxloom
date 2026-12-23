// `machines.copy`: one file from one computer to another, through the main voxloom and never through the conversation.
import { createHash, randomBytes } from "node:crypto";
import { basename } from "node:path";
import type { MachineCopyResult } from "../../accounts/machine-protocol.ts";
import { ComputerFileFailure, type ComputerFiles, type FilePiece } from "./files.ts";
import { COMPUTER_FILE_CHUNK_BYTES, COMPUTER_FILE_WINDOW } from "./protocol.ts";

export async function copyFile(from: { files: ComputerFiles; path: string }, to: { files: ComputerFiles; path: string }, overwrite: boolean, signal: AbortSignal): Promise<MachineCopyResult> {
  const transfer = randomBytes(8).toString("hex");
  const name = basename(from.path.replace(/\/+$/u, "")) || "file";
  const aborted = new Promise<never>((_, fail) => {
    const stop = () => fail(signal.reason);
    if (signal.aborted) stop(); else signal.addEventListener("abort", stop, { once: true });
  });
  aborted.catch(() => undefined);
  const wait = async <T>(work: Promise<T>): Promise<T> => await Promise.race([work, aborted]);
  const quiet = <T>(work: Promise<T>): Promise<T> => { work.catch(() => undefined); return work; };
  try {
    const first = await wait(from.files.read(from.path, 0));
    const pieces = Math.max(1, Math.ceil(first.size / COMPUTER_FILE_CHUNK_BYTES));
    const hash = createHash("sha256");
    const reads: Array<Promise<FilePiece>> = [Promise.resolve(first)];
    const writes: Array<Promise<string>> = [];
    let asked = 1;
    for (let index = 0; index < pieces; index += 1) {
      while (asked < pieces && asked < index + COMPUTER_FILE_WINDOW) { reads.push(quiet(from.files.read(from.path, asked * COMPUTER_FILE_CHUNK_BYTES))); asked += 1; }
      const piece = await wait(reads.shift()!);
      if (piece.version !== first.version) throw new ComputerFileFailure("machine_file_changed");
      hash.update(piece.data);
      const last = index === pieces - 1;
      writes.push(quiet(to.files.write({
        transfer, path: to.path, name, overwrite, offset: index * COMPUTER_FILE_CHUNK_BYTES, data: piece.data,
        ...(last ? { end: { sha256: hash.copy().digest("hex"), mode: first.mode } } : {}),
      })));
      // The first answer says whether the destination can be written at all.
      if (last) { const paths = await wait(Promise.all(writes)); return { path: paths.at(-1)!, bytes: first.size, sha256: hash.digest("hex") }; }
      if (index === 0 || writes.length >= COMPUTER_FILE_WINDOW) await wait(writes.shift()!);
    }
    throw new ComputerFileFailure("machine_file_unusable");
  } catch (error) {
    to.files.drop(transfer);
    throw error;
  }
}
