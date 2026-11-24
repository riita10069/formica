import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import {
  err,
  ExecutionError,
  FileError,
  LineScanner,
  ok,
  type BinaryReader,
  type DirReader,
  type ExecutionEnv,
  type FileChange,
  type FileErrorCode,
  type FileInfo,
  type FileWatcher,
  type Result,
  type ShellExecOptions,
  type ShellExecResult,
  type TextLineReader,
  type WatchTarget,
} from "@earendil-works/pi-durable/env";
import { Bash, InMemoryFs } from "just-bash";

const CODES: Record<string, FileErrorCode> = {
  ENOENT: "not_found",
  EISDIR: "is_directory",
  ENOTDIR: "not_directory",
  EACCES: "permission_denied",
  EPERM: "permission_denied",
  EINVAL: "invalid",
  ENOTEMPTY: "invalid",
  EEXIST: "invalid",
};

function fileError(error: unknown, path?: string): FileError {
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: string }).code ?? /\b(E[A-Z]+)\b/.exec(message)?.[1];
  return new FileError(CODES[code ?? ""] ?? "unknown", message, path, error instanceof Error ? error : undefined);
}

const aborted = (context: Context, path?: string): Result<never, FileError> | undefined =>
  context.abortSignal?.aborted ? err(new FileError("aborted", "Operation aborted", path)) : undefined;

