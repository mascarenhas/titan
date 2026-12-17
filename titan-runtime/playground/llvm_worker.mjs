// Zero-dependency browser- and Node-portable client for the offline
// WebAssembly LLVM+LLD reactor worker (`llvm-worker.wasm`).
// Implements only the minimal in-memory WASI preview1 filesystem surface
// imported by `llvm-worker.wasm` (zero host FS, zero npm packages).
//
// Filesystem isolation invariant:
// - Persistent SDK/provider files installed via `mountFiles` live in an
//   immutable read-only mount layer (`mounted`).
// - Every `link()` call creates a fresh ephemeral workspace layer (`ws`) with
//   its own files, directories, and inode namespace, blocks all mutations or
//   canonical collisions against `mounted`, and discards the entire workspace
//   on every return or throw (including staging failures).
// - Any Wasm trap, `proc_exit`, or `!canRunAgain` signal abandons the current
//   reactor instance without re-entering it and re-instantiates cleanly from
//   the cached `WebAssembly.Module` while preserving `mounted`.

const ESUCCESS = 0;
const EBADF = 8;
const EEXIST = 20;
const EINVAL = 28;
const EISDIR = 31;
const ENOENT = 44;
const ENOTDIR = 54;
const ENOTEMPTY = 55;
const EROFS = 69;

const FILETYPE_CHARACTER_DEVICE = 2;
const FILETYPE_DIRECTORY = 3;
const FILETYPE_REGULAR_FILE = 4;

const OFLAGS_CREAT = 1;
const OFLAGS_DIRECTORY = 2;
const OFLAGS_EXCL = 4;
const OFLAGS_TRUNC = 8;

const FDFLAGS_APPEND = 1;

