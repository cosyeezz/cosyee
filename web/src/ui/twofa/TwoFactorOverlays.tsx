import {
  AddMethodMenu,
  ConfirmModal,
  CreateTagModal,
  DeleteGroupModal,
  EntryTagsModal,
  GroupNameModal,
  ManageMenu,
  MoveGroupModal,
  RowContextMenu,
  TagManagerModal,
} from './TwoFactorMenus';
import type { TwoFaDeleteGroupMode, TwoFaTagColor } from '../../core/twofa/types';
import type { TwoFactorState } from './useTwoFactorTab';

const SORT_STEP = 1024;
export function TwoFactorOverlays({ state }: { state: TwoFactorState }) {
  const {
    flashToast, store, dataRef, recursiveCounts, handleCopySetupCmd,
    handleAddPick, handleSyncNow, handleTogglePin, gearRef, addRef, closeDrawer, toast, setMode,
    currentGroupId, setCurrentGroupId, setSelectedTags, manageOpen, setManageOpen, addOpen, setAddOpen,
    ctxTarget, setCtxTarget, moveEntryTarget, setMoveEntryTarget, moveGroupTarget, setMoveGroupTarget,
    tagsEntryTarget, setTagsEntryTarget, deleteEntryTarget, setDeleteEntryTarget, deleteGroupTarget,
    setDeleteGroupTarget, createSubgroupParent, setCreateSubgroupParent, renameGroupTarget,
    setRenameGroupTarget, createTagOpen, setCreateTagOpen, tagManagerOpen, setTagManagerOpen,
  } = state;
  return (
    <>
      {toast && (
        <div className="cz-2fa-toast" role="status" aria-live="polite">
          {toast}
        </div>
      )}
      {/* 附属菜单与弹窗 */}
      <ManageMenu
        open={manageOpen}
        anchorRef={gearRef}
        sync={store.data.sync}
        syncing={store.syncing}
        onClose={() => setManageOpen(false)}
        onManageTags={() => setTagManagerOpen(true)}
        onSyncNow={() => void handleSyncNow()}
        onCopySetupCmd={() => void handleCopySetupCmd()}
      />

      <AddMethodMenu
        open={addOpen}
        anchorRef={addRef}
        onClose={() => setAddOpen(false)}
        onPick={handleAddPick}
      />

      <RowContextMenu
        target={ctxTarget}
        onClose={() => setCtxTarget(null)}
        onPinEntry={(entry) => void handleTogglePin(entry)}
        onEditEntry={(entry) => { closeDrawer(); setMode({ kind: 'edit', entry }); }}
        onMoveEntry={(entry) => setMoveEntryTarget(entry)}
        onTagsEntry={(entry) => setTagsEntryTarget(entry)}
        onDeleteEntry={(entry) => setDeleteEntryTarget(entry)}
        onRenameGroup={(group) => setRenameGroupTarget(group)}
        onNewSubgroup={(parent) => setCreateSubgroupParent({ parentId: parent.id })}
        onMoveGroup={(group) => setMoveGroupTarget(group)}
        onDeleteGroup={(group) => setDeleteGroupTarget(group)}
      />

      <MoveGroupModal
        open={!!moveEntryTarget}
        title={`移动「${moveEntryTarget?.issuer ?? ''}」到`}
        groups={store.data.groups}
        currentGroupId={moveEntryTarget?.groupId ?? null}
        onSelect={async (gid) => {
          if (!moveEntryTarget) return;
          // 排到目标分组末尾，和拖入保持一致
          const sibs = dataRef.current.entries.filter((e) => e.groupId === gid && e.id !== moveEntryTarget.id);
          const sort = sibs.length ? Math.max(...sibs.map((e) => e.sort)) + SORT_STEP : 0;
          await store.updateEntry(moveEntryTarget.id, { version: moveEntryTarget.version, groupId: gid, sort });
          flashToast('已移动');
        }}
        onClose={() => setMoveEntryTarget(null)}
      />

      <MoveGroupModal
        open={!!moveGroupTarget}
        title={`移动分组「${moveGroupTarget?.name ?? ''}」到`}
        groups={store.data.groups}
        currentGroupId={moveGroupTarget?.parentId ?? null}
        disabledGroupId={moveGroupTarget?.id ?? null}
        onSelect={async (pid) => {
          if (!moveGroupTarget) return;
          await store.updateGroup(moveGroupTarget.id, { version: moveGroupTarget.version, parentId: pid });
          flashToast('已移动分组');
        }}
        onClose={() => setMoveGroupTarget(null)}
      />

      <EntryTagsModal
        entry={tagsEntryTarget}
        tags={store.data.tags}
        onSave={async (entry, nextTagIds) => {
          await store.updateEntry(entry.id, { version: entry.version, tags: nextTagIds });
          flashToast('已更新标签');
        }}
        onCreateTag={(name, color) => store.createTag({ name, color })}
        onClose={() => setTagsEntryTarget(null)}
      />

      <ConfirmModal
        open={!!deleteEntryTarget}
        title="删除验证码"
        description={`确定删除「${deleteEntryTarget?.issuer || deleteEntryTarget?.account || ''}」吗？删除后将同步移除。`}
        onConfirm={async () => {
          if (!deleteEntryTarget) return;
          await store.deleteEntry(deleteEntryTarget.id, deleteEntryTarget.version);
          flashToast('已删除');
        }}
        onClose={() => setDeleteEntryTarget(null)}
      />

      <DeleteGroupModal
        group={deleteGroupTarget}
        entryCount={deleteGroupTarget ? (recursiveCounts.get(deleteGroupTarget.id) ?? 0) : 0}
        onConfirm={async (delMode: TwoFaDeleteGroupMode) => {
          if (!deleteGroupTarget) return;
          await store.deleteGroup(deleteGroupTarget.id, delMode, deleteGroupTarget.version);
          if (currentGroupId === deleteGroupTarget.id) setCurrentGroupId(deleteGroupTarget.parentId);
          flashToast(delMode === 'lift' ? '已删除分组，内容已移至上一级' : '已连同内容删除分组');
        }}
        onClose={() => setDeleteGroupTarget(null)}
      />

      <GroupNameModal
        open={!!createSubgroupParent}
        title={createSubgroupParent?.parentId ? '新建子分组' : '新建分组'}
        initialName=""
        submitLabel="创建"
        onSubmit={async (name) => {
          await store.createGroup({ name, parentId: createSubgroupParent?.parentId ?? null });
          flashToast('已创建分组');
        }}
        onClose={() => setCreateSubgroupParent(null)}
      />

      <GroupNameModal
        open={!!renameGroupTarget}
        title="重命名分组"
        initialName={renameGroupTarget?.name ?? ''}
        submitLabel="保存"
        onSubmit={async (name) => {
          if (!renameGroupTarget) return;
          await store.updateGroup(renameGroupTarget.id, { version: renameGroupTarget.version, name });
          flashToast('已重命名');
        }}
        onClose={() => setRenameGroupTarget(null)}
      />

      <CreateTagModal
        open={createTagOpen}
        onCreate={async (name: string, color: TwoFaTagColor) => {
          await store.createTag({ name, color });
          flashToast('已创建标签');
        }}
        onClose={() => setCreateTagOpen(false)}
      />

      <TagManagerModal
        open={tagManagerOpen}
        tags={store.data.tags}
        onCreate={async (name, color) => {
          await store.createTag({ name, color });
        }}
        onUpdate={async (tag, name, color) => {
          await store.updateTag(tag.id, { version: tag.version, name, color });
        }}
        onDelete={async (tag) => {
          await store.deleteTag(tag.id, tag.version);
          setSelectedTags((prev) => prev.filter((id) => id !== tag.id));
        }}
        onClose={() => setTagManagerOpen(false)}
      />
    </>
  );
}
