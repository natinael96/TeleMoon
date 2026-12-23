import { useCallback, useEffect, useRef, useState } from "react";
import { api, uploadFile, token } from "./api.js";
import { uploadLabel } from "./upload.js";
import VideoSegments from "./VideoSegments.jsx";
import { useTheme } from "./theme.js";
import FolderShareModal from "./FolderShareModal.jsx";
import ShareModal from "./ShareModal.jsx";
import AccountModal from "./AccountModal.jsx";
import ApiKeysModal from "./ApiKeysModal.jsx";
import HostCheckModal from "./HostCheckModal.jsx";
import {
  Crescent, MoonProgress, iconFor, UploadIcon, PlusIcon, SearchIcon,
  DownloadIcon, TrashIcon, EditIcon, XIcon, ChevR, ShareIcon,
  SyncIcon, RestoreIcon, MoveIcon, LayersIcon, SunIcon, MoonIcon, SendIcon, KeyIcon, ServerIcon,
} from "./icons.jsx";

const fmtBytes = (n) => {
  if (n === 0) return "0 B";
  const u = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(Math.floor(Math.log2(n) / 10), u.length - 1);
  return `${(n / 2 ** (10 * i)).toFixed(i ? 1 : 0)} ${u[i]}`;
};
const fmtDate = (t) =>
  new Date(t).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

