import { collectSessionFiles } from '../src/providers/copilot/sessionFiles';

describe('collectSessionFiles', () => {
  it('collects markdown chips, URI objects, and edit tool inputs without duplicating files', () => {
    const files = collectSessionFiles([
      { response: [{ value: '[report.html](file:///C:/work/report.html?vscodeLinkType=markdown-preview)' }] },
      { kind: 'reference', reference: { scheme: 'file', path: '/C:/work/input.xlsx' } },
      { toolId: 'create_file', input: { rawInput: JSON.stringify({ filePath: 'C:\\work\\REPORT.html' }) } }
    ], 'C:/work');
    expect(files).toEqual([
      { path: 'C:/work/report.html', edited: true },
      { path: 'C:/work/input.xlsx', edited: false }
    ]);
  });

  it('extracts CLI tool arguments and patch filenames relative to the workspace', () => {
    expect(collectSessionFiles([
      { type: 'tool.execution_start', data: { toolName: 'edit_file', arguments: { path: 'src/app.ts' } } },
      { input: '*** Begin Patch\n*** Add File: docs/result.html\n+hello\n*** End Patch' }
    ], 'C:/work')).toEqual([
      { path: 'C:/work/docs/result.html', edited: true },
      { path: 'C:/work/src/app.ts', edited: true }
    ]);
  });

  it('ignores web links, remote schemes, malformed URIs, and unresolved relative paths', () => {
    expect(collectSessionFiles([
      '[web](https://example.com/a.html) [relative](a.ts)',
      { uri: 'command:run.exe' }, { uri: 'file:///%zz.html' }, null
    ], null)).toEqual([]);
  });

  it('keeps Unix paths case-sensitive and strips line anchors from chips', () => {
    expect(collectSessionFiles(['[a](src/A.ts#L3) [b](src/a.ts)'], '/work')).toEqual([
      { path: '/work/src/a.ts', edited: false },
      { path: '/work/src/A.ts', edited: false }
    ].sort((left, right) => left.path.localeCompare(right.path)));
  });

  it('handles extensionless attachments and incremental tool input patches', () => {
    expect(collectSessionFiles([
      { kind: 1, k: ['requests', 0, 'variableData', 'value'], v: { scheme: 'file', path: '/C:/work/Dockerfile' } },
      { kind: 1, k: ['requests', 0, 'response', 0, 'toolSpecificData', 'rawInput'], v: '{"filePath":"C:/work/result.html"}' },
      '[report](file:///C:/work/My Report.html?vscodeLinkType=markdown-preview)',
      { scheme: 'vscode-remote', path: '/remote/private.txt' }
    ], 'C:/work')).toEqual([
      { path: 'C:/work/Dockerfile', edited: false },
      { path: 'C:/work/My Report.html', edited: false },
      { path: 'C:/work/result.html', edited: false }
    ]);
  });

  it('does not turn example links inside edited file contents into chips', () => {
    expect(collectSessionFiles([
      { toolId: 'apply_patch', input: { rawInput: JSON.stringify({ input: '*** Begin Patch\n*** Add File: test/example.ts\n+const sample = "[fake](src/A.ts)";\n*** End Patch' }) } },
      { toolId: 'create_file', arguments: { filePath: 'C:/work/result.html', content: '[fake](src/B.ts)' } }
    ], 'C:/work')).toEqual([
      { path: 'C:/work/result.html', edited: true },
      { path: 'C:/work/test/example.ts', edited: true }
    ]);
  });
});