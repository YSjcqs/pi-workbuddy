/** 仅供 typecheck 的最小宿主声明；pi 在运行时提供真实类型与模块。 */
declare module '@earendil-works/pi-coding-agent' {
  export interface ExtensionAPI {
    registerProvider(provider: unknown): void;
    registerCommand(name: string, options: unknown): void;
    on(event: string, handler: (...args: any[]) => any): void;
  }
  export interface ExtensionContext {
    ui: any;
    model?: any;
    modelRegistry?: any;
    sessionManager?: any;
    signal?: AbortSignal;
  }
}

declare module '@earendil-works/pi-ai/compat' {
  export function openAICompletionsApi(): any;
}

declare var process: {
  env: Record<string, string | undefined>;
  platform: string;
  pid: number;
  argv: string[];
  exitCode?: number;
  stdout: { write(s: string): void; isTTY?: boolean };
  stderr: { write(s: string): void };
  exit(code?: number): never;
  cwd(): string;
};
declare class BufferClass extends Uint8Array {
  static from(data: any, encoding?: string): BufferClass;
  static allocUnsafe(size: number): BufferClass;
  static concat(list: readonly Uint8Array[]): BufferClass;
  static isBuffer(value: unknown): value is BufferClass;
  static byteLength(text: string, encoding?: string): number;
  toString(encoding?: string): string;
  writeUInt32BE(value: number, offset?: number): number;
  subarray(start?: number, end?: number): BufferClass;
}
declare type Buffer = BufferClass;
declare var Buffer: typeof BufferClass;
declare namespace NodeJS {
  type Platform = string;
  type ProcessEnv = Record<string, string | undefined>;
}

declare module 'node:fs' {
  export const existsSync: any; export const readFileSync: any; export const writeFileSync: any;
  export const mkdirSync: any; export const readdirSync: any; export const renameSync: any;
  export const unlinkSync: any; export const rmSync: any; export const statSync: any;
}
declare module 'node:path' {
  export const join: any; export const dirname: any; export const basename: any; export const resolve: any;
}
declare module 'node:os' { export const homedir: any; export const tmpdir: any; }
declare module 'node:crypto' { export const createHash: any; export const createDecipheriv: any; export const randomUUID: any; }
declare module 'node:child_process' { export const execFile: any; export const spawn: any; }
declare module 'node:zlib' { export const gzipSync: any; }
