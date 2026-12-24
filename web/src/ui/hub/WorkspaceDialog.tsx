// 工作空间管理：名称、描述、别名、停用。描述和别名供匹配使用。
import { useState } from 'react';
import { Icon } from '../icons/Icon';
import { Button, Dialog, GhostButton, IconButton, Switch, TextField } from '../kit';
import type { HubAction, Workspace } from './types';

function Editor({ ws, onSave, onCancel }: { ws: Workspace; onSave: (p: Partial<Workspace>) => void; onCancel: () => void }) {
  const [name, setName] = useState(ws.name);
  const [description, setDescription] = useState(ws.description);
  const [aliases, setAliases] = useState(ws.aliases.join('、'));
  return (
    <form
      className="cz-hub-ws__edit"
      onSubmit={(e) => {
        e.preventDefault();
        if (!name.trim()) return;
        onSave({ name: name.trim(), description: description.trim(), aliases: aliases.split(/[、,，\s]+/).filter(Boolean) });
      }}
    >
      <label>名称<TextField size="sm" value={name} invalid={!name.trim()} onChange={(e) => setName(e.target.value)} /></label>
      <label>描述<TextField size="sm" value={description} onChange={(e) => setDescription(e.target.value)} /></label>
      <label>别名<TextField size="sm" value={aliases} placeholder="用顿号隔开" onChange={(e) => setAliases(e.target.value)} /></label>
      <div className="cz-hub-ws__acts">
        <GhostButton onClick={onCancel}>取消</GhostButton>
        <Button size="sm" variant="primary" type="submit" disabled={!name.trim()}>保存</Button>
      </div>
    </form>
  );
}

export function WorkspaceDialog({ workspaces, onAction, onClose }: { workspaces: readonly Workspace[]; onAction?: (a: HubAction) => void; onClose: () => void }) {
  const [editing, setEditing] = useState<string | null>(null);
  const patch = (id: string, p: Partial<Workspace>) => onAction?.({ type: 'workspace', id, patch: p });
  return (
    <Dialog title="工作空间" size="lg" dismiss={editing ? 'form' : 'outside'} onClose={onClose}>
      <p className="cz-hub-ws__hint">直接发送时，靠描述和别名判断该交给哪个项目。停用的不参与匹配。</p>
      <ul className="cz-hub-ws">
        {workspaces.map((w) => (
          <li key={w.id} className={w.disabled ? 'is-off' : undefined}>
            <div className="cz-hub-ws__row">
              <div className="cz-hub-ws__text">
                <span className="cz-hub-ws__name">{w.name}<span>{w.lastUsed}</span></span>
                <span className="cz-hub-ws__desc">{w.description}</span>
                <span className="cz-hub-ws__path">{w.path}{w.aliases.length > 0 && ` · 也叫 ${w.aliases.join('、')}`}</span>
              </div>
              <IconButton aria-label={`编辑 ${w.name}`} size="sm" disabled={!onAction} onClick={() => setEditing(editing === w.id ? null : w.id)}><Icon name="pencil" size={13} /></IconButton>
              <Switch size="sm" aria-label={`启用 ${w.name}`} checked={!w.disabled} disabled={!onAction} onCheckedChange={(on) => patch(w.id, { disabled: !on })} />
            </div>
            {editing === w.id && <Editor ws={w} onCancel={() => setEditing(null)} onSave={(p) => { patch(w.id, p); setEditing(null); }} />}
          </li>
        ))}
      </ul>
    </Dialog>
  );
}
