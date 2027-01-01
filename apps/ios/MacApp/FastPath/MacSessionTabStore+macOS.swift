#if os(macOS)
import Foundation
import PocketAgentCore

@MainActor
extension MacSessionTabStore {
    func refreshMatchingNotesTabsAfterQuickCapture(
        event: MacQuickCaptureCommittedEvent,
        profile: ServerProfile,
        isOnline: Bool,
        noteEditorStore: NativeNoteEditorStore
    ) async {
        for store in allNotesStores {
            guard let vault = store.activeVault,
                  MacNotesPolicy.shouldRefreshAfterQuickCapture(
                      committedProfileID: event.profileID,
                      committedHostID: event.hostID,
                      committedVaultID: event.vaultID,
                      destination: event.destination,
                      activeProfileID: profile.id,
                      activeVault: vault,
                      isLocked: state.isLocked
                  ) else {
                continue
            }
            let editingThisVault = noteEditorStore.isEditing
                && noteEditorStore.vaultID == vault.vaultID
                && noteEditorStore.hostID == vault.hostID
            let reopenPath = editingThisVault ? nil : store.activeDocument?.path
            await store.openVault(
                profile: profile,
                vaultID: vault.vaultID,
                vaultName: vault.name,
                hostID: vault.hostID,
                initialNotePath: reopenPath,
                isOnline: isOnline
            )
        }
    }
}
#endif
