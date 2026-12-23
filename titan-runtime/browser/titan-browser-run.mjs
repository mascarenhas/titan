import { spawn, execFile } from "node:child_process";
import { constants, fstatSync } from "node:fs";
import { access, mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const assets = dirname(fileURLToPath(import.meta.url));
const windows = process.platform === "win32";
const linux = process.platform === "linux";
const jobHelper = resolve(assets, "../../../bin/titan-browser-job.exe");
const diagnostic = text => process.stderr.write(`titan-browser-run: ${text}\n`);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function later(callback, milliseconds) {
    // Node clamps delays above INT32_MAX to 1ms. Preserve the CLI's millisecond
    // contract by arming bounded slices against a monotonic deadline instead.
    const end = performance.now() + milliseconds;
    let timer;
    function arm() {
        timer = setTimeout(() => {
            if (performance.now() >= end) callback();
            else arm();
        }, Math.min(Math.max(0, end - performance.now()), 2147483647));
    }
    arm();
    return () => clearTimeout(timer);
}

async function bounded(promise, milliseconds) {
    let timer;
    try {
        return await Promise.race([promise, new Promise(resolve => {
            timer = setTimeout(resolve, milliseconds);
        })]);
    } finally { clearTimeout(timer); }
}
const usage = "usage: titan-browser-run [--engine node|chromium] [--timeout MS] [--grace MS]\n" +
    "                         [--chrome PATH] [--cdp pipe|port] [--root DIR]\n" +
    "                         [--allow-degraded-trace] [--cross-origin-isolated]\n" +
    "                         [--imports FILE] [--processes FILE] [--bindings FILE]...\n" +
    "                         [--import-map FILE] [--js-test] FILE [-- ARG...]\n";

function parse(argv) {
    const options = { engine: "node", timeout: 30000, grace: 1500, cdp: "pipe", args: [], jsTest: false, bindings: [] };
    const values = new Set(["engine", "timeout", "grace", "chrome", "cdp", "root", "imports", "processes"]);
    for (let index = 0; index < argv.length; index++) {
        const arg = argv[index];
        if (arg === "--") { options.args = argv.slice(index + 1); break; }
        if (arg === "--help" || arg === "-h") { options.help = true; continue; }
        if (arg === "--version") { options.version = true; continue; }
        if (arg === "--probe") { options.probe = true; continue; }
        if (arg === "--js-test") { options.jsTest = true; continue; }
        if (arg === "--allow-degraded-trace") { options.allowDegradedTrace = true; continue; }
        if (arg === "--cross-origin-isolated") { options.crossOriginIsolated = true; continue; }
        if (arg === "--bindings") {
            if (++index === argv.length) throw new Error("--bindings requires a value");
            options.bindings.push(argv[index]);
            continue;
        }
        if (arg === "--import-map") {
            if (++index === argv.length) throw new Error("--import-map requires a value");
            options.importMap = argv[index];
            continue;
        }
        if (arg.startsWith("--") && values.has(arg.slice(2))) {
            if (++index === argv.length) throw new Error(`${arg} requires a value`);
            options[arg.slice(2)] = argv[index];
        } else if (arg.startsWith("-")) throw new Error(`unknown option ${arg}`);
        else if (options.file) throw new Error("only one FILE is allowed; pass program arguments after --");
        else options.file = arg;
    }
    if (!["node", "chromium"].includes(options.engine)) throw new Error("--engine must be node or chromium");
    if (!["pipe", "port"].includes(options.cdp)) throw new Error("--cdp must be pipe or port");
    for (const key of ["timeout", "grace"]) {
        if (!/^\d+$/.test(String(options[key])) || !Number.isSafeInteger(Number(options[key])) ||
            (key === "timeout" && Number(options[key]) === 0)) {
            throw new Error(`--${key} must be ${key === "timeout" ? "a positive" : "a nonnegative"} safe integer number of milliseconds`);
        }
        options[key] = Number(options[key]);
    }
    if (!options.help && !options.version && !options.probe && !options.file) throw new Error("FILE is required");
    if (options.probe && (options.file || options.args.length || options.jsTest || options.imports || options.processes || options.bindings.length || options.importMap !== undefined)) throw new Error("--probe does not accept FILE, --imports, --processes, --bindings, --import-map or arguments");
    return options;
}

function isValidBareSpecifier(spec) {
    if (typeof spec !== "string" || spec.length === 0) return false;
    if (spec === "__proto__" || spec === "constructor" || spec === "prototype") return false;
    if (spec.startsWith(".") || spec.startsWith("/")) return false;
    if (/[\x00-\x20\x7f\\]/.test(spec) || /\s/.test(spec)) return false;
    if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(spec)) return false;
    const segments = spec.split("/");
    if (spec.startsWith("@")) {
        if (segments.length < 2) return false;
        const scope = segments[0].slice(1);
        if (!scope || scope === "." || scope === ".." || scope.startsWith(".") || !/^[A-Za-z0-9._-]+$/.test(scope)) return false;
        for (let i = 1; i < segments.length; i++) {
            const seg = segments[i];
            if (!seg || seg === "." || seg === ".." || (i === 1 && seg.startsWith(".")) || !/^[A-Za-z0-9._-]+$/.test(seg)) return false;
        }
        return true;
    }
    for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        if (!seg || seg === "." || seg === ".." || (i === 0 && seg.startsWith(".")) || !/^[A-Za-z0-9._-]+$/.test(seg)) return false;
    }
    return true;
}

