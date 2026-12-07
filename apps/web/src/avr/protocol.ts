import type { BuildResult, LibraryInfo } from "./build.ts";
import type { SourceFile } from "./sketch.ts";

export type Request = { id: number; assets: string } & ({ t: "build"; board: string; files: SourceFile[]; extra: LibraryInfo[] } | { t: "libraries" });
export type Reply = { id: number } & ({ t: "step"; what: string } | { t: "done"; result: BuildResult } | { t: "libraries"; list: LibraryInfo[] } | { t: "failed"; message: string });
