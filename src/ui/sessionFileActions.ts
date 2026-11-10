// Copilot session: 7e25c4ae-739a-48bc-87a6-00d5131a0d97; title: Show edited files on session click
import * as vscode from 'vscode';
import { promises as fs } from 'fs';
import * as path from 'path';
import { SessionFile } from '../providers/copilot/sessionFiles';

export const PROMPTCOUNTANT_EXTENSION_ID = 'smaglio81.promptcountant';

export function buildChatDeepLink(sessionId: string, agentHost = false): string | null {
  if (!/^[\w-]+$/.test(sessionId)) return null;
  return `${vscode.env.uriScheme}://${PROMPTCOUNTANT_EXTENSION_ID}/openChat?sessionId=${encodeURIComponent(sessionId)}${agentHost ? '&kind=agent-host' : ''}`;
}

export function registerChatUriHandler(): vscode.Disposable {
  return vscode.window.registerUriHandler({
    async handleUri(uri: vscode.Uri): Promise<void> {
      if (
        uri.scheme !== vscode.env.uriScheme ||
        uri.authority !== PROMPTCOUNTANT_EXTENSION_ID ||
        uri.path !== '/openChat'
      ) return;

      const params = new URLSearchParams(uri.query);
      const sessionId = params.get('sessionId');
      const kind = params.get('kind');
      if (!sessionId || (kind !== null && kind !== 'agent-host')) {
        vscode.window.showErrorMessage('Promptcountant: invalid chat link.');
        return;
      }
      await openChatSession(sessionId, kind === 'agent-host');
    }
  });
}

export async function openChatSession(sessionId: string, agentHost = false): Promise<void> {
  if (!/^[\w-]+$/.test(sessionId)) {
    vscode.window.showErrorMessage('Promptcountant: invalid chat session ID.');
    return;
  }

  try {
    const encodedId = Buffer.from(sessionId, 'utf8').toString('base64url');
    const sessionUri = vscode.Uri.parse(agentHost
      ? `agent-host-copilotcli:/${sessionId}`
      : `vscode-chat-session://local/${encodedId}`);
    await vscode.commands.executeCommand('vscode.open', sessionUri);
  } catch (error) {
    vscode.window.showErrorMessage(`Promptcountant: could not open chat session - ${(error as Error).message}`);
  }
}

export async function openSessionFile(file: SessionFile): Promise<void> {
  try {
    if (!(await fs.stat(file.path)).isFile()) throw new Error('The path is not a file.');
    if (/\.(?:exe|com|bat|cmd|ps1|psm1|psd1|py|pyw|sh|vbs|vbe|js|jse|wsf|wsh|msi|scr|lnk|url|hta|reg|appref-ms|application)$/i.test(file.path)) {
      const choice = await vscode.window.showWarningMessage(
        `Opening ${path.basename(file.path)} with its default app may execute code.`,
        { modal: true }, 'Open'
      );
      if (choice !== 'Open') return;
    }
    if (!await vscode.env.openExternal(vscode.Uri.file(file.path))) {
      throw new Error('No default application could open this file.');
    }
  } catch (error) {
    vscode.window.showErrorMessage(`Promptcountant: could not open ${file.path} - ${(error as Error).message}`);
  }
}