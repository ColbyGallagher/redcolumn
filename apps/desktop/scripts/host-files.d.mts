export const BUNDLE_DIR: string;
export function copyMigrations(from: string, to: string): void;
export function bareImports(code: string, parse: (code: string) => unknown, allowed?: Set<string>): string[];
export function peImports(bytes: Buffer): string[];
export function checkNativeImports(dir: string): void;