async function loadImportMap(mapOption, root) {
    const mapFile = await realpath(resolve(mapOption));
    if (!(await stat(mapFile)).isFile() || !within(root, mapFile) || !mapFile.endsWith(".json")) {
        throw new Error("--import-map must name a regular .json file beneath --root");
    }
    let parsed;
    try {
        parsed = JSON.parse(await readFile(mapFile, "utf8"));
    } catch (error) {
        throw new Error(`--import-map invalid JSON: ${error.message}`);
    }
    const isPlain = value => value !== null && typeof value === "object" && !Array.isArray(value);
    if (!isPlain(parsed)) {
        throw new Error("--import-map JSON must be an object with an 'imports' map");
    }
    const topKeys = Object.keys(parsed);
    if (topKeys.length !== 1 || topKeys[0] !== "imports") {
        throw new Error("--import-map JSON may only contain the top-level 'imports' key");
    }
    if (!isPlain(parsed.imports)) {
        throw new Error("--import-map 'imports' must be a JSON object");
    }
    const mapDir = dirname(mapFile);
    const normalized = Object.create(null);
    for (const [spec, rawTarget] of Object.entries(parsed.imports)) {
        if (!isValidBareSpecifier(spec)) {
            throw new Error(`--import-map invalid bare package specifier '${spec}'`);
        }
        if (typeof rawTarget !== "string" || rawTarget.length === 0 || rawTarget.includes("\0") ||
            isAbsolute(rawTarget) || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(rawTarget)) {
            throw new Error(`--import-map target for '${spec}' must be a relative path beneath --root`);
        }
        const target = await realpath(resolve(mapDir, rawTarget));
        if (!(await stat(target)).isFile() || !within(root, target) ||
            (!target.endsWith(".mjs") && !target.endsWith(".js"))) {
            throw new Error(`--import-map target for '${spec}' must resolve to a regular .mjs or .js file beneath --root`);
        }
        normalized[spec] = relative(root, target).split(sep).join("/");
    }
    return normalized;
}