const quoteArg = (arg: string): string => `'${arg.replace(/'/g, `'\\''`)}'`;

/**
 * 軽い sandbox。harness のプロセスの中で just-bash を動かし、ファイルシステムはメモリの上に置く。
 * 仕様を読む、ログを grep する、diff を見るといった作業はこれで済ませ、Pod を立てない。
 * 本物の toolchain は無いので、ビルドやテストが要るときは重い sandbox を取る。
 */
export class JustBashEnv implements ExecutionEnv {
  readonly id: string;
  cwd: string;
  readonly #fs: InMemoryFs;
  readonly #bash: Bash;

  constructor(options: { readonly id?: string; readonly cwd?: string; readonly files?: Record<string, string> } = {}) {
    this.id = options.id ?? `just-bash:${randomUUID()}`;
    this.cwd = options.cwd ?? "/work";
    this.#fs = new InMemoryFs(options.files);
    this.#bash = new Bash({ fs: this.#fs, cwd: this.cwd });
    void this.#fs.mkdir(this.cwd, { recursive: true });
    void this.#fs.mkdir("/tmp", { recursive: true });
  }

  #resolve(path: string): string {
    return posix.resolve(this.cwd, path);
  }

  absolutePath(path: string, context: Context): Promise<Result<string, FileError>> {
    return Promise.resolve(aborted(context) ?? ok(this.#resolve(path)));
  }

  joinPath(parts: string[], context: Context): Promise<Result<string, FileError>> {
    return Promise.resolve(aborted(context) ?? ok(posix.join(...parts)));
  }

  async readTextFile(path: string, context: Context): Promise<Result<string, FileError>> {
    const resolved = this.#resolve(path);
    const stop = aborted(context, resolved);
    if (stop) return stop;
    try {
      const bytes = await this.#fs.readFileBuffer(resolved);
      return ok(new TextDecoder().decode(bytes));
    } catch (error) {
      return err(fileError(error, resolved));
    }
  }

  async openTextLineReader(path: string, context: Context): Promise<Result<TextLineReader, FileError>> {
    const text = await this.readTextFile(path, context);
    if (!text.ok) return text;
    const parts = text.value.split("\n");
    const lines = parts.map((line, index) => ({ text: line, terminated: index < parts.length - 1 }));
    if (lines.at(-1)?.text === "" && !lines.at(-1)?.terminated) lines.pop();
    let index = 0;
    return ok({
      readLine: () => Promise.resolve(ok(lines[index++])),
      close: () => Promise.resolve(),
    });
  }

  async readTextLines(
    path: string,
    options: { maxLines?: number } | undefined,
    context: Context,
  ): Promise<Result<string[], FileError>> {
    const text = await this.readTextFile(path, context);
    if (!text.ok) return text;
    const lines = text.value.split("\n");
    if (lines.at(-1) === "") lines.pop();
    return ok(options?.maxLines === undefined ? lines : lines.slice(0, options.maxLines));
  }

  async readBinaryFile(path: string, context: Context): Promise<Result<Uint8Array, FileError>> {
    const resolved = this.#resolve(path);
    const stop = aborted(context, resolved);
    if (stop) return stop;
    try {
      return ok(new Uint8Array(await this.#fs.readFileBuffer(resolved)));
    } catch (error) {
      return err(fileError(error, resolved));
    }
  }

  async openBinaryReader(
    path: string,
    options: { noFollow?: boolean } | undefined,
    context: Context,
  ): Promise<Result<BinaryReader, FileError>> {
    const resolved = this.#resolve(path);
    const info = await this.#info(resolved, options?.noFollow === true);
    if (!info.ok) return info;
    if (info.value.kind === "symlink") return err(new FileError("invalid", "Refusing to follow a symbolic link", resolved));
    if (info.value.kind === "directory") return err(new FileError("is_directory", "Is a directory", resolved));
    const bytes = await this.readBinaryFile(resolved, context);
    if (!bytes.ok) return bytes;
    const data = bytes.value;
    let closed = false;
    const closedError = () => err<never, FileError>(new FileError("invalid", "Binary reader is closed", resolved));
    return ok({
      info: (infoContext) => Promise.resolve(closed ? closedError() : (aborted(infoContext, resolved) ?? ok(info.value))),
      read: (offset, length, readContext) => {
        if (closed) return Promise.resolve(closedError());
        const stop = aborted(readContext, resolved);
        if (stop) return Promise.resolve(stop);
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) {
          return Promise.resolve(err(new FileError("invalid", "Invalid byte range", resolved)));
        }
        return Promise.resolve(ok(data.slice(offset, Math.min(data.length, offset + length))));
      },
      scanLines: (scan, scanContext) => {
        if (closed) return Promise.resolve(closedError());
        const stop = aborted(scanContext, resolved);
        if (stop) return Promise.resolve(stop);
        try {
          const scanner = new LineScanner(scan.startLine, scan.endLine);
          scanner.push(data);
          return Promise.resolve(ok(scanner.finish()));
        } catch {
          return Promise.resolve(err(new FileError("invalid", "Invalid line range", resolved)));
        }
      },
      close: () => {
        closed = true;
        return Promise.resolve();
      },
    });
  }

  async writeFile(path: string, content: string | Uint8Array, context: Context): Promise<Result<void, FileError>> {
    const resolved = this.#resolve(path);
    const stop = aborted(context, resolved);
    if (stop) return stop;
    try {
      await this.#fs.mkdir(posix.dirname(resolved), { recursive: true });
      await this.#fs.writeFile(resolved, content);
      return ok(undefined);
    } catch (error) {
      return err(fileError(error, resolved));
    }
  }

  async appendFile(path: string, content: string | Uint8Array, context: Context): Promise<Result<void, FileError>> {
    const resolved = this.#resolve(path);
    const stop = aborted(context, resolved);
    if (stop) return stop;
    try {
      await this.#fs.mkdir(posix.dirname(resolved), { recursive: true });
      await this.#fs.appendFile(resolved, content);
      return ok(undefined);
    } catch (error) {
      return err(fileError(error, resolved));
    }
  }

  async truncateFile(path: string, size: number, context: Context): Promise<Result<void, FileError>> {
    const bytes = await this.readBinaryFile(path, context);
    if (!bytes.ok) return bytes;
    const next = new Uint8Array(size);
    next.set(bytes.value.slice(0, size));
    return this.writeFile(path, next, context);
  }

  flushFile(path: string, context: Context): Promise<Result<void, FileError>> {
    return Promise.resolve(aborted(context, path) ?? ok(undefined));
  }

  async renameFile(sourcePath: string, destinationPath: string, context: Context): Promise<Result<void, FileError>> {
    const source = this.#resolve(sourcePath);
    const stop = aborted(context, source);
    if (stop) return stop;
    try {
      await this.#fs.mv(source, this.#resolve(destinationPath));
      return ok(undefined);
    } catch (error) {
      return err(fileError(error, source));
    }
  }

  async #info(resolved: string, noFollow: boolean): Promise<Result<FileInfo, FileError>> {
    try {
      const stat = noFollow ? await this.#fs.lstat(resolved) : await this.#fs.stat(resolved);
      return ok({
        name: posix.basename(resolved),
        path: resolved,
        kind: stat.isSymbolicLink ? "symlink" : stat.isDirectory ? "directory" : "file",
        size: stat.isDirectory ? 0 : stat.size,
        mtimeMs: stat.mtime.getTime(),
      });
    } catch (error) {
      return err(fileError(error, resolved));
    }
  }

  async fileInfo(path: string, context: Context): Promise<Result<FileInfo, FileError>> {
    const resolved = this.#resolve(path);
    return aborted(context, resolved) ?? this.#info(resolved, true);
  }

  async listDir(path: string, context: Context): Promise<Result<FileInfo[], FileError>> {
    const resolved = this.#resolve(path);
    const stop = aborted(context, resolved);
    if (stop) return stop;
    try {
      const names = (await this.#fs.readdir(resolved)).sort();
      const infos: FileInfo[] = [];
      for (const name of names) {
        const info = await this.#info(posix.join(resolved, name), true);
        if (info.ok) infos.push(info.value);
      }
      return ok(infos);
    } catch (error) {
      return err(fileError(error, resolved));
    }
  }

  /** 名前だけを開いたときに読み、各項目は next のときに調べる。途中で消えた項目は返さない。 */
  async openDirReader(path: string, context: Context): Promise<Result<DirReader, FileError>> {
    const resolved = this.#resolve(path);
    const stop = aborted(context, resolved);
    if (stop) return stop;
    let names: string[];
    try {
      const stat = await this.#fs.stat(resolved);
      if (!stat.isDirectory) return err(new FileError("not_directory", "Not a directory", resolved));
      names = (await this.#fs.readdir(resolved)).sort();
    } catch (error) {
      return err(fileError(error, resolved));
    }
    let position = 0;
    let closed = false;
    return ok({
      next: async (maxEntries, nextContext) => {
        if (closed) return err(new FileError("invalid", "Directory reader is closed", resolved));
        const halt = aborted(nextContext, resolved);
        if (halt) return halt;
        if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
          return err(new FileError("invalid", "maxEntries must be a positive integer", resolved));
        }
        const entries: FileInfo[] = [];
        while (position < names.length && entries.length < maxEntries) {
          const info = await this.#info(posix.join(resolved, names[position++]!), true);
          if (info.ok) entries.push(info.value);
        }
        return ok({ entries, done: position >= names.length });
      },
      close: () => {
        closed = true;
        return Promise.resolve();
      },
    });
  }

  /** メモリの上のファイルには変更の知らせが無いので、mtime と大きさを短い間隔で見比べる。 */
  watch(
    targets: readonly WatchTarget[],
    onChange: (change: FileChange) => void,
    context: Context,
  ): Promise<Result<FileWatcher, FileError>> {
    const stop = aborted(context);
    if (stop) return Promise.resolve(stop);
    const roots = targets.map((target) => ({ ...target, path: this.#resolve(target.path) }));
    const snapshot = (): Map<string, string> => {
      const state = new Map<string, string>();
      for (const path of this.#fs.getAllPaths()) {
        const root = roots.find(
          (r) => path === r.path || (path.startsWith(`${r.path}/`) && (r.recursive === true || posix.dirname(path) === r.path)),
        );
        if (root === undefined) continue;
        // 除外は root より下のどの階層の名前にも効く。node_modules の中のファイルも報告しない。
        const below = path === root.path ? [] : path.slice(root.path.length + 1).split("/");
        if (root.exclude?.hidden === true && below.some((name) => name.startsWith("."))) continue;
        if (below.some((name) => root.exclude?.names?.includes(name) === true)) continue;
        state.set(path, "");
      }
      return state;
    };
    const describe = async (paths: Map<string, string>) => {
      for (const path of paths.keys()) {
        try {
          // 見張る対象そのものが symbolic link なら、指す先の変化を報告する。
          const isTarget = roots.some((root) => root.path === path);
          const stat = isTarget ? await this.#fs.stat(path) : await this.#fs.lstat(path);
          paths.set(path, `${stat.mtime.getTime()}:${stat.size}:${stat.isDirectory}`);
        } catch {
          paths.delete(path);
        }
      }
      return paths;
    };
    let previous: Map<string, string> | undefined;
    let running = true;
    const tick = async () => {
      const current = await describe(snapshot());
      if (previous !== undefined) {
        const changed = new Set<string>();
        for (const [path, value] of current) if (previous.get(path) !== value) changed.add(path);
        for (const path of previous.keys()) if (!current.has(path)) changed.add(path);
        // 項目が増えたり消えたりしたディレクトリも変わったものとして報告する。同じ名前で置き換えられた
        // ディレクトリは mtime が同じことがあり、中身の出入りでしか見分けられないため。
        for (const path of [...changed]) {
          if (current.has(path) && previous.has(path)) continue;
          const parent = posix.dirname(path);
          if (current.has(parent)) changed.add(parent);
        }
        if (changed.size > 0 && running) onChange({ kind: "paths", paths: [...changed].sort() });
      }
      previous = current;
    };
    void tick();
    const timer = setInterval(() => void tick(), 50);
    return Promise.resolve(
      ok({
        mode: "polling" as const,
        stop: () => {
          running = false;
          clearInterval(timer);
          return Promise.resolve();
        },
      }),
    );
  }

  async canonicalPath(path: string, context: Context): Promise<Result<string, FileError>> {
    const resolved = this.#resolve(path);
    const stop = aborted(context, resolved);
    if (stop) return stop;
    try {
      return ok(await this.#fs.realpath(resolved));
    } catch (error) {
      return err(fileError(error, resolved));
    }
  }

  async exists(path: string, context: Context): Promise<Result<boolean, FileError>> {
    const resolved = this.#resolve(path);
    return aborted(context, resolved) ?? ok(await this.#fs.exists(resolved));
  }

  async createDir(
    path: string,
    options: { recursive?: boolean } | undefined,
    context: Context,
  ): Promise<Result<void, FileError>> {
    const resolved = this.#resolve(path);
    const stop = aborted(context, resolved);
    if (stop) return stop;
    try {
      await this.#fs.mkdir(resolved, { recursive: options?.recursive ?? true });
      return ok(undefined);
    } catch (error) {
      return err(fileError(error, resolved));
    }
  }

  async remove(
    path: string,
    options: { recursive?: boolean; force?: boolean } | undefined,
    context: Context,
  ): Promise<Result<void, FileError>> {
    const resolved = this.#resolve(path);
    const stop = aborted(context, resolved);
    if (stop) return stop;
    try {
      await this.#fs.rm(resolved, { recursive: options?.recursive ?? false, force: options?.force ?? false });
      return ok(undefined);
    } catch (error) {
      return err(fileError(error, resolved));
    }
  }

  async createTempDir(prefix: string | undefined, context: Context): Promise<Result<string, FileError>> {
    const path = `/tmp/${prefix ?? "tmp-"}${randomUUID().slice(0, 8)}`;
    const made = await this.createDir(path, { recursive: true }, context);
    return made.ok ? ok(path) : made;
  }

  async createTempFile(
    options: { prefix?: string; suffix?: string } | undefined,
    context: Context,
  ): Promise<Result<string, FileError>> {
    const dir = await this.createTempDir("tmp-", context);
    if (!dir.ok) return dir;
    const path = posix.join(dir.value, `${options?.prefix ?? ""}${randomUUID()}${options?.suffix ?? ""}`);
    const written = await this.writeFile(path, "", context);
    return written.ok ? ok(path) : written;
  }

  async exec(
    command: string | readonly string[],
    options: ShellExecOptions | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    if (context.abortSignal?.aborted) return err(new ExecutionError("aborted", "Command aborted"));
    if (typeof command !== "string") {
      const program = command[0];
      if (program === undefined) return err(new ExecutionError("spawn_error", "Empty argv"));
      const found = await this.#bash.exec(`command -v ${quoteArg(program)}`, { cwd: this.cwd });
      if (found.exitCode !== 0) return err(new ExecutionError("spawn_error", `Program not found: ${program}`));
    }
    const line = typeof command === "string" ? command : command.map(quoteArg).join(" ");
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    context.abortSignal?.addEventListener("abort", onAbort, { once: true });
    let timedOut = false;
    const timer =
      options?.timeout === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, options.timeout * 1000);
    try {
      const result = await this.#bash.exec(line, {
        cwd: options?.cwd === undefined ? this.cwd : this.#resolve(options.cwd),
        ...(options?.env === undefined ? {} : { env: options.env }),
        ...(options?.inheritEnv === false ? { replaceEnv: true } : {}),
        signal: controller.signal,
        rawScript: true,
      });
      if (timedOut) return err(new ExecutionError("timeout", `Command timed out after ${options?.timeout}s`));
      if (context.abortSignal?.aborted) return err(new ExecutionError("aborted", "Command aborted"));
      try {
        if (result.stdout !== "") options?.onOutput?.(result.stdout, context, { stream: "stdout" });
        if (result.stderr !== "") options?.onOutput?.(result.stderr, context, { stream: "stderr" });
      } catch (error) {
        return err(new ExecutionError("callback_error", "Output callback failed", error as Error));
      }
      return ok({ exitCode: result.exitCode });
    } catch (error) {
      return err(new ExecutionError("unknown", (error as Error).message, error as Error));
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      context.abortSignal?.removeEventListener("abort", onAbort);
    }
  }

  cleanup(_context: Context): Promise<void> {
    return Promise.resolve();
  }
}