const RIGHT_FD_WRITE = 1n << 6n;
const RIGHT_FD_FILESTAT_SET_SIZE = 1n << 22n;
const RIGHTS_WRITE_MASK = RIGHT_FD_WRITE | RIGHT_FD_FILESTAT_SET_SIZE;
const RIGHTS_ALL = (1n << 29n) - 1n;
const RIGHTS_READONLY = RIGHTS_ALL & ~RIGHTS_WRITE_MASK;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function normalizePath(raw) {
  const text = String(raw || '');
  if (text.includes('\0')) throw new Error('invalid NUL byte in virtual path');
  const parts = [];
  for (const seg of text.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (parts.length > 0) parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return '/' + parts.join('/');
}

function parentPath(p) {
  if (p === '/') return '/';
  const idx = p.lastIndexOf('/');
  return idx <= 0 ? '/' : p.slice(0, idx);
}

function copyBytes(data) {
  if (data instanceof Uint8Array) {
    return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
  }
  return encoder.encode(String(data));
}

function createMountedStore() {
  const dirs = new Set(['/']);
  const files = new Map();
  const inodes = new Map([['/', 1n]]);
  let nextIno = 2n;

  function inodeOf(p) {
    let ino = inodes.get(p);
    if (ino === undefined) {
      ino = nextIno++;
      inodes.set(p, ino);
    }
    return ino;
  }

  function mountFiles(fileMap) {
    // Validate the entire batch atomically before mutating `mounted`.
    const staged = [];
    const batchFiles = new Set();
    const batchDirs = new Set();
    for (const [rawPath, data] of Object.entries(fileMap)) {
      const norm = normalizePath(rawPath);
      if (norm === '/') throw new Error('cannot mount a file at root directory /');
      if (dirs.has(norm) || batchDirs.has(norm)) {
        throw new Error(`mount path '${norm}' collides with a directory`);
      }
      if (batchFiles.has(norm)) {
        throw new Error(`duplicate mount path '${norm}'`);
      }
      let cur = '';
      const segs = norm.split('/').filter(Boolean);
      for (let i = 0; i < segs.length - 1; i++) {
        cur += '/' + segs[i];
        if (files.has(cur) || batchFiles.has(cur)) {
          throw new Error(`mount ancestor '${cur}' is already a file`);
        }
        batchDirs.add(cur);
      }
      batchFiles.add(norm);
      staged.push([norm, copyBytes(data)]);
    }
    for (const d of batchDirs) {
      dirs.add(d);
      inodeOf(d);
    }
    for (const [norm, bytes] of staged) {
      files.set(norm, { data: bytes, length: bytes.length });
      inodeOf(norm);
    }
  }

  function clear() {
    dirs.clear();
    dirs.add('/');
    files.clear();
    inodes.clear();
    inodes.set('/', 1n);
    nextIno = 2n;
  }

  return { dirs, files, inodeOf, mountFiles, clear };
}

function createWorkspace(mounted) {
  const dirs = new Set();
  const files = new Map();
  const inodes = new Map();
  let nextIno = 0x100000000n;

  function inodeOf(p) {
    if (mounted.files.has(p) || mounted.dirs.has(p)) return mounted.inodeOf(p);
    let ino = inodes.get(p);
    if (ino === undefined) {
      ino = nextIno++;
      inodes.set(p, ino);
    }
    return ino;
  }

  function isDir(p) {
    return mounted.dirs.has(p) || dirs.has(p);
  }

  function isFile(p) {
    return mounted.files.has(p) || files.has(p);
  }

  function hasMountedFileAncestor(p) {
    let cur = parentPath(p);
    while (cur !== '/') {
      if (mounted.files.has(cur)) return true;
      cur = parentPath(cur);
    }
    return false;
  }

  function mkdirp(dirPath) {
    const norm = normalizePath(dirPath);
    if (mounted.files.has(norm) || files.has(norm)) {
      throw new Error(`workspace path '${norm}' is a file, not a directory`);
    }
    let cur = '';
    for (const seg of norm.split('/').filter(Boolean)) {
      cur += '/' + seg;
      if (mounted.files.has(cur) || files.has(cur)) {
        throw new Error(`workspace ancestor '${cur}' is a file, not a directory`);
      }
      if (!mounted.dirs.has(cur)) {
        dirs.add(cur);
        inodeOf(cur);
      }
    }
  }

  function stageFile(filePath, data) {
    const norm = normalizePath(filePath);
    if (norm === '/') throw new Error('cannot stage a file at root directory /');
    if (mounted.files.has(norm) || mounted.dirs.has(norm) || hasMountedFileAncestor(norm)) {
      throw new Error(`workspace file '${norm}' collides with immutable mounted path`);
    }
    if (dirs.has(norm)) throw new Error(`workspace path '${norm}' is a directory`);
    if (files.has(norm)) throw new Error(`duplicate workspace file '${norm}'`);
    mkdirp(parentPath(norm));
    const bytes = copyBytes(data);
    files.set(norm, { data: bytes, length: bytes.length });
    inodeOf(norm);
    return norm;
  }

  function readWorkspaceFile(filePath) {
    const norm = normalizePath(filePath);
    const entry = files.get(norm);
    return entry ? entry.data.subarray(0, entry.length) : null;
  }

  function listDir(dirPath) {
    const norm = normalizePath(dirPath);
    const prefix = norm === '/' ? '/' : norm + '/';
    const seen = new Map();
    const scanDirs = (set) => {
      for (const d of set) {
        if (d !== norm && d.startsWith(prefix)) {
          const seg = d.slice(prefix.length).split('/')[0];
          if (seg && !seen.has(seg)) seen.set(seg, FILETYPE_DIRECTORY);
        }
      }
    };
    const scanFiles = (map) => {
      for (const f of map.keys()) {
        if (f.startsWith(prefix)) {
          const rest = f.slice(prefix.length);
          if (!rest.includes('/')) seen.set(rest, FILETYPE_REGULAR_FILE);
        }
      }
    };
    scanDirs(mounted.dirs);
    scanDirs(dirs);
    scanFiles(mounted.files);
    scanFiles(files);
    return [...seen.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  }

  return {
    dirs, files, inodeOf, isDir, isFile, hasMountedFileAncestor,
    mkdirp, stageFile, readWorkspaceFile, listDir,
  };
}

function createWasiHost(mounted) {
  let memory = null;
  let workspace = null;
  const fds = new Map([
    [0, { kind: 'stdio', path: '<stdin>' }],
    [1, { kind: 'stdio', path: '<stdout>' }],
    [2, { kind: 'stdio', path: '<stderr>' }],
    [3, { kind: 'dir', path: '/', prestat: true }],
  ]);
  let nextFd = 4;
  const stderrChunks = [];

  function view() { return new DataView(memory.buffer); }
  function bytes() { return new Uint8Array(memory.buffer); }

  function resolveUnder(dirfd, pathPtr, pathLen) {
    const base = fds.get(dirfd);
    if (!base || base.kind !== 'dir') return { err: EBADF };
    const rel = decoder.decode(bytes().subarray(pathPtr, pathPtr + pathLen));
    if (rel.includes('\0')) return { err: EINVAL };
    const combined = rel.startsWith('/') ? rel : (base.path === '/' ? '/' + rel : base.path + '/' + rel);
    return { err: ESUCCESS, path: normalizePath(combined) };
  }

  function lookupDir(p) {
    return mounted.dirs.has(p) || (workspace !== null && workspace.dirs.has(p));
  }

  function lookupFile(p) {
    const m = mounted.files.get(p);
    if (m) return { entry: m, readonly: true, ino: mounted.inodeOf(p) };
    if (workspace) {
      const w = workspace.files.get(p);
      if (w) return { entry: w, readonly: false, ino: workspace.inodeOf(p) };
    }
    return null;
  }

  function lookupInode(p) {
    if (mounted.files.has(p) || mounted.dirs.has(p)) return mounted.inodeOf(p);
    return workspace ? workspace.inodeOf(p) : 1n;
  }

  function writeFilestat(dv, bufPtr, isDir, size, ino) {
    dv.setBigUint64(bufPtr + 0, 1n, true);      // dev
    dv.setBigUint64(bufPtr + 8, ino, true);     // ino
    dv.setUint8(bufPtr + 16, isDir ? FILETYPE_DIRECTORY : FILETYPE_REGULAR_FILE);
    for (let i = 17; i < 24; i++) dv.setUint8(bufPtr + i, 0);
    dv.setBigUint64(bufPtr + 24, 1n, true);     // nlink
    dv.setBigUint64(bufPtr + 32, BigInt(size), true);
    dv.setBigUint64(bufPtr + 40, 0n, true);     // atim
    dv.setBigUint64(bufPtr + 48, 0n, true);     // mtim
    dv.setBigUint64(bufPtr + 56, 0n, true);     // ctim
  }

  function ensureCapacity(entry, needed) {
    if (needed <= entry.data.length) return;
    let cap = Math.max(4096, entry.data.length);
    while (cap < needed) cap *= 2;
    const grown = new Uint8Array(cap);
    grown.set(entry.data.subarray(0, entry.length));
    entry.data = grown;
  }

  const wasiImport = {
    clock_time_get(_id, _precision, timePtr) {
      view().setBigUint64(timePtr, BigInt(Math.floor(Date.now())) * 1000000n, true);
      return ESUCCESS;
    },
    environ_sizes_get(countPtr, sizePtr) {
      const dv = view();
      dv.setUint32(countPtr, 0, true);
      dv.setUint32(sizePtr, 0, true);
      return ESUCCESS;
    },
    environ_get() { return ESUCCESS; },
    fd_prestat_get(fd, bufPtr) {
      const entry = fds.get(fd);
      if (!entry || !entry.prestat) return EBADF;
      const dv = view();
      dv.setUint8(bufPtr, 0); // PREOPENTYPE_DIR
      dv.setUint32(bufPtr + 4, encoder.encode(entry.path).length, true);
      return ESUCCESS;
    },
    fd_prestat_dir_name(fd, pathPtr, pathLen) {
      const entry = fds.get(fd);
      if (!entry || !entry.prestat) return EBADF;
      const encoded = encoder.encode(entry.path);
      if (encoded.length > pathLen) return EINVAL;
      bytes().set(encoded, pathPtr);
      return ESUCCESS;
    },
    fd_fdstat_get(fd, bufPtr) {
      const entry = fds.get(fd);
      if (!entry) return EBADF;
      const dv = view();
      const ft = entry.kind === 'stdio' ? FILETYPE_CHARACTER_DEVICE
        : entry.kind === 'dir' ? FILETYPE_DIRECTORY : FILETYPE_REGULAR_FILE;
      const rights = entry.readonly ? RIGHTS_READONLY : RIGHTS_ALL;
      dv.setUint8(bufPtr, ft);
      dv.setUint16(bufPtr + 2, entry.fdflags || 0, true);
      dv.setBigUint64(bufPtr + 8, rights, true);
      dv.setBigUint64(bufPtr + 16, rights, true);
      return ESUCCESS;
    },
    fd_filestat_get(fd, bufPtr) {
      const entry = fds.get(fd);
      if (!entry) return EBADF;
      const dv = view();
      if (entry.kind === 'dir') {
        if (!lookupDir(entry.path)) return ENOENT;
        writeFilestat(dv, bufPtr, true, 0, lookupInode(entry.path));
        return ESUCCESS;
      }
      if (entry.kind === 'file') {
        const found = lookupFile(entry.path);
        if (!found) return ENOENT;
        writeFilestat(dv, bufPtr, false, found.entry.length, found.ino);
        return ESUCCESS;
      }
      writeFilestat(dv, bufPtr, false, 0, BigInt(fd));
      return ESUCCESS;
    },
    fd_filestat_set_size(fd, sizeBig) {
      const entry = fds.get(fd);
      if (!entry || entry.kind !== 'file') return EBADF;
      if (entry.readonly || !workspace) return EROFS;
      const f = workspace.files.get(entry.path);
      if (!f) return ENOENT;
      const newSize = Number(sizeBig);
      if (!Number.isSafeInteger(newSize) || newSize < 0) return EINVAL;
      ensureCapacity(f, newSize);
      if (newSize > f.length) f.data.fill(0, f.length, newSize);
      f.length = newSize;
      return ESUCCESS;
    },
    fd_close(fd) {
      if (fd <= 3) return ESUCCESS;
      return fds.delete(fd) ? ESUCCESS : EBADF;
    },
    fd_seek(fd, offsetBig, whence, newOffsetPtr) {
      const entry = fds.get(fd);
      if (!entry || entry.kind !== 'file') return EBADF;
      const found = lookupFile(entry.path);
      if (!found) return ENOENT;
      const offset = Number(offsetBig);
      let next = entry.offset;
      if (whence === 0) next = offset;
      else if (whence === 1) next = entry.offset + offset;
      else if (whence === 2) next = found.entry.length + offset;
      else return EINVAL;
      if (next < 0) return EINVAL;
      entry.offset = next;
      view().setBigUint64(newOffsetPtr, BigInt(next), true);
      return ESUCCESS;
    },
    fd_read(fd, iovsPtr, iovsLen, nreadPtr) {
      const entry = fds.get(fd);
      if (!entry) return EBADF;
      const dv = view();
      if (entry.kind === 'stdio') {
        dv.setUint32(nreadPtr, 0, true);
        return ESUCCESS;
      }
      if (entry.kind !== 'file') return EISDIR;
      const found = lookupFile(entry.path);
      if (!found) return ENOENT;
      const f = found.entry;
      const mem = bytes();
      let total = 0;
      for (let i = 0; i < iovsLen; i++) {
        const ptr = dv.getUint32(iovsPtr + i * 8, true);
        const len = dv.getUint32(iovsPtr + i * 8 + 4, true);
        const avail = Math.max(0, f.length - entry.offset);
        const take = Math.min(len, avail);
        if (take > 0) {
          mem.set(f.data.subarray(entry.offset, entry.offset + take), ptr);
          entry.offset += take;
          total += take;
        }
        if (take < len) break;
      }
      dv.setUint32(nreadPtr, total, true);
      return ESUCCESS;
    },
    fd_pread(fd, iovsPtr, iovsLen, offsetBig, nreadPtr) {
      const entry = fds.get(fd);
      if (!entry || entry.kind !== 'file') return EBADF;
      const found = lookupFile(entry.path);
      if (!found) return ENOENT;
      const f = found.entry;
      const dv = view();
      const mem = bytes();
      let pos = Number(offsetBig);
      let total = 0;
      for (let i = 0; i < iovsLen; i++) {
        const ptr = dv.getUint32(iovsPtr + i * 8, true);
        const len = dv.getUint32(iovsPtr + i * 8 + 4, true);
        const avail = Math.max(0, f.length - pos);
        const take = Math.min(len, avail);
        if (take > 0) {
          mem.set(f.data.subarray(pos, pos + take), ptr);
          pos += take;
          total += take;
        }
        if (take < len) break;
      }
      dv.setUint32(nreadPtr, total, true);
      return ESUCCESS;
    },
    fd_write(fd, iovsPtr, iovsLen, nwrittenPtr) {
      const entry = fds.get(fd);
      if (!entry) return EBADF;
      const dv = view();
      const mem = bytes();
      if (entry.kind === 'stdio') {
        let total = 0;
        for (let i = 0; i < iovsLen; i++) {
          const ptr = dv.getUint32(iovsPtr + i * 8, true);
          const len = dv.getUint32(iovsPtr + i * 8 + 4, true);
          if (fd === 2 && len > 0) stderrChunks.push(decoder.decode(mem.subarray(ptr, ptr + len)));
          total += len;
        }
        dv.setUint32(nwrittenPtr, total, true);
        return ESUCCESS;
      }
      if (entry.kind !== 'file') return EISDIR;
      if (entry.readonly || !workspace) return EROFS;
      const f = workspace.files.get(entry.path);
      if (!f) return ENOENT;
      if ((entry.fdflags & FDFLAGS_APPEND) !== 0) entry.offset = f.length;
      let total = 0;
      for (let i = 0; i < iovsLen; i++) {
        const ptr = dv.getUint32(iovsPtr + i * 8, true);
        const len = dv.getUint32(iovsPtr + i * 8 + 4, true);
        if (len > 0) {
          ensureCapacity(f, entry.offset + len);
          f.data.set(mem.subarray(ptr, ptr + len), entry.offset);
          entry.offset += len;
          if (entry.offset > f.length) f.length = entry.offset;
          total += len;
        }
      }
      dv.setUint32(nwrittenPtr, total, true);
      return ESUCCESS;
    },
    fd_readdir(fd, bufPtr, bufLen, cookieBig, bufUsedPtr) {
      const entry = fds.get(fd);
      if (!entry || entry.kind !== 'dir') return EBADF;
      const list = workspace ? workspace.listDir(entry.path) : [];
      const dv = view();
      const mem = bytes();
      let pos = 0;
      for (let i = Number(cookieBig); i < list.length; i++) {
        const [name, ftype] = list[i];
        const nameBytes = encoder.encode(name);
        const fullPath = entry.path === '/' ? '/' + name : entry.path + '/' + name;
        if (pos + 24 > bufLen) break;
        dv.setBigUint64(bufPtr + pos + 0, BigInt(i + 1), true);
        dv.setBigUint64(bufPtr + pos + 8, lookupInode(fullPath), true);
        dv.setUint32(bufPtr + pos + 16, nameBytes.length, true);
        dv.setUint8(bufPtr + pos + 20, ftype);
        const copyLen = Math.min(nameBytes.length, bufLen - (pos + 24));
        mem.set(nameBytes.subarray(0, copyLen), bufPtr + pos + 24);
        pos += 24 + copyLen;
        if (pos >= bufLen || copyLen < nameBytes.length) break;
      }
      dv.setUint32(bufUsedPtr, pos, true);
      return ESUCCESS;
    },
    path_filestat_get(dirfd, _flags, pathPtr, pathLen, bufPtr) {
      const res = resolveUnder(dirfd, pathPtr, pathLen);
      if (res.err) return res.err;
      const dv = view();
      if (lookupDir(res.path)) {
        writeFilestat(dv, bufPtr, true, 0, lookupInode(res.path));
        return ESUCCESS;
      }
      const found = lookupFile(res.path);
      if (found) {
        writeFilestat(dv, bufPtr, false, found.entry.length, found.ino);
        return ESUCCESS;
      }
      return ENOENT;
    },
    path_open(dirfd, _dirflags, pathPtr, pathLen, oflags, rightsBase, _rightsInh, fdflags, openedFdPtr) {
      const res = resolveUnder(dirfd, pathPtr, pathLen);
      if (res.err) return res.err;
      const p = res.path;
      const isDir = lookupDir(p);
      if (isDir) {
        if ((oflags & OFLAGS_CREAT) !== 0 && (oflags & OFLAGS_EXCL) !== 0) return EEXIST;
        if ((oflags & OFLAGS_TRUNC) !== 0) return EISDIR;
        const fd = nextFd++;
        fds.set(fd, { kind: 'dir', path: p, fdflags, readonly: true });
        view().setUint32(openedFdPtr, fd, true);
        return ESUCCESS;
      }
      if ((oflags & OFLAGS_DIRECTORY) !== 0) return lookupFile(p) ? ENOTDIR : ENOENT;

      const wantsWrite = ((oflags & (OFLAGS_CREAT | OFLAGS_TRUNC)) !== 0) ||
        ((BigInt(rightsBase) & RIGHTS_WRITE_MASK) !== 0n);

      // Immutable mounted files can only be opened read-only.
      if (mounted.files.has(p)) {
        if ((oflags & OFLAGS_CREAT) !== 0 && (oflags & OFLAGS_EXCL) !== 0) return EEXIST;
        if (wantsWrite) return EROFS;
        const fd = nextFd++;
        fds.set(fd, { kind: 'file', path: p, offset: 0, fdflags, readonly: true });
        view().setUint32(openedFdPtr, fd, true);
        return ESUCCESS;
      }

      if (!workspace) return wantsWrite ? EROFS : ENOENT;
      const existing = workspace.files.get(p);
      if (existing) {
        if ((oflags & OFLAGS_CREAT) !== 0 && (oflags & OFLAGS_EXCL) !== 0) return EEXIST;
        if ((oflags & OFLAGS_TRUNC) !== 0) existing.length = 0;
      } else {
        if ((oflags & OFLAGS_CREAT) === 0) return ENOENT;
        const par = parentPath(p);
        if (!lookupDir(par)) return ENOENT;
        workspace.files.set(p, { data: new Uint8Array(4096), length: 0 });
        workspace.inodeOf(p);
      }
      const fd = nextFd++;
      fds.set(fd, { kind: 'file', path: p, offset: 0, fdflags, readonly: !wantsWrite });
      view().setUint32(openedFdPtr, fd, true);
      return ESUCCESS;
    },
    path_create_directory(dirfd, pathPtr, pathLen) {
      const res = resolveUnder(dirfd, pathPtr, pathLen);
      if (res.err) return res.err;
      if (lookupDir(res.path) || lookupFile(res.path)) return EEXIST;
      if (!workspace) return EROFS;
      if (!lookupDir(parentPath(res.path))) return ENOENT;
      workspace.dirs.add(res.path);
      workspace.inodeOf(res.path);
      return ESUCCESS;
    },
    path_unlink_file(dirfd, pathPtr, pathLen) {
      const res = resolveUnder(dirfd, pathPtr, pathLen);
      if (res.err) return res.err;
      if (lookupDir(res.path)) return EISDIR;
      if (mounted.files.has(res.path)) return EROFS;
      if (!workspace) return EROFS;
      return workspace.files.delete(res.path) ? ESUCCESS : ENOENT;
    },
    path_remove_directory(dirfd, pathPtr, pathLen) {
      const res = resolveUnder(dirfd, pathPtr, pathLen);
      if (res.err) return res.err;
      if (mounted.dirs.has(res.path)) return EROFS;
      if (!workspace || !workspace.dirs.has(res.path)) return ENOENT;
      if (workspace.listDir(res.path).length > 0) return ENOTEMPTY;
      workspace.dirs.delete(res.path);
      return ESUCCESS;
    },
    path_rename(oldFd, oldPtr, oldLen, newFd, newPtr, newLen) {
      const src = resolveUnder(oldFd, oldPtr, oldLen);
      const dst = resolveUnder(newFd, newPtr, newLen);
      if (src.err) return src.err;
      if (dst.err) return dst.err;
      if (mounted.files.has(src.path) || mounted.dirs.has(src.path)) return EROFS;
      if (mounted.files.has(dst.path) || mounted.dirs.has(dst.path)) return EROFS;
      if (!workspace) return EROFS;
      const f = workspace.files.get(src.path);
      if (!f) return ENOENT;
      if (workspace.dirs.has(dst.path)) return EISDIR;
      if (!lookupDir(parentPath(dst.path))) return ENOENT;
      workspace.files.set(dst.path, f);
      workspace.inodeOf(dst.path);
      if (src.path !== dst.path) workspace.files.delete(src.path);
      return ESUCCESS;
    },
    path_readlink() { return EINVAL; },
    random_get(bufPtr, bufLen) {
      const slice = bytes().subarray(bufPtr, bufPtr + bufLen);
      if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
        for (let off = 0; off < slice.length; off += 65536) {
          globalThis.crypto.getRandomValues(slice.subarray(off, Math.min(slice.length, off + 65536)));
        }
      } else {
        for (let i = 0; i < slice.length; i++) slice[i] = (i * 31 + 17) & 255;
      }
      return ESUCCESS;
    },
    proc_exit(code) {
      const detail = stderrChunks.join('').trim();
      stderrChunks.length = 0;
      const suffix = detail ? `: ${detail}` : '';
      const err = new Error(`llvm-worker exited unexpectedly with status ${code}${suffix}`);
      err.fatalReactor = true;
      throw err;
    },
  };

  return {
    wasiImport,
    bindMemory(mem) { memory = mem; },
    setWorkspace(ws) { workspace = ws; },
    takeStderr() {
      const text = stderrChunks.join('');
      stderrChunks.length = 0;
      return text;
    },
    clearWorkspace() {
      workspace = null;
      for (const fd of [...fds.keys()]) {
        if (fd > 3) fds.delete(fd);
      }
      stderrChunks.length = 0;
    },
  };
}

/**
 * Extract WebAssembly LLVM target machine parameters (`triple`, `cpu`,
 * `features`, `dataLayout`, `abiKey`, `packKey`, `profile`) from a `TPK\1`
 * browser target pack without Node-only Buffer APIs.
 * Enforces exact section framing and a known profile (`validation` or
 * `production`), relying on `playground_runner` for full cryptographic/ABI
 * authentication of the same immutable bytes.
 */
export function parseBrowserTargetPack(packInput) {
  const bytes = packInput instanceof Uint8Array ? packInput : new Uint8Array(packInput);
  if (bytes.length < 76) throw new Error('truncated target pack');
  if (bytes[0] !== 0x54 || bytes[1] !== 0x50 || bytes[2] !== 0x4b || bytes[3] !== 0x01) {
    throw new Error('unsupported target pack magic');
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const abiKey = bytes.slice(4, 36);
  const packKey = bytes.slice(36, 68);
  const factsLen = dv.getUint32(68, true);
  if (72 + factsLen + 4 > bytes.length) throw new Error('truncated target pack facts');
  const factsEnd = 72 + factsLen;
  let pos = 72;
  const word = () => {
    if (pos + 4 > factsEnd) throw new Error('truncated target pack facts');
    const v = dv.getUint32(pos, true);
    pos += 4;
    return v;
  };
  const text = () => {
    const n = word();
    if (pos + n > factsEnd) throw new Error('truncated target pack string');
    const s = decoder.decode(bytes.subarray(pos, pos + n));
    pos += n;
    return s;
  };
  if (word() !== 3) throw new Error('expected ABI 3 target pack');
  if (text() !== 'browser') throw new Error('expected browser target pack');
  const cpu = text();
  const featCount = word();
  const feats = [];
  for (let i = 0; i < featCount; i++) feats.push(text());
  for (let i = 0; i < 6; i++) text(); // lua_config, crt, minimum, call, unwind, loader
  const triple = text();
  if (text() !== 'wasm') throw new Error('expected wasm object format');
  const dataLayout = text();

  const settingsLen = dv.getUint32(factsEnd, true);
  if (factsEnd + 4 + settingsLen !== bytes.length) {
    throw new Error('invalid target pack settings framing');
  }
  if (settingsLen < 4) throw new Error('truncated target pack profile');
  const plen = dv.getUint32(factsEnd + 4, true);
  if (4 + plen > settingsLen) throw new Error('truncated target pack profile');
  const profile = decoder.decode(bytes.subarray(factsEnd + 8, factsEnd + 8 + plen));
  if (profile !== 'validation' && profile !== 'production') {
    throw new Error(`unknown target pack profile '${profile}'`);
  }
  return { triple, cpu, features: feats.join(','), dataLayout, abiKey, packKey, profile };
}

/**
 * Instantiate the offline WebAssembly LLVM+LLD reactor worker from compiled
 * Wasm bytes (or a `WebAssembly.Module`).
 */
export async function openLlvmWorker({ wasm, module: precompiled } = {}) {
  if (!wasm && !precompiled) throw new Error('openLlvmWorker requires wasm bytes or a WebAssembly.Module');
  const mod = precompiled || await WebAssembly.compile(wasm);
  const mounted = createMountedStore();
  let host = null;
  let instance = null;
  let x = null;
  let disposed = false;

  function boot() {
    host = createWasiHost(mounted);
    instance = new WebAssembly.Instance(mod, { wasi_snapshot_preview1: host.wasiImport });
    x = instance.exports;
    host.bindMemory(x.memory);
    x._initialize();
  }

  function abandonAndReboot() {
    if (host) host.clearWorkspace();
    instance = null;
    x = null;
    host = null;
    if (!disposed) boot();
  }

  boot();

  function ensureLive() {
    if (disposed) throw new Error('llvm-worker is disposed');
    if (!instance || !x || !host) boot();
  }

  function allocBytes(data, pool) {
    const ptr = x.malloc(data.length || 1);
    if (!ptr) throw new Error(`llvm-worker malloc(${data.length}) failed`);
    pool.push(ptr);
    if (data.length > 0) new Uint8Array(x.memory.buffer, ptr, data.length).set(data);
    return ptr;
  }

  function allocCString(text, pool) {
    const encoded = encoder.encode(String(text));
    const buf = new Uint8Array(encoded.length + 1);
    buf.set(encoded);
    return allocBytes(buf, pool);
  }

  function freePool(pool) {
    for (let i = pool.length - 1; i >= 0; i--) x.free(pool[i]);
    pool.length = 0;
  }

  function readBytes(ptr, len) {
    if (!ptr || !len) return new Uint8Array(0);
    return new Uint8Array(x.memory.buffer.slice(ptr, ptr + len));
  }

  /**
   * Emit one relocatable WebAssembly `.o` object from a compact `TLB\1` command stream.
   */
  function emitObject({
    triple = 'wasm32-unknown-wasip1',
    cpu = 'generic',
    features = '+bulk-memory,+exception-handling,+multivalue,+mutable-globals,+nontrapping-fptoint,+reference-types,+sign-ext',
    dataLayout = 'e-m:e-p:32:32-p10:8:8-p20:8:8-i64:64-i128:128-n32:64-S128-ni:1:10:20',
    optimized = false,
    commands,
  }) {
    ensureLive();
    const cmdBytes = commands instanceof Uint8Array ? commands : new Uint8Array(commands);
    const pool = [];
    let abandoned = false;
    try {
      const pTriple = allocCString(triple, pool);
      const pCpu = allocCString(cpu, pool);
      const pFeat = allocCString(features, pool);
      const pLayout = allocCString(dataLayout, pool);
      const pCmd = allocBytes(cmdBytes, pool);
      let rc;
      let returned = false;
      try {
        rc = x.titan_wasm_emit(pTriple, pCpu, pFeat, pLayout, optimized ? 1 : 0, pCmd, cmdBytes.length);
        returned = true;
      } catch (err) {
        abandoned = true;
        const stderrText = host.takeStderr().trim();
        if (stderrText && !err.message.includes(stderrText)) {
          throw new Error(`${err.message}: ${stderrText}`);
        }
        throw err;
      }
      if (!returned) abandoned = true;
      if (rc !== 0) {
        const errBytes = readBytes(x.titan_wasm_emit_error(), x.titan_wasm_emit_error_size());
        const msg = decoder.decode(errBytes) || host.takeStderr().trim() || `titan_wasm_emit failed with status ${rc}`;
        x.titan_wasm_emit_clear();
        throw new Error(msg);
      }
      const object = readBytes(x.titan_wasm_emit_data(), x.titan_wasm_emit_size());
      x.titan_wasm_emit_clear();
      return object;
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError || err.fatalReactor) abandoned = true;
      throw err;
    } finally {
      if (abandoned) {
        abandonAndReboot();
      } else {
        freePool(pool);
        host.takeStderr();
      }
    }
  }

  /**
   * Mount persistent immutable read-only SDK/provider archives in the worker's VFS.
   */
  function mountFiles(fileMap) {
    ensureLive();
    mounted.mountFiles(fileMap);
  }

  /**
   * Link WebAssembly objects and archives in-memory with `lld::wasm::link`.
   * Creates a fresh ephemeral workspace for this link and discards it on every
   * return or throw while keeping `mounted` immutable.
   */
  function link({ files = {}, args, outputPath = '/out/app.wasm' }) {
    ensureLive();
    if (!Array.isArray(args) || args.length === 0) throw new Error('link requires a non-empty wasm-ld args array');
    const normOut = normalizePath(outputPath);
    if (normOut === '/' || mounted.files.has(normOut) || mounted.dirs.has(normOut)) {
      throw new Error(`link output path '${normOut}' collides with immutable mounted path`);
    }
    const ws = createWorkspace(mounted);
    if (ws.hasMountedFileAncestor(normOut)) {
      throw new Error(`link output path '${normOut}' lies under immutable mounted file`);
    }
    const pool = [];
    let abandoned = false;
    let needReboot = false;
    try {
      for (const [rawPath, data] of Object.entries(files)) {
        const staged = ws.stageFile(rawPath, data);
        if (staged === normOut) {
          throw new Error(`staged link input '${staged}' collides with outputPath '${normOut}'`);
        }
      }
      ws.mkdirp(parentPath(normOut));
      host.setWorkspace(ws);

      const argPtrs = args.map((a) => allocCString(a, pool));
      const argvPtr = x.malloc(argPtrs.length * 4);
      if (!argvPtr) throw new Error('llvm-worker malloc(argv) failed');
      pool.push(argvPtr);
      const dv = new DataView(x.memory.buffer);
      for (let i = 0; i < argPtrs.length; i++) dv.setUint32(argvPtr + i * 4, argPtrs[i], true);

      let rc;
      try {
        rc = x.titan_wasm_link(argPtrs.length, argvPtr);
      } catch (err) {
        abandoned = true;
        const stderrText = host.takeStderr().trim();
        if (stderrText && !err.message.includes(stderrText)) {
          throw new Error(`${err.message}: ${stderrText}`);
        }
        throw err;
      }

      const errText = decoder.decode(readBytes(x.titan_wasm_link_error(), x.titan_wasm_link_error_size()));
      const canReuse = x.titan_wasm_link_can_run_again() !== 0;
      const stderrText = host.takeStderr();
      x.titan_wasm_link_clear();
      if (!canReuse) needReboot = true;
      if (rc !== 0) {
        const detail = (errText || stderrText || `wasm-ld failed with status ${rc}`).trim();
        throw new Error(detail);
      }
      const linked = ws.readWorkspaceFile(normOut);
      if (!linked || linked.length === 0) {
        throw new Error(`wasm-ld succeeded without writing '${normOut}'`);
      }
      return new Uint8Array(linked);
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError || err.fatalReactor) abandoned = true;
      throw err;
    } finally {
      if (abandoned || needReboot) {
        abandonAndReboot();
      } else {
        freePool(pool);
        host.clearWorkspace();
      }
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (x) {
      try {
        x.titan_wasm_emit_clear();
        x.titan_wasm_link_clear();
      } catch (_) {
        // Ignore cleanup errors on already-trapped instances.
      }
    }
    if (host) host.clearWorkspace();
    mounted.clear();
    instance = null;
    x = null;
    host = null;
  }

  return { emitObject, mountFiles, link, dispose, module: mod };
}
