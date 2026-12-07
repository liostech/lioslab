/** An instance of one of the compiler's programs, as Emscripten makes them. */
export interface Tool {
  FS: {
    mkdirTree(path: string): void;
    writeFile(path: string, data: Uint8Array | string): void;
    readFile(path: string): Uint8Array;
  };
  callMain(args: string[]): number;
}

export type MakeTool = (options: {
  instantiateWasm(imports: WebAssembly.Imports, done: (i: WebAssembly.Instance, m: WebAssembly.Module) => void): object;
  print(line: string): void;
  printErr(line: string): void;
  thisProgram?: string;
}) => Promise<Tool>;

declare const make: MakeTool;
export default make;