function ActionModal({ modal, onClose, onConfirm }) {
  const [val, setVal] = useState(modal.node?.name || "");
  const [err, setErr] = useState("");
  const inputRef = useRef(null);

  useEffect(() => {
    inputRef.current?.focus();
    if (modal.type === "rename" && inputRef.current) inputRef.current.select();
  }, [modal.type]);

  const submit = async (e) => {
    e?.preventDefault();
    setErr("");
    if (modal.type !== "remove" && !val.trim()) return;
    const res = await onConfirm(val.trim());
    if (res) setErr(res);
  };

  const title = modal.type === "mkdir" ? "New folder" : modal.type === "rename" ? "Rename" : modal.forever ? "Delete for good" : "Move to trash";

  return (
    <div className="modal" onClick={onClose}>
      <div className="modal-card" style={{ maxWidth: 400, minHeight: 'auto' }} onClick={e => e.stopPropagation()}>
        <header>
          <span className="upname">{title}</span>
          <button type="button" className="ghost" onClick={onClose}><XIcon /></button>
        </header>
        <div className="modal-body" style={{ minHeight: 'auto', padding: "24px 20px", display: "block" }}>
          <form onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
            {modal.type === "remove" ? (
              <p style={{ margin: 0, fontSize: "0.95rem", lineHeight: 1.4 }}>
                {modal.forever ? <>Delete “{modal.node.name}” for good?</> : <>Move “{modal.node.name}” to the trash?</>}<br/>
                <span className="dim" style={{ fontSize: "0.85rem" }}>
                  {modal.forever ? "It is removed from the Telegram channel too. This cannot be undone." : "You can restore it for 30 days."}
                </span>
              </p>
            ) : (
              <input ref={inputRef} value={val} onChange={e => setVal(e.target.value)}
                placeholder={modal.type === "mkdir" ? "Folder name" : "Name"}
                style={{ padding: "10px 12px", borderRadius: "8px", border: "1px solid var(--line)", background: "var(--ink-2)", width: "100%", outline: "none", color: "var(--text)" }}
                onFocus={e => e.target.style.borderColor = "var(--moon-deep)"}
                onBlur={e => e.target.style.borderColor = "var(--line)"}
              />
            )}
            {err && <div style={{ color: "var(--danger)", fontSize: "0.85rem" }}>{err}</div>}
            <div style={{ display: "flex", gap: "8px", justifyContent: "flex-end", marginTop: "4px" }}>
              <button type="button" className="btn" onClick={onClose}>Cancel</button>
              <button type="submit" className={modal.type === "remove" ? "btn btn-danger" : "btn btn-moon"}>
                {modal.type !== "remove" ? "Confirm" : modal.forever ? "Delete for good" : "Move to trash"}
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}

function MoveModal({ modal, onClose, onConfirm }) {
  const [folders, setFolders] = useState([]);
  const [selected, setSelected] = useState("");
  const guest = modal.guest;
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");

  useEffect(() => {
    api.folderTree(guest ? modal.node.parent_id : undefined)
      .then((data) => {
        const valid = (data.folders || []).filter((f) => f.id !== modal.node.id);
        setFolders(valid);
        setSelected(guest ? valid.find((f) => f.id !== modal.node.parent_id)?.id || "" : modal.node.parent_id === "root" ? (valid[0]?.id || "root") : "root");
      })
      .catch((e) => setErr(e.message))
      .finally(() => setLoading(false));
  }, [modal.node]);

  const submit = async (e) => {
    e?.preventDefault();
    if (!selected) return;
    setErr("");
    const res = await onConfirm(selected);
    if (res) setErr(res);
  };

  return (
    <div className="modal" onClick={onClose}>
      <div className="modal-card" style={{ maxWidth: 420, minHeight: 'auto' }} onClick={(e) => e.stopPropagation()}>
        <header>
          <span className="upname">Move "{modal.node.name}"</span>
          <button type="button" className="ghost" onClick={onClose}><XIcon /></button>
        </header>
        <div className="modal-body" style={{ minHeight: 'auto', padding: "24px 20px", display: "block" }}>
          {loading ? (
            <p className="dim">Loading folders…</p>
          ) : (
            <form onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
              <label style={{ fontSize: "0.85rem", color: "var(--muted)" }}>Select destination folder:</label>
              <select
                value={selected}
                onChange={(e) => setSelected(e.target.value)}
                style={{
                  padding: "10px 12px",
                  borderRadius: "14px",
                  border: "1px solid var(--line)",
                  background: "var(--ink-2)",
                  color: "var(--text)",
                  outline: "none",
                  fontSize: "0.95rem"
                }}
              >
                {guest ? !selected && <option value="">No other folder here</option> : <option value="root">Home</option>}
                {folders.filter((f) => f.id !== "root").map((f) => (
                  <option key={f.id} value={f.id} disabled={f.id === modal.node.parent_id}>
                    {f.name} {f.id === modal.node.parent_id ? "(current)" : ""}
                  </option>
                ))}
              </select>
              {err && <div style={{ color: "var(--danger)", fontSize: "0.85rem" }}>{err}</div>}
              <div style={{ display: "flex", gap: "8px", justifyContent: "flex-end", marginTop: "4px" }}>
                <button type="button" className="btn" onClick={onClose}>Cancel</button>
                <button type="submit" className="btn btn-moon" disabled={!selected || selected === modal.node.parent_id}>
                  Move
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}

const PLACES = [["root", "Home"], ["shared", "Shared with me"], ["trash", "Trash"]];
const OWNER = { role: "owner", sharedRoot: false };

export default function Drive({ user, onLogout, onStorage, onOpenDrop }) {
  const { theme, toggleTheme } = useTheme();
  const [stack, setStack] = useState([{ id: "root", name: "Home" }]);
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [q, setQ] = useState("");
  const [searching, setSearching] = useState(false);
  const [organizing, setOrganizing] = useState(false);
  const [toastMessage, setToastMessage] = useState("");
  const [trackedIds, setTrackedIds] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem("telemoon_tracked_ids") || "[]");
    } catch (_) {
      return [];
    }
  });

  const toggleTrack = (id, name) => {
    setTrackedIds((prev) => {
      const isTracked = prev.includes(id);
      const next = isTracked ? prev.filter((x) => x !== id) : [...prev, id];
      try {
        localStorage.setItem("telemoon_tracked_ids", JSON.stringify(next));
      } catch (_) {}
      setToastMessage(
        isTracked
          ? `Untracked "${name || 'item'}" (excluded from sync)`
          : `✓ Now tracking "${name || 'item'}" for sync`
      );
      return next;
    });
  };
  const [uploads, setUploads] = useState([]); // {key,name,pct,part,parts,status,handle}
  const [preview, setPreview] = useState(null);
  const [segment, setSegment] = useState(null); // playable part shown instead of the whole video
  const [downloadingId, setDownloadingId] = useState(null);
  const [status, setStatus] = useState(null);
  const [dragOver, setDragOver] = useState(false);
  const fileInput = useRef(null);
  const folderInput = useRef(null);
  const queue = useRef(Promise.resolve());
  const cwd = stack[stack.length - 1];
  const place = ["shared", "trash"].includes(stack[0].id) ? stack[0].id : "root";
  const listing = cwd.id === place && place !== "root"; // the list of shared things or the trash, not a real folder
  const [access, setAccess] = useState(OWNER); // what this person may do in the open folder
  const mine = place === "root";
  const canEdit = !listing && access.role !== "viewer";

  const refresh = useCallback(async () => {
    setLoading(true); setError("");
    try {
      if (q.trim()) {
        const { results } = await api.search(q.trim());
        setItems(results); setSearching(true);
      } else {
        let rows;
        let rights = OWNER;
        if (cwd.id === "shared") rows = (await api.shared()).shared;
        else if (cwd.id === "trash") rows = (await api.trash()).trash.filter((n) => !n.inside);
        else {
          const d = await api.children(cwd.id);
          rows = d.children;
          rights = { role: d.role || "owner", sharedRoot: d.sharedRoot };
        }
        setItems(rows); setAccess(rights); setSearching(false);
      }
    } catch (e) { setError(e.message); }
    finally { setLoading(false); }
  }, [cwd.id, q]);

  useEffect(() => { refresh(); }, [refresh]);
  useEffect(() => {
    api.status().then(setStatus).catch(() => {});
    const t = setInterval(() => api.status().then(setStatus).catch(() => {}), 30000);
    return () => clearInterval(t);
  }, []);

  // Real-time server-sent events for Telegram posts and drive updates
  useEffect(() => {
    const tkn = token.get();
    if (!tkn) return;
    let es;
    try {
      es = new EventSource(`/api/sync/events?t=${encodeURIComponent(tkn)}`);
      es.addEventListener("change", () => {
        refresh();
      });
    } catch (_) {}
    return () => {
      es?.close();
    };
  }, [refresh]);

  async function open(node) {
    if (cwd.id === "trash" && !searching) return;
    if (node.type === "folder") {
      try {
        const { breadcrumb, role } = await api.children(node.id);
        setQ("");
        setStack(role && role !== "owner" ? [{ id: "shared", name: "Shared with me" }, ...breadcrumb] : breadcrumb);
      } catch (e) { setToastMessage(e.message); }
    } else { setSegment(null); setPreview(node); }
  }

  const folderCache = useRef({});

  function enqueue(items, emptyFolders = []) {
    if (!canEdit) return setToastMessage("You can only look here. Open a folder of your own to upload.");
    const parentId = cwd.id;
    
    // Process empty folders first
    if (emptyFolders.length > 0) {
      queue.current = queue.current.then(async () => {
        for (let relativePath of emptyFolders) {
          relativePath = relativePath.replace(/\\/g, '/');
          const parts = relativePath.split('/').filter(Boolean);
          let currentId = parentId;
          for (const part of parts) {
            const cacheKey = `${currentId}/${part}`;
            if (folderCache.current[cacheKey]) {
              currentId = folderCache.current[cacheKey];
            } else {
              const res = await api.children(currentId);
              let found = res.children.find(c => c.type === 'folder' && c.name === part);
              if (!found) found = await api.mkdir(currentId, part);
              folderCache.current[cacheKey] = found.id;
              currentId = found.id;
            }
          }
        }
        refresh();
      });
    }

    for (const item of items) {
      const file = item.file || item;
      const key = `${Date.now()}_${file.name}_${Math.random()}`;
      const handle = {};
      setUploads((u) => [...u, { key, name: file.name, pct: 0, status: "queued", handle }]);
      queue.current = queue.current.then(async () => {
        if (handle.cancelled) return;
        setUploads((u) => u.map((x) => (x.key === key ? { ...x, status: "up" } : x)));
        try {
          let targetFolderId = parentId;
          let relativePath = item.path || file.webkitRelativePath;
          if (relativePath) {
            relativePath = relativePath.replace(/\\/g, '/');
            const parts = relativePath.split('/').filter(Boolean);
            parts.pop(); // remove the filename itself
            let currentId = parentId;
            for (const part of parts) {
              const cacheKey = `${currentId}/${part}`;
              if (folderCache.current[cacheKey]) {
                currentId = folderCache.current[cacheKey];
              } else {
                const res = await api.children(currentId);
                let found = res.children.find(c => c.type === 'folder' && c.name === part);
                if (!found) found = await api.mkdir(currentId, part);
                folderCache.current[cacheKey] = found.id;
                currentId = found.id;
              }
            }
            targetFolderId = currentId;
          }
          await uploadFile(file, targetFolderId, (p) => {
            setUploads((u) => u.map((x) => x.key === key
              ? { ...x, ...p, pct: p.total ? (100 * p.loaded) / p.total : 100 } : x));
          }, handle);
          setUploads((u) => u.map((x) => (x.key === key ? { ...x, pct: 100, status: "done" } : x)));
          refresh();
          setTimeout(() => setUploads((u) => u.filter((x) => x.key !== key)), 5000);
        } catch (e) {
          setUploads((u) => u.map((x) => x.key === key
            ? { ...x, status: e.cancelled ? "cancelled" : "error", err: e.message } : x));
        }
      });
    }
  }

  const cancelUpload = (item) => {
    item.handle.cancelled = true;
    item.handle.xhr?.abort();
    setUploads((u) => u.filter((x) => x.key !== item.key));
  };

  const [modal, setModal] = useState(null);

  function mkdir() { setModal({ type: "mkdir" }); }
  function rename(node) { setModal({ type: "rename", node }); }
  function remove(node, forever = false) { setModal({ type: "remove", node, forever }); }
  function go(id, name) { setQ(""); setStack([{ id, name }]); }
  async function quietly(step, done) {
    try { await step(); setToastMessage(done); refresh(); } catch (e) { setToastMessage(e.message); }
  }

  async function handleAutoOrganize() {
    setOrganizing(true);
    try {
      const res = await api.autoOrganize(cwd.id);
      setToastMessage(
        res.organized > 0
          ? `✓ Organized ${res.organized} file(s) into folders (${res.categories?.join(", ")})!`
          : "No files found to organize."
      );
      refresh();
    } catch (e) {
      setToastMessage(`Organize failed: ${e.message}`);
    } finally {
      setOrganizing(false);
    }
  }

  const handleDownload = async (e, node) => {
    e?.stopPropagation?.();
    if (!node || downloadingId) return;
    setDownloadingId(node.id);
    const isFolder = node.type === "folder";
    const filename = isFolder ? `${node.name}.zip` : node.name;
    const url = isFolder ? api.folderZipUrl(node.id) : api.fileUrl(node.id, true);

    try {
      setToastMessage(`Downloading "${filename}"…`);
      const blob = await api.downloadBlob(url);
      const blobUrl = window.URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.style.display = "none";
      link.href = blobUrl;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setTimeout(() => window.URL.revokeObjectURL(blobUrl), 15000);
      setToastMessage(`✓ Finished downloading "${filename}"`);
    } catch (err) {
      setToastMessage(`Download failed: ${err.message}`);
    } finally {
      setDownloadingId(null);
    }
  };

  /* OS file drop vs internal row drag */
  const isOsDrag = (e) => [...(e.dataTransfer?.types || [])].some(t => t.toLowerCase() === "files");
  async function onDrop(e) {
    e.preventDefault(); setDragOver(false);
    if (!isOsDrag(e)) return;
    
    // Fallback if items not supported
    if (!e.dataTransfer.items) return enqueue([...e.dataTransfer.files]);
    
    const items = [...e.dataTransfer.items].filter(i => i.kind === "file");
    const filesToUpload = [];
    const emptyFolders = [];

    const readEntry = async (entry, path = "") => {
      if (entry.isFile) {
        const file = await new Promise((res, rej) => entry.file(res, rej));
        filesToUpload.push({ file, path: path + file.name });
      } else if (entry.isDirectory) {
        const reader = entry.createReader();
        let entries = [];
        let hasMore = true;
        while (hasMore) {
          const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
          if (batch.length === 0) hasMore = false;
          else entries.push(...batch);
        }
        if (entries.length === 0) {
          emptyFolders.push(path + entry.name);
        } else {
          for (const e of entries) await readEntry(e, path + entry.name + "/");
        }
      }
    };

    try {
      for (const item of items) {
        const entry = item.webkitGetAsEntry ? item.webkitGetAsEntry() : null;
        if (entry) await readEntry(entry);
        else filesToUpload.push({ file: item.getAsFile(), path: "" });
      }
      enqueue(filesToUpload, emptyFolders);
    } catch (err) {
      setToastMessage("Error reading dropped folder: " + err.message);
    }
  }
  async function dropOnFolder(e, folder) {
    e.preventDefault(); e.stopPropagation();
    const id = e.dataTransfer.getData("application/x-telemoon-node");
    if (!id || id === folder.id) return;
    try { await api.move(id, folder.id); refresh(); } catch (ex) { setToastMessage(`Move failed: ${ex.message}`); }
  }

  const previewable = (n) =>
    /^image\/|^video\/|^audio\/|^application\/pdf$/.test(n.mime || "");

  return (
    <div className="app"
      onDragOver={(e) => { if (isOsDrag(e) && canEdit) { e.preventDefault(); setDragOver(true); } }}
      onDragLeave={(e) => { if (e.target === e.currentTarget) setDragOver(false); }}
      onDrop={onDrop}>

      <header className="topbar">
        <div className="brand"><Crescent /><span>TeleMoon</span></div>
        <div className="searchbox">
          <SearchIcon />
          <input placeholder="Search the drive" value={q}
            onChange={(e) => setQ(e.target.value)} aria-label="Search" />
          {q && <button className="ghost" onClick={() => setQ("")} aria-label="Clear search"><XIcon /></button>}
        </div>
        <div className="top-actions">
          <button className="btn" onClick={() => setModal({ type: "api-keys" })} title="Manage API keys for external uploads">
            <KeyIcon /> API Keys
          </button>
          <button className="btn" disabled={!mine} onClick={() => setModal({ type: "folder-share", node: cwd })} title="Create or manage drop upload link to receive files">
            <SendIcon /> Upload Link
          </button>
          <button className="btn" disabled={!canEdit} onClick={mkdir}><PlusIcon /> New folder</button>
          <button className="btn" disabled={!canEdit} onClick={() => folderInput.current.click()}>
            <UploadIcon /> Folder
          </button>
          <input ref={folderInput} type="file" multiple webkitdirectory="true" hidden
            onChange={(e) => { enqueue([...e.target.files]); e.target.value = ""; }} />
          <button className="btn btn-moon" disabled={!canEdit} onClick={() => fileInput.current.click()}>
            <UploadIcon /> File
          </button>
          <input ref={fileInput} type="file" multiple hidden
            onChange={(e) => { enqueue([...e.target.files]); e.target.value = ""; }} />
          <button
            className="ghost theme-toggle"
            title={theme === "light" ? "Switch to Blue-Black Dark Mode" : "Switch to Creamy Light Mode"}
            onClick={toggleTheme}
            aria-label="Toggle theme"
          >
            {theme === "light" ? <MoonIcon /> : <SunIcon />}
          </button>
          <button className="ghost user" title={`@${user.handle}: account, activity, sign out`} onClick={() => setModal({ type: "account" })}>
            <span className="avatar">{user.handle?.[0]?.toUpperCase() || "@"}</span>
          </button>
        </div>
      </header>

      <nav className="tabs places" aria-label="Places">
        {PLACES.map(([id, name]) => (
          <button key={id} className={place === id && !searching ? "on" : ""} aria-current={place === id && !searching ? "page" : undefined} onClick={() => go(id, name)}>{name}</button>
        ))}
      </nav>

      <nav className="crumbs" aria-label="Breadcrumb">
        {searching ? (
          <span className="crumb on">Search: “{q}”</span>
        ) : stack.map((c, i) => (
          <span key={c.id} className="crumb-wrap">
            {i > 0 && <ChevR />}
            <button className={`crumb ${i === stack.length - 1 ? "on" : ""}`}
              onDragOver={(e) => { if (!isOsDrag(e) && i !== stack.length - 1) e.preventDefault(); }}
              onDrop={async (e) => {
                e.preventDefault(); e.stopPropagation();
                const id = e.dataTransfer.getData("application/x-telemoon-node");
                if (!id || id === c.id) return;
                try { await api.move(id, c.id); refresh(); } catch (ex) { setToastMessage(`Move failed: ${ex.message}`); }
              }}
              onClick={() => setStack(stack.slice(0, i + 1))}>{c.name}</button>
          </span>
        ))}
        {!searching && !mine && !listing && <span className="dim mono" style={{ marginLeft: "auto" }}>{access.role === "editor" ? "you can edit" : "view only"}</span>}
        {!searching && mine && (
          <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 10 }}>
            <button
              className="ghost"
              style={{
                fontSize: "0.84rem",
                color: trackedIds.includes(cwd.id) ? "var(--moon)" : "var(--muted)",
                display: "flex",
                alignItems: "center",
                gap: 6,
                padding: "4px 12px",
                borderRadius: "999px",
                border: `1px solid ${trackedIds.includes(cwd.id) ? "var(--moon-deep)" : "var(--line)"}`,
                background: trackedIds.includes(cwd.id) ? "var(--panel-2)" : "transparent",
                fontWeight: trackedIds.includes(cwd.id) ? 600 : 400
              }}
              onClick={() => toggleTrack(cwd.id, cwd.name)}
              title={trackedIds.includes(cwd.id) ? "This folder is tracked for sync (click to untrack)" : "Track this folder for sync"}
            >
              <SyncIcon style={{ width: 14, height: 14 }} />
              {trackedIds.includes(cwd.id) ? "✓ Tracked for sync" : "+ Track this folder"}
            </button>
            {items.some((i) => i.type === "file") && (
              <button
                className="ghost"
                style={{ fontSize: "0.85rem", color: "var(--moon)", display: "flex", alignItems: "center", gap: 6 }}
                onClick={handleAutoOrganize}
                disabled={organizing}
                title="Sort all files in this folder into categorized subfolders (Documents, Images, Videos, Audio, Archives, Code)"
              >
                <LayersIcon /> {organizing ? "Organizing…" : "Organize by type"}
              </button>
            )}
          </div>
        )}
      </nav>

      {toastMessage && (
        <div className="toast-banner">
          <span>{toastMessage}</span>
          <button className="ghost" onClick={() => setToastMessage("")}><XIcon /></button>
        </div>
      )}

      <main className="content">
        {loading && <div className="empty">Reading the sky…</div>}
        {!loading && error && <div className="empty err">{error}</div>}
        {!loading && !error && items.length === 0 && (
          <div className="empty">
            {searching ? "Nothing matches." : cwd.id === "shared" ? "Nobody has shared anything with you yet." : cwd.id === "trash" ? "The trash is empty." : !canEdit ? "This folder is empty." : "This folder is empty — drop files anywhere to upload."}
          </div>
        )}

        {!loading && !error && items.length > 0 && (
          <div className="cards">
            {items.map((n) => {
              const Icon = iconFor(n);
              return (
                <div key={n.id} className="card node" tabIndex={0} role="button"
                  draggable={searching || canEdit}
                  onDragStart={(e) => e.dataTransfer.setData("application/x-telemoon-node", n.id)}
                  onDragOver={(e) => { if (n.type === "folder" && !isOsDrag(e)) e.preventDefault(); }}
                  onDrop={(e) => n.type === "folder" && dropOnFolder(e, n)}
                  onClick={() => open(n)}
                  onKeyDown={(e) => e.key === "Enter" && open(n)}>
                  <div className="card-ico">
                    {n.type === "file" && cwd.id !== "trash" && n.mime?.startsWith("image/") && n.size < 5 * 1024 * 1024 ? (
                      <img src={api.fileUrl(n.id)} alt={n.name} loading="lazy" style={{ width: '100%', height: '100%', objectFit: 'cover', borderRadius: '4px' }} />
                    ) : (
                      <Icon className={n.type === "folder" ? "c-moon" : "c-mut"} />
                    )}
                  </div>
                  <div className="card-name" title={n.name}>{n.name}</div>
                  <div className="card-meta mono dim" style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                    <span>{n.type === "file" ? `${fmtBytes(n.size)} · ` : ""}{n.owner ? `@${n.owner} · ${n.role === "editor" ? "can edit" : "view"}` : fmtDate(n.deleted_at || n.updated_at)}</span>
                    {trackedIds.includes(n.id) && <span className="badge-tracked">TRACKED</span>}
                  </div>
                  <div className="card-acts" onClick={(e) => e.stopPropagation()} onDragStart={(e) => e.stopPropagation()}>
                    {cwd.id === "trash" && !searching ? (
                      <>
                        <button className="ghost" onClick={() => quietly(() => api.restore(n.id), `Restored “${n.name}”`)} title="Restore"><RestoreIcon /></button>
                        <button className="ghost danger" onClick={() => remove(n, true)} title="Delete for good"><TrashIcon /></button>
                      </>
                    ) : (
                      <>
                        {(mine || searching) && (
                          <>
                            <button
                              className="ghost"
                              style={{ color: trackedIds.includes(n.id) ? "var(--moon)" : undefined }}
                              onClick={() => toggleTrack(n.id, n.name)}
                              title={trackedIds.includes(n.id) ? "Tracked for sync (click to untrack)" : "Track for sync"}
                            >
                              <SyncIcon />
                            </button>
                            <button className="ghost" onClick={() => setModal({ type: "share", node: n })} title="Share"><ShareIcon /></button>
                          </>
                        )}
                        {(canEdit || searching) && (
                          <button className="ghost" onClick={() => setModal({ type: "move", node: n, guest: !mine && !searching })} title="Move to folder"><MoveIcon /></button>
                        )}
                        <button
                          type="button"
                          className="ghost"
                          title={downloadingId === n.id ? "Downloading…" : "Download"}
                          disabled={downloadingId === n.id}
                          onClick={(e) => handleDownload(e, n)}
                        >
                          <DownloadIcon className={downloadingId === n.id ? "spin" : ""} />
                        </button>
                        {(canEdit || searching) && (
                          <>
                            <button className="ghost" onClick={() => rename(n)} title="Rename"><EditIcon /></button>
                            <button className="ghost danger" onClick={() => remove(n)} title="Move to trash"><TrashIcon /></button>
                          </>
                        )}
                        {cwd.id === "shared" && !searching && (
                          <button className="ghost" onClick={() => quietly(() => api.leaveShared(n.id), `“${n.name}” is off your list`)} title="Remove from my list"><XIcon /></button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </main>

      <footer className="statusbar">
        {status?.telegram === "connected" || ((status?.mode || status?.clientConnected) && user?.channel_id) ? (
          <>
            <span className="dot ok" />
            Linked to <b>{status?.channel || user?.channel_id}</b> · parts of {fmtBytes(status?.chunkBytes || 0)}
          </>
        ) : (
          <>
            <span className="dot off" />
            Storage offline{status?.error ? ` — ${status.error}` : ""}
          </>
        )}
        {status?.keepAlive?.enabled && (
          <span
            className="dim mono"
            title={`Keep-alive auto-pinger: ${status.keepAlive.targetUrl || "listening for public URL"} (every ${status.keepAlive.intervalMin}m, ${status.keepAlive.pingCount} pings sent)`}
            style={{ marginLeft: 10, fontSize: "0.82em", display: "inline-flex", alignItems: "center", gap: 5, cursor: "default" }}
          >
            <span style={{ width: 6, height: 6, borderRadius: "50%", background: status.keepAlive.lastStatus === 200 || !status.keepAlive.lastStatus ? "#10b981" : "#f59e0b", display: "inline-block" }} />
            keep-alive
          </span>
        )}
        {user?.is_admin && (
          <button className="ghost" style={{ marginLeft: 8 }} onClick={() => setModal({ type: "host-check" })} title="Check host ffmpeg, RAM, and disk status">
            <ServerIcon /> Host check
          </button>
        )}
        <button className="ghost storage-link" onClick={onStorage}>Storage…</button>
      </footer>

      {uploads.length > 0 && (
        <aside className="uppanel" aria-label="Uploads">
          <h3>Uploads</h3>
          {uploads.map((u) => (
            <div key={u.key} className={`uprow ${u.status}`}>
              <MoonProgress pct={u.pct} />
              <div className="upmeta">
                <span className="upname" title={u.name}>{u.name}</span>
                <span className="mono dim">
                  {uploadLabel(u)}
                </span>
              </div>
              {u.status !== "done" && (
                <button className="ghost" onClick={() => cancelUpload(u)} title="Cancel"><XIcon /></button>
              )}
            </div>
          ))}
        </aside>
      )}

      {modal && modal.type === "api-keys" ? (
        <ApiKeysModal onClose={() => setModal(null)} />
      ) : modal && modal.type === "host-check" ? (
        <HostCheckModal onClose={() => setModal(null)} />
      ) : modal && modal.type === "folder-share" ? (
        <FolderShareModal folder={modal.node} onOpenDrop={onOpenDrop} onClose={() => setModal(null)} />
      ) : modal && modal.type === "share" ? (
        <ShareModal node={modal.node} onUploadLink={() => setModal({ type: "folder-share", node: modal.node })} onClose={() => setModal(null)} />
      ) : modal && modal.type === "account" ? (
        <AccountModal user={user} onLogout={onLogout} onClose={() => setModal(null)} />
      ) : modal && modal.type === "move" ? (
        <MoveModal
          modal={modal}
          onClose={() => setModal(null)}
          onConfirm={async (targetId) => {
            try {
              await api.move(modal.node.id, targetId);
              refresh();
              setModal(null);
            } catch (e) {
              return e.message;
            }
          }}
        />
      ) : modal ? (
        <ActionModal 
          modal={modal}
          onClose={() => setModal(null)}
          onConfirm={async (val) => {
            try {
              if (modal.type === "mkdir") await api.mkdir(cwd.id, val);
              if (modal.type === "rename") await api.rename(modal.node.id, val);
              if (modal.type === "remove") await (modal.forever ? api.deleteForever(modal.node.id) : api.del(modal.node.id));
              refresh();
              setModal(null);
            } catch (e) {
              return e.message;
            }
          }}
        />
      ) : null}

      {preview && (
        <div className="modal" onClick={() => setPreview(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <header>
              <span className="upname">{preview.name}</span>
              <div>
                <button
                  type="button"
                  className="btn"
                  disabled={downloadingId === preview.id}
                  onClick={(e) => handleDownload(e, preview)}
                >
                  <DownloadIcon className={downloadingId === preview.id ? "spin" : ""} />{" "}
                  {downloadingId === preview.id ? "Downloading…" : "Download"}
                </button>
                <button className="ghost" onClick={() => setPreview(null)} aria-label="Close"><XIcon /></button>
              </div>
            </header>
            <div className="modal-body">
              {preview.mime?.startsWith("image/") && (
                <img src={api.fileUrl(preview.id)} alt={preview.name} />
              )}
              {(segment || preview.mime?.startsWith("video/")) && (
                <video src={api.fileUrl(segment || preview.id)} controls autoPlay />
              )}
              {preview.mime?.startsWith("audio/") && (
                <audio src={api.fileUrl(preview.id)} controls autoPlay />
              )}
              {preview.mime === "application/pdf" && (
                <iframe src={api.fileUrl(preview.id)} title={preview.name} />
              )}
              {!segment && !previewable(preview) && (
                <p className="dim center">
                  No inline preview for this type · {fmtBytes(preview.size)}
                </p>
              )}
            </div>
            <VideoSegments key={preview.id} fileId={preview.id} playing={segment} onPlay={setSegment} />
          </div>
        </div>
      )}

      {dragOver && (
        <div className="dropveil"><Crescent /><p>Release to upload into “{cwd.name}”</p></div>
      )}
    </div>
  );
}
