import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_MIGRATIONS_DIR } from './migrate.ts';

const MIGRATION_FILE_RE = /^(\d{4})_([a-z0-9_]+)\.sql$/;
const ALLOW_DIRECTIVE_RE = /--\s*migration-lint:allow-destructive(?:\s+(.*))?$/i;

export type MigrationLintRule =
  | 'filename-format'
  | 'duplicate-version'
  | 'non-sequential-version'
  | 'empty-allow-reason'
  | 'destructive-drop-table'
  | 'destructive-drop-column'
  | 'destructive-alter-column-type'
  | 'destructive-truncate';

export interface MigrationLintIssue {
  file: string;
  line: number;
  rule: MigrationLintRule;
  message: string;
}

export interface MigrationLintResult {
  ok: boolean;
  filesChecked: number;
  issues: MigrationLintIssue[];
}

/**
 * Replaces SQL comments (-- and /* ... *\/) and string literals ('...' and $tag$...$tag$)
 * with spaces while preserving newlines so character offsets map 1:1 to original line numbers.
 */
function maskSqlCommentsAndLiterals(sql: string): string {
  const out: string[] = [];
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    // Single-line comment
    if (ch === '-' && next === '-') {
      out.push(' ', ' ');
      i += 2;
      while (i < len && sql[i] !== '\n') {
        out.push(sql[i] === '\r' ? '\r' : ' ');
        i += 1;
      }
      continue;
    }

    // Block comment (PostgreSQL supports nested block comments)
    if (ch === '/' && next === '*') {
      let depth = 1;
      out.push(' ', ' ');
      i += 2;
      while (i < len && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth += 1;
          out.push(' ', ' ');
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth -= 1;
          out.push(' ', ' ');
          i += 2;
        } else {
          out.push(sql[i] === '\n' || sql[i] === '\r' ? sql[i]! : ' ');
          i += 1;
        }
      }
      continue;
    }

    // PostgreSQL escape string literal (E'...' / e'...') when not preceded by an identifier character
    if (
      (ch === 'E' || ch === 'e') &&
      next === "'" &&
      (i === 0 || !/[A-Za-z0-9_$]/.test(sql[i - 1]!))
    ) {
      out.push(' ', ' ');
      i += 2;
      while (i < len) {
        if (sql[i] === '\\' && i + 1 < len) {
          out.push(' ', sql[i + 1] === '\n' || sql[i + 1] === '\r' ? sql[i + 1]! : ' ');
          i += 2;
        } else if (sql[i] === "'" && sql[i + 1] === "'") {
          out.push(' ', ' ');
          i += 2;
        } else if (sql[i] === "'") {
          out.push(' ');
          i += 1;
          break;
        } else {
          out.push(sql[i] === '\n' || sql[i] === '\r' ? sql[i]! : ' ');
          i += 1;
        }
      }
      continue;
    }

    // Double-quoted identifier ("..."): preserve quotes so identifier regexes still match,
    // while masking inner characters so ', --, /*, $, or ; inside an identifier cannot confuse lexing.
    if (ch === '"') {
      out.push('"');
      i += 1;
      while (i < len) {
        if (sql[i] === '"' && sql[i + 1] === '"') {
          out.push('_', '_');
          i += 2;
        } else if (sql[i] === '"') {
          out.push('"');
          i += 1;
          break;
        } else {
          out.push(sql[i] === '\n' || sql[i] === '\r' ? sql[i]! : '_');
          i += 1;
        }
      }
      continue;
    }

    // Single-quoted string literal
    if (ch === "'") {
      out.push(' ');
      i += 1;
      while (i < len) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          out.push(' ', ' ');
          i += 2;
        } else if (sql[i] === "'") {
          out.push(' ');
          i += 1;
          break;
        } else {
          out.push(sql[i] === '\n' || sql[i] === '\r' ? sql[i]! : ' ');
          i += 1;
        }
      }
      continue;
    }

    // Dollar-quoted string literal ($tag$...$tag$)
    if (ch === '$') {
      const rest = sql.slice(i);
      const tagMatch = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(rest);
      if (tagMatch) {
        const tag = tagMatch[0];
        for (let k = 0; k < tag.length; k++) out.push(' ');
        i += tag.length;
        const closeIdx = sql.indexOf(tag, i);
        const end = closeIdx === -1 ? len : closeIdx + tag.length;
        while (i < end) {
          out.push(sql[i] === '\n' || sql[i] === '\r' ? sql[i]! : ' ');
          i += 1;
        }
        continue;
      }
    }

    out.push(ch);
    i += 1;
  }

  return out.join('');
}