// Mirrors platform.windows_path_entries in regular executable mode; see
// doc/implementation/windows-build.md#windows-executable-path-entries.
function* windowsPathEntries(search) {
    let start = 0;
    while (start < search.length) {
        const first = search[start];
        const quoted = first === '"' || first === "'";
        const close = quoted ? search.indexOf(first, start + 1) : start;
        const separator = close < 0 ? -1 : search.indexOf(";", close);
        const finish = separator < 0 ? search.length : separator;
        if (quoted && finish === start + 1) throw new Error("malformed Windows executable PATH");
        const directory = search.slice(start + Number(quoted), finish).replace(/["']$/, "");
        if (directory) yield directory;
        start = finish + 1;
    }
}

async function executable(value) {
    if (!value) return null;
    const explicit = value.includes("/") || value.includes("\\");
    const tool = windows && !explicit && !value.toLowerCase().endsWith(".exe") ? `${value}.exe` : value;
    const search = process.env.PATH ?? "";
    const entries = explicit ? [""] : windows ? windowsPathEntries(search) : search.split(delimiter);
    for (const directory of entries) {
        const path = resolve(directory, tool);
        try {
            await access(path, constants.X_OK);
            if ((await stat(path)).isFile()) return path;
        } catch { /* Try the next PATH entry. */ }
    }
    return null;
}

async function chromeInfo(override) {
    let path = null;
    const chosen = override ?? process.env.TITAN_CHROME;
    if (chosen !== undefined) path = await executable(chosen);
    else for (const name of [...(windows ? ["chrome"] : []), "google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome-headless-shell"]) {
        path = await executable(name);
        if (path) break;
    }
    if (!path) return { path: chosen ? resolve(chosen) : null, version: null, ok: false, reason: "headless Chromium not found; set TITAN_CHROME to a Chrome executable" };
    try {
        const { stdout, stderr } = await exec(path, ["--version"], { timeout: 5000, maxBuffer: 65536 });
        const version = (stdout || stderr).trim();
        const ok = /(?:Google Chrome(?: for Testing)?|Chromium|Chrome Headless Shell)\s+\d+\.\d+\.\d+\.\d+/i.test(version);
        return { path, version: version || null, ok, reason: ok ? null : "unrecognized Chrome/Chromium version banner" };
    } catch (error) {
        // A launched executable with an ordinary nonzero result is an unavailable
        // capability. Spawn/IO failures are harness failures, not fake probe JSON.
        if (typeof error.code !== "number" && !error.killed) throw error;
        return { path, version: error.stdout?.trim() || error.stderr?.trim() || null, ok: false, reason: `cannot run Chrome --version: ${error.message}` };
    }
}

export function within(root, path) {
    const rel = relative(root, path);
    return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

export class Monitor {
    constructor(options) {
        this.options = options;
        this.done = new Promise(resolve => { this.finish = resolve; });
        this.deadline = later(() => this.fail("timeout", `timed out after ${options.timeout} ms`), options.timeout);
    }
    fail(category, reason, knownTrap = false) {
        if (this.stopped) return;
        // Only tagged original trap identity can overrule observed onAbort.
        if (!this.failure || (category === "trap" && knownTrap && this.failure.category === "abort")) {
            this.failure = { category, reason, late: !!this.completion };
        }
        this.finish();
    }
    // An observed engine failure (onEngineFailure) survives a harness's catch
    // and decides the result once execute settles.
    failEngine() {
        const { category, reason } = this.engine;
        this.fail(category, reason, category === "trap");
    }
    control(message) {
        if (!message || typeof message !== "object" || Array.isArray(message)) return this.fail("harness", "malformed control message");
        if (message.type === "abort" || message.type === "trap") {
            if (typeof message.reason !== "string") return this.fail("harness", `malformed ${message.type} observation`);
            // Only tagged original trap identity can overrule observed onAbort.
            if (!this.engine || (message.type === "trap" && this.engine.category === "abort")) {
                this.engine = { category: message.type, reason: message.reason };
            }
            if (this.completion) this.failEngine();
        } else if (message.type === "failure") {
            if (!["abort", "trap", "unhandled", "sink", "harness"].includes(message.category) || typeof message.reason !== "string") {
                return this.fail("harness", "malformed failure control");
            }
            const originalTrap = message.category === "trap" && message.knownTrap === true;
            const engine = this.completion ? undefined : this.engine;
            if (engine && !(originalTrap && engine.category === "abort") &&
                ["abort", "trap", "harness"].includes(message.category)) {
                // A harness may catch the engine failure and finish its own checks,
                // and the observation can be followed by a raw RuntimeError before
                // the loader's rejection/dispose continuation gets its microtask.
                // Observation is not cleanup completion: wait for execute's terminal
                // failure, retaining the ordinary deadline if disposal is broken.
                if (message.terminal === true) this.failEngine();
            } else this.fail(message.category, message.reason, originalTrap);
        } else if (message.type === "complete") {
            if (this.completion) return this.fail("harness", "duplicate completion");
            if (!["returned", "failed", "exited", "host-test"].includes(message.kind) || !Number.isInteger(message.status) ||
                message.status < -2147483648 || message.status > 2147483647 ||
                (message.kind === "host-test" && ![0, 1].includes(message.status))) {
                return this.fail("harness", "malformed completion control");
            }
            if (this.engine) return this.failEngine();
            this.completion = message;
            this.deadline();
            this.grace = later(() => this.finish(), this.options.grace);
        } else this.fail("harness", "unknown control message");
    }
    stop() { this.stopped = true; this.deadline(); this.grace?.(); }
    result() {
        const failure = this.failure;
        if (failure) {
            const { category, reason, late } = failure;
            if (late && ["abort", "trap"].includes(category)) {
                diagnostic(`late engine failure: ${reason} (${category})`);
                return 73;
            }
            const status = { abort: 70, trap: 71, timeout: 72, unhandled: 74, harness: 75, sink: 76 }[category];
            diagnostic(category === "timeout" ? reason : category === "unhandled" ? `unhandled rejection: ${reason}` :
                category === "harness" ? `harness failure: ${reason}` : category === "sink" ? `sink failure: ${reason}` : `${category}: ${reason}`);
            return status;
        }
        if (!this.completion) { diagnostic("harness failure: engine ended without completion"); return 75; }
        if (this.completion.reason) diagnostic(`JS test failed: ${this.completion.reason}`);
        return this.completion.status & 255;
    }
}

function exited(child) { return !child.pid || child.exitCode !== null || child.signalCode !== null; }
function waitExit(child, ms) {
    if (exited(child)) return Promise.resolve(true);
    return new Promise(resolve => {
        const done = () => { clearTimeout(timer); child.off("exit", done); resolve(true); };
        const timer = setTimeout(() => { child.off("exit", done); resolve(false); }, ms);
        child.once("exit", done);
    });
}

function spawnEngine(executable, args, stdio) {
    if (!windows) return spawn(executable, args, { detached: true, stdio });
    // Node still owns its IPC/CDP pipe construction. The native helper is a
    // self-contained ABI 3 executable (no external Titan provider DLL), so it
    // preserves the caller's environment untouched and keeps these two private
    // slots out of Chrome and the worker: drain acknowledgement, then supervisor lifetime.
    const child = spawn(jobHelper, [executable, ...args], {
        detached: true, windowsHide: true, stdio: [...stdio, "pipe", "pipe"],
    });
    let acknowledgements = 0;
    child.stdio[stdio.length]?.on("data", bytes => {
        if (bytes.length === 1 && bytes[0] === 49 && acknowledgements === 0) acknowledgements = 1;
        else acknowledgements = -1;
    });
    child.stdio[stdio.length]?.on("error", () => { acknowledgements = -1; });
    child.stdio[stdio.length + 1]?.on("error", () => {});
    child.retireJob = async () => {
        child.stdio[stdio.length + 1]?.destroy();
        if (!await waitExit(child, 3000)) {
            child.kill();
            if (!await waitExit(child, 1000)) throw new Error("Windows browser job helper did not exit");
        }
        // Get the helper's dedicated byte after the process exits. No engine
        // ever owns that endpoint, so its EOF does not depend on engine stdio.
        const proof = child.stdio[stdio.length];
        if (proof && !proof.readableEnded && !proof.destroyed) {
            await bounded(new Promise(resolve => proof.once("close", resolve)), 1000);
        }
        if (acknowledgements !== 1) throw new Error("Windows browser job retirement was not confirmed");
    };
    return child;
}
async function hasLiveMembers(group, pid) {
    // Darwin can report EPERM for an empty group or zombie-only membership.
    // Inspect only the owned PGID/PID and confirm non-zombie rows individually:
    // a stale ps row may already be gone, while PID-level EPERM is still live
    // (permission denied), never evidence that cleanup succeeded.
    const { stdout } = await exec("ps", ["-axo", "pid=,pgid=,stat="], { timeout: 2000, maxBuffer: 4 * 1024 * 1024 });
    for (const line of stdout.split("\n")) {
        if (!line.trim()) continue;
        const member = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*$/.exec(line);
        if (!member) throw new Error("cannot inspect owned processes: malformed ps output");
        const memberPid = Number(member[1]);
        if ((group !== null && Number(member[2]) !== group) || (pid !== undefined && memberPid !== pid) ||
            /^[ZX]/.test(member[3])) continue;
        try { process.kill(memberPid, 0); return true; }
        catch (error) {
            if (error.code === "ESRCH") continue;
            if (error.code === "EPERM") return true;
            throw error;
        }
    }
    return false;
}

async function killGroup(child, signal) {
    if (!child?.pid) return;
    try { process.kill(-child.pid, signal); }
    catch (error) {
        if (error.code === "ESRCH") return;
        if (error.code === "EPERM" && !await hasLiveMembers(child.pid)) return;
        throw error;
    }
}

async function groupAlive(child) {
    if (!child?.pid) return false;
    try { process.kill(-child.pid, 0); return true; }
    catch (error) {
        if (error.code === "ESRCH") return false;
        if (error.code === "EPERM") return hasLiveMembers(child.pid);
        throw error;
    }
}

async function waitGroup(child, milliseconds) {
    const deadline = performance.now() + milliseconds;
    while (await groupAlive(child)) {
        const remaining = deadline - performance.now();
        if (remaining <= 0) return false;
        await delay(Math.min(25, remaining));
    }
    return true;
}

async function retireGroup(child) {
    // Leader exit is not group retirement: a descendant can retain this PGID
    // without either the leader PID or a browser profile in its argv.
    await killGroup(child, "SIGTERM");
    if (!await waitGroup(child, 500)) {
        await killGroup(child, "SIGKILL");
        if (!await waitGroup(child, 1500)) throw new Error(`owned process group ${child.pid} survived SIGKILL`);
    }
    if (!await waitExit(child, 1000)) throw new Error(`engine leader ${child.pid} did not exit`);
}

// Classify the supervisor's own descriptors: the worker's stdout and stderr
// are always pipes into them, so a redirect to a file is visible only here.
function streamKind(stream) {
    if (stream.isTTY) return "tty";
    // For Windows named pipes Node already selects a Socket; its fstat
    // cannot classify the libuv pipe mode as FIFO or socket.
    if (windows && stream instanceof Socket) return "pipe";
    const status = fstatSync(stream.fd);
    return status.isFile() ? "file" : status.isFIFO() || status.isSocket() ? "pipe" : undefined;
}

class NodeEngine {
    constructor(monitor) { this.monitor = monitor; }
    async start(config) {
        const child = this.child = spawnEngine(process.execPath,
            ["--expose-gc", join(assets, "titan-browser-node-worker.mjs")], ["ignore", "pipe", "pipe", "ipc"]);
        this.drained = new Promise(resolve => child.once("close", resolve));
        child.stdout.pipe(process.stdout, { end: false });
        child.stderr.pipe(process.stderr, { end: false });
        child.on("error", error => this.monitor.fail("harness", `cannot start Node worker: ${error.message}`));
        child.on("message", message => this.monitor.control(message));
        child.on("exit", (code, signal) => {
            if (!this.closing) this.monitor.fail("harness", `Node worker exited before shutdown (${signal ?? code})`);
        });
        child.on("disconnect", () => {
            if (!this.closing) this.monitor.fail("harness", "Node worker IPC disconnected before shutdown");
        });
        config = { ...config, stdoutKind: streamKind(process.stdout), stderrKind: streamKind(process.stderr) };
        child.send({ type: "start", config }, error => { if (error && !this.closing) this.monitor.fail("harness", error.message); });
    }
    async close() {
        this.closing = true;
        const child = this.child;
        if (!child) return;
        if (!exited(child) && child.connected) child.send({ type: "shutdown" }, () => {});
        await waitExit(child, 500);
        try { await (windows ? child.retireJob() : retireGroup(child)); }
        finally {
            // close, unlike exit, follows EOF/drain of both output pipes.
            await bounded(this.drained, 1000);
        }
    }
}

class CDP {
    constructor(fail) { this.fail = fail; this.next = 0; this.pending = new Map(); }
    dispatch(text) {
        try {
            const message = JSON.parse(text);
            if (message.id !== undefined) {
                const item = this.pending.get(message.id);
                if (!item) return;
                this.pending.delete(message.id);
                if (message.error) item.reject(new Error(`${item.method}: ${message.error.message}`));
                else item.resolve(message.result ?? {});
            } else this.event?.(message);
        } catch (error) { this.fail("harness", `invalid CDP message: ${error.message}`); }
    }
    request(method, params = {}, sessionId) {
        const id = ++this.next;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject, method });
            try { this.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); }
            catch (error) { this.pending.delete(id); reject(error); }
        });
    }
    close() {
        for (const item of this.pending.values()) item.reject(new Error("CDP transport closed"));
        this.pending.clear();
        this.socket?.close();
    }
}

