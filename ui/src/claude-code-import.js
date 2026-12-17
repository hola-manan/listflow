// Bringing in the user's Claude Code chats, offered once per user (docs/spec.md, section 3).
import { S, update, refreshApp, toast } from './state.js';

const api = () => window.claude;

let isImporting = false;

/**
 * Asks once: shows the question when Claude Code chats are waiting, and any sorting still under way.
 * Closing it without answering (Esc, X) asks again at the next start. A failure here never stops the app.
 */
export async function offerImport() {
  try {
    const offer = await api().getImportOffer();
    if (offer.progress?.total) S.importProgress = offer.progress;
    if (offer.status === 'new' && offer.chatCount > 0) {
      S.importOffer = offer;
      S.modal ??= 'import';
    }
    update();
  } catch (e) {
    console.error(e);
    toast(`Couldn't look for Claude Code chats: ${e.message}`);
  }
}

export async function importChats({ isSortingAll }) {
  if (isImporting) return;
  isImporting = true;
  try {
    const { imported } = await api().importClaudeCodeChats({ isSortingAll });
    S.importOffer = null;
    S.modal = null;
    await refreshApp();
    toast(`Imported ${imported} Claude Code chat${imported === 1 ? '' : 's'}.${isSortingAll ? ' Distilling their replies…' : ''}`, 'info');
  } catch (e) { toast(e.message); }
  finally { isImporting = false; }
}

export async function declineImport() {
  try {
    await api().declineImport();
    S.importOffer = null;
    S.modal = null;
    update();
  } catch (e) { toast(e.message); }
}
