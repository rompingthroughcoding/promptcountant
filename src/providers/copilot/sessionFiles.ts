// Copilot session: 7e25c4ae-739a-48bc-87a6-00d5131a0d97; title: Show edited files on session click
import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import { fileURLToPath } from 'url';
import { isMainThread, parentPort, Worker, workerData } from 'worker_threads';
import { resolveSessionFilePath } from './chatSessionsParser';

export interface SessionFile {
  path: string;
  edited: boolean;
}

export function collectSessionFiles(values: unknown[], workspacePath: string | null): SessionFile[] {
  const files = new Map<string, SessionFile>();
  const add = (value: string, edited: boolean): void => {
    let filePath = value.trim();
    if (!filePath || /[\r\n\0]/.test(filePath)) return;
    try {
      if (/^file:/i.test(filePath)) {
        const uri = new URL(filePath);
        uri.search = '';
        uri.hash = '';
        filePath = fileURLToPath(uri);
      } else if (/^[a-z][a-z\d+.-]*:/i.test(filePath) && !/^[a-z]:[\\/]/i.test(filePath)) {
        return;
      }
    } catch { return; }
    const windowsPath = /^[a-z]:[\\/]|^\\\\/i.test(filePath);
    const paths = windowsPath || (workspacePath && /^[a-z]:[\\/]/i.test(workspacePath)) ? path.win32 : path.posix;
    if (!paths.isAbsolute(filePath)) {
      if (!workspacePath) return;
      filePath = paths.resolve(workspacePath, filePath);
    }
    filePath = paths.normalize(filePath).replace(/\\/g, '/');
    const key = windowsPath || paths === path.win32 ? filePath.toLowerCase() : filePath;
    const previous = files.get(key);
    files.set(key, { path: previous?.path ?? filePath, edited: edited || previous?.edited === true });
  };
  const visit = (value: unknown, edited = false, field = ''): void => {
    if (typeof value === 'string') {
      if (/^(?:rawInput|arguments)$/i.test(field)) {
        try { visit(JSON.parse(value), edited); return; } catch { }
      }
      if (value.includes('*** Begin Patch')) {
        for (const match of value.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)) add(match[1], true);
        return;
      }
      if (edited && /^(?:content|contents|new_str|old_str|file_text|newText|oldText)$/i.test(field)) return;
      for (const match of value.matchAll(/\[[^\]\r\n]*\]\((file:\/\/\/[^\r\n)]+|(?:[a-z]:[\\/]|\/)[^\r\n)]*|[^\s():]+\.[a-z\d]+(?:#[^\s)]*)?)\)/gi)) {
        add(match[1].replace(/#L\d+(?:-L\d+)?$/, ''), edited);
      }
      if (/^file:/i.test(value) || /^(?:filePath|file_path|path|uri|resource|originalUri|modifiedUri|filename)$/i.test(field)) add(value, edited);
      return;
    }
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      value.forEach(item => visit(item, edited, field));
      return;
    }
    const record = value as Record<string, unknown>;
    if (typeof record.scheme === 'string' && record.scheme !== 'file') return;
    if (record.scheme === 'file' && typeof record.path === 'string') {
      add(`file://${typeof record.authority === 'string' ? record.authority : ''}${record.path}`, edited);
      return;
    }
    const tool = String(record.toolId ?? record.toolName ?? record.name ?? record.kind ?? '');
    const isEdit = edited || /^(?:edit|create)$|apply_patch|create_file|edit_file|replace.*(?:file|content|symbol)|str_replace|textEditGroup|notebookEdit|insert.*symbol/i.test(tool);
    for (const [key, child] of Object.entries(record)) {
      const field = key === 'v' && Array.isArray(record.k) ? String(record.k[record.k.length - 1]) : key;
      visit(child, isEdit, field);
    }
  };
  values.forEach(value => visit(value));
  return [...files.values()].sort((left, right) => Number(right.edited) - Number(left.edited) || left.path.localeCompare(right.path));
}

export function loadSessionFiles(filePath: string, workspacePath: string | null): Promise<SessionFile[]> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: { task: 'sessionFiles', filePath, workspacePath } });
    let received = false;
    worker.once('message', (files: SessionFile[]) => { received = true; resolve(files); });
    worker.once('error', reject);
    worker.once('exit', code => {
      if (!received) reject(new Error(`File scan exited without results (${code})`));
    });
  });
}

export async function loadSessionFileInventory(
  sessionId: string,
  chatSessionsPath: string,
  workspacePath: string | null,
  cliSessionIds: string | null
): Promise<SessionFile[]> {
  const additionalPaths = (cliSessionIds ?? '').split(',')
    .filter(id => /^[\w-]+$/.test(id) && id !== path.basename(chatSessionsPath))
    .map(id => path.join(path.dirname(chatSessionsPath), id, 'events.jsonl'));
  const sources = [...new Set([resolveSessionFilePath(chatSessionsPath, sessionId), ...additionalPaths])];
  const groups = await Promise.all(sources.map(source => loadSessionFiles(source, workspacePath)));
  const unique = new Map<string, SessionFile>();
  for (const file of groups.flat()) {
    const key = process.platform === 'win32' ? file.path.toLowerCase() : file.path;
    const previous = unique.get(key);
    unique.set(key, { ...file, edited: file.edited || previous?.edited === true });
  }
  return [...unique.values()].sort((left, right) => Number(right.edited) - Number(left.edited) || left.path.localeCompare(right.path));
}

async function scanSessionFiles(filePath: string, workspacePath: string | null): Promise<SessionFile[]> {
  if (filePath.endsWith('.json')) {
    return collectSessionFiles([JSON.parse(await fs.promises.readFile(filePath, 'utf8'))], workspacePath);
  }
  const files = new Map<string, SessionFile>();
  const lines = readline.createInterface({ input: fs.createReadStream(filePath, 'utf8'), crlfDelay: Infinity });
  for await (const line of lines) {
    let value: unknown;
    try { value = JSON.parse(line); } catch { continue; }
    for (const file of collectSessionFiles([value], workspacePath)) {
      const key = process.platform === 'win32' ? file.path.toLowerCase() : file.path;
      const previous = files.get(key);
      files.set(key, { ...file, edited: file.edited || previous?.edited === true });
    }
  }
  return [...files.values()].sort((left, right) => Number(right.edited) - Number(left.edited) || left.path.localeCompare(right.path));
}

if (!isMainThread && workerData?.task === 'sessionFiles') {
  scanSessionFiles(workerData.filePath, workerData.workspacePath)
    .then(files => parentPort?.postMessage(files))
    .catch(error => { throw error; });
}