class ChromiumEngine {
    constructor(monitor, options, chrome) { this.monitor = monitor; this.options = options; this.chrome = chrome; }
    fail(reason) {
        if (this.closing) return;
        this.engineFailure = true;
        this.monitor.fail("harness", reason);
    }
    reportFailure() {
        if (!this.child || !this.monitor.failure ||
            (!this.engineFailure && this.monitor.failure.category !== "harness")) return;
        // Format only after shutdown/drain: pipe EOF can win before the exit
        // event or the final stderr chunk, but must not hide either diagnostic.
        diagnostic(`Chromium child status: exit code=${JSON.stringify(this.child.exitCode)}, signal=${JSON.stringify(this.child.signalCode)}`);
        diagnostic(`Chromium stderr tail:\n${this.engineLog?.trim() || "(empty)"}`);
    }
    async start(config) {
        this.server = createServer((request, response) => { this.serve(request, response, config).catch(() => { response.writeHead(404); response.end(); }); });
        await new Promise((resolve, reject) => { this.server.once("error", reject); this.server.listen(0, "127.0.0.1", resolve); });
        if (this.closing) return;
        this.origin = `http://127.0.0.1:${this.server.address().port}`;
        // An executable that has vanished since the probe fails at launch.
        const binary = await realpath(this.chrome.path).catch(() => this.chrome.path);
        const profile = await mkdtemp(join(tmpdir(), "titan-browser-"));
        if (this.closing) { await rm(profile, { recursive: true, force: true }); return; }
        this.profile = profile;
        // Keep shared-memory backing files off size-limited /dev/shm mounts.
        const args = ["--headless=new", "--disable-gpu", "--disable-dev-shm-usage",
            "--no-first-run", "--no-default-browser-check",
            "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
            `--user-data-dir=${this.profile}`];
        if (this.options.cdp === "pipe") args.push("--remote-debugging-pipe");
        else args.push("--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0");
        // Root-only act containers must opt in explicitly; ordinary runs keep the sandbox.
        if (process.getuid?.() === 0 && process.env.TITAN_BROWSER_ROOT_NO_SANDBOX === "1") args.push("--no-sandbox");
        // V8 turns the fault of an out-of-bounds Wasm access into a trap. In the
        // Linux headless shell the fault kills the page instead, so let V8 check
        // bounds in code there. Full Chrome prints the same version banner.
        if (linux && basename(binary) === "chrome-headless-shell") args.push("--disable-features=WebAssemblyTrapHandler");
        // Chromium reports a crashed page only once its core dump is written, and
        // the dump of a sandboxed page can outlast the deadline. The limit stops core
        // files. Linux ignores it for a dump handler, and Ubuntu 24.04 doesn't pass it
        // on to systemd-coredump, so the filter also leaves all memory out of the dump.
        // exec keeps both, the PID and the process group.
        const command = linux ? ["/bin/sh", "-c",
            'ulimit -S -c 0; { echo 0 > /proc/self/coredump_filter; } 2>/dev/null; exec "$0" "$@"', this.chrome.path]
            : [this.chrome.path];
        const child = this.child = spawnEngine(command[0], [...command.slice(1), ...args],
            this.options.cdp === "pipe" ? ["ignore", "ignore", "pipe", "pipe", "pipe"] : ["ignore", "ignore", "pipe"]);
        diagnostic(`Chromium ${this.chrome.version}; executable ${JSON.stringify(this.chrome.path)}; CDP ${this.options.cdp}; pid ${child.pid}; profile ${JSON.stringify(this.profile)}`);
        this.drained = new Promise(resolve => child.once("close", resolve));
        this.engineLog = "";
        child.stderr.on("data", chunk => { this.engineLog = (this.engineLog + chunk.toString()).slice(-8192); });
        child.on("error", error => this.fail(`cannot launch Chromium: ${error.message}`));
        child.on("exit", () => this.fail("Chromium exited before shutdown"));
        const cdp = this.cdp = new CDP((_category, reason) => this.fail(reason));
        if (this.options.cdp === "pipe") {
            let buffer = "";
            child.stdio[4].setEncoding("utf8");
            child.stdio[4].on("data", chunk => {
                buffer += chunk;
                let end;
                while ((end = buffer.indexOf("\0")) !== -1) {
                    const text = buffer.slice(0, end); buffer = buffer.slice(end + 1);
                    if (text) cdp.dispatch(text);
                }
            });
            for (const stream of [child.stdio[3], child.stdio[4]]) stream.on("error", error => this.fail(error.message));
            child.stdio[4].on("end", () => this.fail("CDP pipe closed before shutdown"));
            cdp.send = text => child.stdio[3].write(text + "\0");
        } else {
            let endpoint;
            let malformedSince;
            while (!this.closing && !this.monitor.failure) {
                try {
                    const text = await readFile(join(this.profile, "DevToolsActivePort"), "utf8");
                    const [port, websocketPath] = text.trim().split(/\r?\n/);
                    if (/^\d+$/.test(port) && websocketPath?.startsWith("/devtools/browser/")) {
                        endpoint = `ws://127.0.0.1:${port}${websocketPath}`;
                        break;
                    }
                    // Chromium creates the file before writing its endpoint.
                    malformedSince ??= performance.now();
                    if (performance.now() - malformedSince > 1000) {
                        throw new Error(`invalid DevToolsActivePort: ${JSON.stringify(text)}`);
                    }
                } catch (error) {
                    // Windows can expose the file before Chromium's exclusive write closes it.
                    if (error.code !== "ENOENT" && !(windows && error.code === "EBUSY")) throw error;
                }
                await delay(20);
            }
            if (!endpoint || this.closing) return;
            const socket = cdp.socket = new WebSocket(endpoint);
            socket.addEventListener("message", event => cdp.dispatch(event.data));
            socket.addEventListener("close", () => this.fail("CDP WebSocket closed before shutdown"));
            await new Promise((resolve, reject) => {
                socket.addEventListener("open", resolve, { once: true });
                socket.addEventListener("error", () => reject(new Error("cannot connect CDP WebSocket")), { once: true });
            });
            cdp.send = text => socket.send(text);
        }
        if (this.closing) return;
        cdp.event = message => this.event(message);
        const { targetId } = await cdp.request("Target.createTarget", { url: "about:blank" });
        this.target = targetId;
        const { sessionId } = await cdp.request("Target.attachToTarget", { targetId, flatten: true });
        this.session = sessionId;
        await cdp.request("Runtime.enable", {}, sessionId);
        await cdp.request("Page.enable", {}, sessionId);
        await cdp.request("Runtime.addBinding", { name: "__titanRunner" }, sessionId);
        const pageConfig = { ...config, root: this.origin + "/root/" };
        let importMapTag = "";
        if (config.importMap) {
            const browserImports = Object.create(null);
            for (const [spec, rel] of Object.entries(config.importMap)) {
                browserImports[spec] = "/root/" + rel.split("/").map(encodeURIComponent).join("/");
            }
            importMapTag = `<script type="importmap">${JSON.stringify({ imports: browserImports }).replaceAll("<", "\\u003c")}</script>`;
        }
        this.html = `<!doctype html><meta charset=utf-8><title>Titan browser runner</title>${importMapTag}<script type=module>` +
            `import { startPage } from '/sdk/titan-browser-page.mjs'; startPage(${JSON.stringify(pageConfig).replaceAll("<", "\\u003c")});</script>`;
        await cdp.request("Page.navigate", { url: this.origin + "/" }, sessionId);
        await cdp.request("Page.bringToFront", {}, sessionId);
    }
    async serve(request, response, config) {
        if (request.method !== "GET" && request.method !== "HEAD") { response.writeHead(405); response.end(); return; }
        const raw = (request.url ?? "").split("?")[0];
        const isolation = this.options.crossOriginIsolated ? {
            "Cross-Origin-Opener-Policy": "same-origin",
            "Cross-Origin-Embedder-Policy": "require-corp",
            "Cross-Origin-Resource-Policy": "same-origin",
        } : {};
        if (raw === "/") {
            response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...isolation });
            response.end(request.method === "HEAD" ? undefined : this.html ?? ""); return;
        }
        const mount = raw.startsWith("/root/") ? config.root : raw.startsWith("/sdk/") ? assets : null;
        if (!mount) throw new Error("unknown asset mount");
        const encoded = raw.slice(raw.indexOf("/", 1) + 1);
        const parts = encoded.split("/").map(decodeURIComponent);
        if (parts.some(part => !part || part === "." || part === ".." || part.includes("/") || part.includes("\\") || part.includes("\0"))) throw new Error("invalid asset path");
        const path = await realpath(join(mount, ...parts));
        if (!within(mount, path) || !(await stat(path)).isFile()) throw new Error("asset escapes mount");
        const type = path.endsWith(".wasm") ? "application/wasm" : path.endsWith(".mjs") || path.endsWith(".js") ? "text/javascript; charset=utf-8" : "application/octet-stream";
        const bytes = await readFile(path);
        response.writeHead(200, { "Content-Type": type, "Content-Length": bytes.length, "Cache-Control": "no-store", ...isolation });
        response.end(request.method === "HEAD" ? undefined : bytes);
    }
    event(message) {
        if (this.closing) return;
        if (message.method === "Runtime.bindingCalled" && message.params.name === "__titanRunner") {
            try {
                const payload = message.params.payload;
                if (!validBase64(payload)) throw new Error("invalid binding base64");
                const control = JSON.parse(Buffer.from(payload, "base64").toString("utf8"));
                if (control.type === "ready") {
                    if (this.pageReady) throw new Error("duplicate page-ready control");
                    this.pageReady = true;
                } else if (control.type === "bytes") {
                    if (!["stdout", "stderr"].includes(control.stream) || !validBase64(control.data)) throw new Error("malformed byte control");
                    process[control.stream].write(Buffer.from(control.data, "base64"));
                } else if (control.type === "gc") {
                    if (!Number.isSafeInteger(control.id) || control.id <= 0) throw new Error("malformed GC request");
                    this.collect(control.id).catch(error => this.monitor.fail("harness", error.message));
                } else this.monitor.control(control);
            } catch (error) { this.monitor.fail("harness", `malformed page control: ${error.message}`); }
        } else if (message.method === "Runtime.exceptionThrown") {
            // Once page handlers are installed they retain original error identity.
            // This path is for bootstrap failures before that private handshake.
            if (!this.pageReady) {
                const details = message.params.exceptionDetails;
                this.monitor.fail("harness", details.exception?.description ?? details.text);
            }
        } else if (["Inspector.targetCrashed", "Target.targetCrashed"].includes(message.method)) {
            this.monitor.fail("harness", "Chromium target crashed");
        }
    }
    async collect(id) {
        let error = null;
        try { await this.cdp.request("HeapProfiler.collectGarbage", {}, this.session); }
        catch (cause) { error = cause.message; }
        if (!this.closing) await this.cdp.request("Runtime.evaluate", { expression: `globalThis.__titanRunnerGc(${id},${JSON.stringify(error)})` }, this.session);
    }
    async close() {
        this.closing = true;
        let profileSafe = !windows || !this.child;
        try {
            if (this.cdp?.send) await bounded(this.cdp.request("Browser.close").catch(() => {}), 500);
            if (this.child) {
                await waitExit(this.child, 1500);
                if (windows) {
                    await this.child.retireJob();
                    profileSafe = true;
                } else {
                    try { await retireGroup(this.child); }
                    finally { await this.removeProfileProcesses(); }
                }
            }
        } finally {
            this.cdp?.close();
            // Close control fds first, but retain stderr until its final bytes and
            // the child's exit status have been observed. This wait is bounded.
            this.child?.stdio[3]?.destroy();
            this.child?.stdio[4]?.destroy();
            if (this.drained) await bounded(this.drained, 1000);
            for (const stream of this.child?.stdio ?? []) stream?.destroy?.();
            try {
                if (this.server) { this.server.closeAllConnections(); await new Promise(resolve => this.server.close(resolve)); }
            } finally {
                if (this.profile && profileSafe) {
                    await rm(this.profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
                    diagnostic(`cleanup: profile ${JSON.stringify(this.profile)} removed`);
                }
            }
        }
    }
    async removeProfileProcesses() {
        // A wrapper or detached Chrome child can outlive the launcher. Only exact
        // unique-profile matches belong to this run; never kill by executable name.
        const profileArg = `--user-data-dir=${this.profile}`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const belongs = new RegExp(`(?:^|\\s)${profileArg}(?=\\s|$)`);
        const matching = async () => {
            const { stdout } = await exec("ps", ["-axo", "pid=,args="], { timeout: 2000, maxBuffer: 4 * 1024 * 1024 });
            return stdout.split("\n").flatMap(line => {
                const match = /^\s*(\d+)\s+(.*)$/.exec(line);
                if (!match || Number(match[1]) === process.pid) return [];
                return belongs.test(match[2]) ? [Number(match[1])] : [];
            });
        };
        for (const signal of ["SIGTERM", "SIGKILL"]) {
            const pids = await matching();
            if (!pids.length) return;
            for (const pid of pids) {
                try { process.kill(pid, signal); }
                catch (error) {
                    if (error.code === "ESRCH") continue;
                    if (error.code === "EPERM" && !await hasLiveMembers(null, pid)) continue;
                    throw error;
                }
            }
            await delay(100);
        }
        if ((await matching()).length) throw new Error("Chromium profile processes survived cleanup");
    }
}