function lineNumberAt(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === '\n') line += 1;
  }
  return line;
}

interface SqlStatement {
  text: string;
  startOffset: number;
  startLine: number;
  endLine: number;
}

function splitStatements(maskedSql: string): SqlStatement[] {
  const statements: SqlStatement[] = [];
  let start = 0;
  for (let i = 0; i <= maskedSql.length; i++) {
    if (i === maskedSql.length || maskedSql[i] === ';') {
      const slice = maskedSql.slice(start, i);
      const firstNonWs = slice.search(/\S/);
      if (firstNonWs !== -1) {
        const stmtStart = start + firstNonWs;
        const lastNonWs = slice.trimEnd().length;
        const stmtEnd = start + lastNonWs;
        statements.push({
          text: slice.slice(firstNonWs, lastNonWs),
          startOffset: stmtStart,
          startLine: lineNumberAt(maskedSql, stmtStart),
          endLine: lineNumberAt(maskedSql, Math.max(stmtStart, stmtEnd - 1)),
        });
      }
      start = i + 1;
    }
  }
  return statements;
}

/**
 * Checks whether a destructive clause on `matchLine` inside `stmt` is covered by a
 * `-- migration-lint:allow-destructive <reason>` comment either:
 *   - on `matchLine` itself,
 *   - in the contiguous comment/blank block immediately above `matchLine` (within the statement), or
 *   - in the contiguous comment/blank block immediately above the statement's `startLine`.
 */
function hasAllowDirective(
  allowedLines: ReadonlySet<number>,
  maskedLines: readonly string[],
  stmtStartLine: number,
  matchLine: number,
): boolean {
  if (allowedLines.has(matchLine)) return true;

  // Walk upward from matchLine - 1 through blank/comment-only lines (masked line is whitespace-only).
  // Stop BEFORE checking allowedLines if a line contains SQL tokens so an inline comment on an
  // earlier SQL line never leaks to a subsequent clause or statement.
  for (let ln = matchLine - 1; ln >= 1; ln--) {
    const maskedLine = maskedLines[ln - 1] ?? '';
    if (maskedLine.trim().length > 0) break;
    if (allowedLines.has(ln)) return true;
  }

  // Also walk upward from stmtStartLine - 1 for statement-level annotations.
  for (let ln = stmtStartLine - 1; ln >= 1; ln--) {
    const maskedLine = maskedLines[ln - 1] ?? '';
    if (maskedLine.trim().length > 0) break;
    if (allowedLines.has(ln)) return true;
  }

  return false;
}

const DESTRUCTIVE_CHECKS: readonly {
  rule: MigrationLintRule;
  pattern: RegExp;
  onlyInAlterTable?: boolean;
  describe: (match: string) => string;
}[] = [
  {
    rule: 'destructive-drop-table',
    pattern: /\bDROP\s+TABLE\b(?:\s+IF\s+EXISTS\b)?\s+(?!pg_temp\.)/gi,
    describe: () =>
      'DROP TABLE is destructive; use expand-then-contract or annotate with "-- migration-lint:allow-destructive <reason>"',
  },
  {
    rule: 'destructive-drop-column',
    pattern:
      /\bDROP\s+(?:COLUMN\b|(?!(?:NOT\s+NULL|CONSTRAINT|DEFAULT|IDENTITY|EXPRESSION)\b)(?:IF\s+EXISTS\s+)?(?:[a-z_][a-z0-9_$]*|"[^"]+"))/gi,
    onlyInAlterTable: true,
    describe: () =>
      'DROP COLUMN is destructive; use expand-then-contract or annotate with "-- migration-lint:allow-destructive <reason>"',
  },
  {
    rule: 'destructive-alter-column-type',
    pattern: /\bALTER\s+(?:COLUMN\s+)?(?!TABLE\b)(?:[a-z_][a-z0-9_$]*|"[^"]+")\s+(?:SET\s+DATA\s+)?TYPE\b/gi,
    onlyInAlterTable: true,
    describe: () =>
      'ALTER COLUMN ... TYPE rewrites/narrows column data; use expand-then-contract or annotate with "-- migration-lint:allow-destructive <reason>"',
  },
  {
    rule: 'destructive-truncate',
    pattern: /\bTRUNCATE\b(?:\s+TABLE\b)?\s+(?!pg_temp\.)/gi,
    describe: () =>
      'TRUNCATE is destructive; annotate with "-- migration-lint:allow-destructive <reason>" if truly intended',
  },
];

export function lintMigrationSql(filename: string, sql: string): MigrationLintIssue[] {
  const issues: MigrationLintIssue[] = [];
  const rawLines = sql.split('\n');
  const maskedSql = maskSqlCommentsAndLiterals(sql);
  const maskedLines = maskedSql.split('\n');

  const allowedLines = new Set<number>();
  for (let i = 0; i < rawLines.length; i++) {
    const lineNum = i + 1;
    const rawLine = rawLines[i]!;
    const directive = ALLOW_DIRECTIVE_RE.exec(rawLine);
    if (!directive) continue;
    const reason = (directive[1] ?? '').trim();
    if (!reason) {
      issues.push({
        file: filename,
        line: lineNum,
        rule: 'empty-allow-reason',
        message: 'migration-lint:allow-destructive must include a non-empty reason',
      });
    } else {
      allowedLines.add(lineNum);
    }
  }

  const statements = splitStatements(maskedSql);
  for (const stmt of statements) {
    const isAlterTable = /^\s*ALTER\s+TABLE\b/i.test(stmt.text);
    for (const check of DESTRUCTIVE_CHECKS) {
      if (check.onlyInAlterTable && !isAlterTable) continue;
      check.pattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = check.pattern.exec(stmt.text)) !== null) {
        const matchOffset = stmt.startOffset + match.index;
        const matchLine = lineNumberAt(maskedSql, matchOffset);
        if (!hasAllowDirective(allowedLines, maskedLines, stmt.startLine, matchLine)) {
          issues.push({
            file: filename,
            line: matchLine,
            rule: check.rule,
            message: check.describe(match[0]),
          });
        }
      }
    }
  }

  return issues;
}

export function lintMigrations(migrationsDir: string = DEFAULT_MIGRATIONS_DIR): MigrationLintResult {
  const issues: MigrationLintIssue[] = [];
  const entries = readdirSync(migrationsDir)
    .filter((name) => name.endsWith('.sql'))
    .sort();

  const seenVersions = new Set<string>();
  let expectedSeq = 1;

  for (const filename of entries) {
    const match = MIGRATION_FILE_RE.exec(filename);
    if (!match) {
      issues.push({
        file: filename,
        line: 1,
        rule: 'filename-format',
        message: `Invalid migration filename "${filename}": expected NNNN_description.sql (lowercase snake_case)`,
      });
      continue;
    }

    const version = match[1]!;
    const versionNum = Number(version);
    if (seenVersions.has(version)) {
      issues.push({
        file: filename,
        line: 1,
        rule: 'duplicate-version',
        message: `Duplicate migration version "${version}"`,
      });
    } else {
      seenVersions.add(version);
      if (versionNum !== expectedSeq) {
        issues.push({
          file: filename,
          line: 1,
          rule: 'non-sequential-version',
          message: `Expected migration version ${String(expectedSeq).padStart(4, '0')}, found ${version}`,
        });
      }
      expectedSeq = versionNum + 1;
    }

    const sql = readFileSync(join(migrationsDir, filename), 'utf8');
    issues.push(...lintMigrationSql(filename, sql));
  }

  return {
    ok: issues.length === 0,
    filesChecked: entries.length,
    issues,
  };
}