function validBase64(value) { return typeof value === "string" && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value); }

async function main() {
    let options;
    try { options = parse(process.argv.slice(2)); }
    catch (error) { diagnostic(error.message); process.stderr.write(usage); return 2; }
    if (options.help) { process.stderr.write(usage); return 0; }
    if (options.version) { diagnostic("Titan 0.7.1 browser runner (Node 26+)"); return 0; }
    const chrome = options.probe || options.engine === "chromium" ? await chromeInfo(options.chrome) : null;
    const nodeOK = Number(process.versions.node.split(".")[0]) >= 26 &&
        typeof WebAssembly.promising === "function" && typeof WebAssembly.Suspending === "function";
    const nodeReason = nodeOK ? null : "Node 26 or newer with WebAssembly JSPI is required";
    if (!nodeOK) { diagnostic(nodeReason); return 75; }
    if (options.probe) {
        process.stdout.write(JSON.stringify({ node: { path: process.execPath, version: process.version, ok: nodeOK, reason: nodeReason }, chrome }) + "\n");
        return 0;
    }
    if (chrome && !chrome.ok) { diagnostic("headless Chromium not found; set TITAN_CHROME to a Chrome executable"); return 75; }
    const file = await realpath(resolve(options.file));
    const root = await realpath(resolve(options.root ?? dirname(file)));
    if (!(await stat(root)).isDirectory() || !(await stat(file)).isFile() || !within(root, file)) throw new Error("FILE must be a regular file beneath --root");
    if (!file.endsWith(".mjs")) throw new Error("FILE must end in .mjs");
    // The imports module, like FILE, is an asset the engine loads beneath --root.
    let imports;
    if (options.imports !== undefined) {
        const module = await realpath(resolve(options.imports));
        if (!(await stat(module)).isFile() || !within(root, module) || !module.endsWith(".mjs")) {
            throw new Error("--imports must name a regular .mjs file beneath --root");
        }
        imports = relative(root, module).split(sep).join("/");
    }
    let processes;
    if (options.processes !== undefined) {
        const module = await realpath(resolve(options.processes));
        if (!(await stat(module)).isFile() || !within(root, module) || !module.endsWith(".mjs")) {
            throw new Error("--processes must name a regular .mjs file beneath --root");
        }
        processes = relative(root, module).split(sep).join("/");
    }
    let bindings;
    if (options.bindings.length > 0) {
        bindings = [];
        for (const entry of options.bindings) {
            const module = await realpath(resolve(entry));
            if (!(await stat(module)).isFile() || !within(root, module) ||
                (!module.endsWith(".mjs") && !module.endsWith(".js"))) {
                throw new Error("--bindings must name a regular .mjs or .js file beneath --root");
            }
            bindings.push(relative(root, module).split(sep).join("/"));
        }
    }
    let importMap;
    if (options.importMap !== undefined) {
        importMap = await loadImportMap(options.importMap, root);
    }
    const config = { engine: options.engine, root, file: relative(root, file).split(sep).join("/"), args: options.args,
        jsTest: options.jsTest, allowDegradedTrace: !!options.allowDegradedTrace, imports, processes, bindings, importMap };
    const monitor = new Monitor(options);
    const engine = options.engine === "node" ? new NodeEngine(monitor) : new ChromiumEngine(monitor, options, chrome);
    const interrupted = signal => monitor.fail("harness", `interrupted by ${signal}`);
    const sigint = () => interrupted("SIGINT");
    const sigterm = () => interrupted("SIGTERM");
    process.on("SIGINT", sigint); process.on("SIGTERM", sigterm);
    try {
        const starting = engine.start(config).catch(error => monitor.fail("harness", error.message));
        await Promise.race([starting, monitor.done]);
        await monitor.done;
        // Allow same-turn original-trap evidence to precede its later abort wrapper.
        await new Promise(resolve => setImmediate(resolve));
    } finally {
        monitor.stop();
        try { await engine.close(); }
        catch (error) {
            const reason = `cleanup failed: ${error.message}`;
            if (monitor.failure) diagnostic(`harness failure: ${reason}`);
            else monitor.failure = { category: "harness", reason };
        }
        engine.reportFailure?.();
        process.off("SIGINT", sigint); process.off("SIGTERM", sigterm);
    }
    return monitor.result();
}

const invokedPath = process.argv[1] && await realpath(process.argv[1]).catch(() => null);
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
    try { process.exitCode = await main(); }
    catch (error) { diagnostic(`harness failure: ${error.message}`); process.exitCode = 75; }
}
