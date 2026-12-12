// Shared host-test context and browser-page entry. No Node imports in this module.
export function relativePath(value) {
    if (typeof value !== "string" || !value || value.includes("\\") ||
        value.includes("\0") || value.startsWith("/") || /^[A-Za-z]:/.test(value)) {
        throw new Error("asset path must be relative to --root");
    }
    const parts = [];
    for (const part of value.split("/")) {
        if (!part || part === ".") continue;
        if (part === "..") {
            if (!parts.length) throw new Error("asset path escapes --root");
            parts.pop();
        } else parts.push(part);
    }
    if (!parts.length) throw new Error("asset path must name a file");
    return parts.join("/");
}

export function reason(error) {
    return error?.message === undefined ? String(error) : String(error.message);
}

export function classify(error) {
    const chain = [];
    for (let item = error; item && !chain.includes(item); item = item.cause) chain.push(item);
    if (chain.some(item => item.code === "TITAN_BROWSER_TRAP")) return "trap";
    if (chain.some(item => item.code === "TITAN_BROWSER_ABORT")) return "abort";
    if (chain.some(item => item.code === "TITAN_BROWSER_SINK")) return "sink";
    if (chain.some(item => item instanceof WebAssembly.RuntimeError)) return "trap";
    return "harness";
}

export function knownTrap(error) {
    const seen = new Set();
    for (let item = error; item && !seen.has(item); item = item.cause) {
        if (item.code === "TITAN_BROWSER_TRAP") return true;
        seen.add(item);
    }
    return false;
}

export async function normalizeProcessesManifest(raw, resolveEntry) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error("--processes module must default-export a plain object");
    }
    const out = Object.create(null);
    for (const [name, entry] of Object.entries(raw)) {
        if (typeof entry === "string" || entry instanceof URL) {
            out[name] = await resolveEntry(entry);
        } else if (entry !== null && typeof entry === "object" && entry.module !== undefined) {
            out[name] = { ...entry, module: await resolveEntry(entry.module) };
        } else {
            out[name] = entry;
        }
    }
    return out;
}

// Observation wraps the public image creator, never its private Wasm factory.
// The loader poisons first and contains observer exceptions.
export function observeImage(create, control, allowDegradedTrace = false, defaultDirectBlobBorrow = false) {
    return (options = {}) => create({
        ...options,
        ...(defaultDirectBlobBorrow && options?.directBlobBorrow === undefined ? { directBlobBorrow: true } : {}),
        requireTrace: !allowDegradedTrace,
        onEngineFailure(event) {
            try { options.onEngineFailure?.(event); }
            finally {
                // Abort/trap observations survive a caller's catch. Protocol
                // poison stays local when explicitly handled; an uncaught
                // operation rejection still follows the runner's failure path.
                if (event.kind === "abort" || event.kind === "trap") control({ type: event.kind, reason: reason(event.cause) });
            }
        },
    });
}

function byteSink(sink) {
    return chunk => {
        if (!(chunk instanceof Uint8Array)) throw new Error("output chunk must be a Uint8Array");
        return sink(chunk);
    };
}

const BINDINGS_ENVELOPE = Symbol.for("titan.browser.bindingsEnvelope");

// Unified normalization and validation across sole generated modules, custom-only
// modules (without generated composeBindings), and mixed generated + custom
// composition (including legacy default-only bindings.js without named reflection).
export function normalizeBindingsModules(modules, bindingsHost, options = { allowAmbient: true }) {
    const isMap = value => value !== null && typeof value === "object" && !Array.isArray(value);
    const mergedBindings = Object.create(null);
    const customBindingsMap = Object.create(null);
    const manifests = [];
    const required = [];
    const addBindings = (source, label, isCustom) => {
        if (source === undefined || source === null) return;
        if (!isMap(source)) throw new TypeError(`${label} bindings must be a plain object`);
        for (const [key, value] of Object.entries(source)) {
            if (key.startsWith("titan:")) throw new TypeError(`${label} binding '${key}' uses reserved 'titan:' prefix`);
            if (Object.hasOwn(mergedBindings, key)) throw new TypeError(`duplicate browser binding key '${key}'`);
            Object.defineProperty(mergedBindings, key, { value, enumerable: true, writable: true, configurable: true });
            if (isCustom) {
                Object.defineProperty(customBindingsMap, key, { value, enumerable: true, writable: true, configurable: true });
            }
        }
    };
    const addReflection = value => {
        if (value === undefined || value === null) return;
        if (Array.isArray(value)) manifests.push(...value);
        else manifests.push(value);
    };
    for (const mod of modules) {
        if (mod === null || (typeof mod !== "object" && typeof mod !== "function")) {
            throw new TypeError("--bindings module must export createGenerated() or a default bindings factory/object");
        }
        if (typeof mod.createGenerated === "function") {
            const generated = mod.createGenerated(bindingsHost, options);
            if (!isMap(generated) || !Object.hasOwn(generated, "bindings")) {
                throw new TypeError("generated bindings module createGenerated() must return { bindings, reflection, requiredCustomBindings }");
            }
            addBindings(generated.bindings, "generated", false);
            addReflection(generated.reflection);
            if (Array.isArray(generated.requiredCustomBindings)) {
                for (const name of generated.requiredCustomBindings) {
                    if (typeof name !== "string") {
                        throw new TypeError("generated requiredCustomBindings entries must be strings");
                    }
                    required.push(name);
                }
            }
        } else if (typeof mod.default === "function" || isMap(mod.default)) {
            const raw = typeof mod.default === "function" ? mod.default(bindingsHost) : mod.default;
            const namedReflection = typeof mod.createReflection === "function"
                ? mod.createReflection(bindingsHost)
                : mod.reflection;
            let customBindings = raw;
            let customReflection = namedReflection;
            if (isMap(raw) && raw[BINDINGS_ENVELOPE] === true) {
                if (namedReflection !== undefined) {
                    throw new TypeError("custom bindings module must pass reflection either inside bindingsEnvelope() or as a named export, not both");
                }
                customBindings = raw.bindings;
                customReflection = raw.reflection;
            }
            addBindings(customBindings, "custom", true);
            addReflection(customReflection);
        } else {
            throw new TypeError("--bindings module must export createGenerated() or a default bindings factory/object");
        }
    }
    for (const name of required) {
        if (!Object.hasOwn(customBindingsMap, name) || typeof customBindingsMap[name] !== "function") {
            throw new TypeError(`missing or non-function custom binding '${name}' declared in .d.ts`);
        }
    }
    return {
        bindings: modules.length > 0 ? mergedBindings : undefined,
        reflection: manifests.length === 0 ? undefined : (manifests.length === 1 ? manifests[0] : manifests),
    };
}

function createBindingsHost() {
    const controller = new AbortController();
    let root = null;
    let canvas = null;
    if (typeof document !== "undefined" && document?.body) {
        root = document.createElement("div");
        root.id = "titan-runner-root";
        canvas = document.createElement("canvas");
        canvas.width = 320;
        canvas.height = 200;
        root.appendChild(canvas);
        document.body.appendChild(root);
    }
    const cleanup = () => {
        if (!controller.signal.aborted) controller.abort();
        if (root && typeof root.remove === "function") root.remove();
    };
    return { host: { root, canvas, signal: controller.signal }, cleanup };
}

export async function execute(config, host) {
    const stdout = byteSink(host.stdout);
    const stderr = byteSink(host.stderr);
    // --imports names a module whose default export is create's `imports`.
    const imports = config.imports === undefined ? undefined : (await host.module(config.imports)).default;
    const importsModule = config.imports === undefined ? undefined : await host.url?.(config.imports);
    if (config.imports !== undefined && imports === undefined) throw new Error("--imports module must have a default export");
    const processes = config.processes === undefined ? undefined : await host.processes(config.processes);
    let bindings;
    let reflection;
    let cleanupBindings;
    if (Array.isArray(config.bindings) && config.bindings.length > 0) {
        const loaded = [];
        for (const path of config.bindings) loaded.push(await host.module(path));
        const env = createBindingsHost();
        cleanupBindings = env.cleanup;
        try {
            const normalized = normalizeBindingsModules(loaded, env.host, { allowAmbient: true });
            bindings = normalized.bindings;
            reflection = normalized.reflection;
        } catch (error) {
            cleanupBindings();
            throw error;
        }
    }
    try {
        const context = Object.freeze({
            engine: config.engine,
            args: Object.freeze([...config.args]),
            imports,
            processes,
            bindings,
            reflection,
            image: async path => Object.freeze(await host.image(relativePath(path))),
            bytes: async path => new Uint8Array(await host.bytes(relativePath(path))),
            stdout, stderr,
            assert(condition, message = "assertion failed") {
                if (!condition) throw new Error(message);
            },
            equalBytes(actual, expected, message = "byte mismatch") {
                if (!(actual instanceof Uint8Array) || !(expected instanceof Uint8Array) ||
                    actual.length !== expected.length || actual.some((byte, index) => byte !== expected[index])) {
                    throw new Error(message);
                }
            },
            tick: () => new Promise(resolve => setTimeout(resolve, 0)),
            gc: host.gc,
        });
        if (config.jsTest) {
            const module = await host.module(config.file);
            if (typeof module.run !== "function") throw new Error("JS test module must export run(context)");
            let result;
            try { result = await module.run(context); }
            catch (error) {
                const category = classify(error);
                if (category !== "harness" || error?.code?.startsWith("TITAN_BROWSER_")) throw error;
                host.control({ type: "complete", kind: "host-test", status: 1, reason: reason(error) });
                return;
            }
            if (result !== undefined) throw new Error("JS test run(context) must return undefined");
            host.control({ type: "complete", kind: "host-test", status: 0 });
            return;
        }
        const { create, locateFile } = await context.image(config.file);
        const createOptions = {
            stdout, stderr, locateFile, imports, importsModule, processes,
            stdoutKind: config.stdoutKind, stderrKind: config.stderrKind,
        };
        if (bindings !== undefined) createOptions.bindings = bindings;
        if (reflection !== undefined) createOptions.reflection = reflection;
        const instance = create(createOptions);
        try {
            try { await instance.initialize(); }
            catch (error) {
                if (error?.code !== "TITAN_BROWSER_TITAN") throw error;
            }
            const result = await instance.run(config.args);
            // Disposal is part of quiescence, never a cancellation mechanism.
            await instance.dispose();
            host.control({ type: "complete", kind: result.kind, status: result.status });
        } catch (error) {
            // Fatal disposal may drop broken Wasm without waiting for its promised entry.
            try { await instance.dispose(); } catch { /* The original failure wins. */ }
            throw error;
        }
    } finally {
        cleanupBindings?.();
    }
}

function base64(bytes) {
    let text = "";
    for (let offset = 0; offset < bytes.length; offset += 16384) {
        text += String.fromCharCode(...bytes.subarray(offset, offset + 16384));
    }
    return btoa(text);
}

export async function startPage(config) {
    const send = message => globalThis.__titanRunner(base64(new TextEncoder().encode(JSON.stringify(message))));
    const failure = (category, error, terminal = false) =>
        send({ type: "failure", category, reason: reason(error), knownTrap: knownTrap(error), terminal });
    addEventListener("error", event => {
        failure(classify(event.error), event.error ?? event.message);
        event.preventDefault();
    });
    addEventListener("unhandledrejection", event => {
        failure("unhandled", event.reason);
        event.preventDefault();
    });
    send({ type: "ready" });
    const gcWaiters = new Map();
    let gcId = 0;
    globalThis.__titanRunnerGc = (id, error) => {
        const waiter = gcWaiters.get(id);
        if (!waiter) return;
        gcWaiters.delete(id);
        if (error) waiter.reject(new Error(error));
        else waiter.resolve();
    };
    const url = path => config.root + relativePath(path).split("/").map(encodeURIComponent).join("/");
    const images = new Map();
    const wrappers = new WeakMap();
    const host = {
        stdout: chunk => send({ type: "bytes", stream: "stdout", data: base64(chunk) }),
        stderr: chunk => send({ type: "bytes", stream: "stderr", data: base64(chunk) }),
        control: send,
        module: path => import(url(path)),
        async processes(path) {
            const manifestUrl = url(path);
            const mod = await import(manifestUrl);
            return normalizeProcessesManifest(mod.default, specifier => {
                if (specifier instanceof URL) specifier = specifier.href;
                if (typeof specifier !== "string" || !specifier || specifier.includes("\0")) return specifier;
                const resolved = new URL(specifier, manifestUrl).href;
                if (!resolved.startsWith(config.root)) throw new Error("process path escapes --root");
                return resolved;
            });
        },
        url: path => url(path),
        image(path) {
            if (!images.has(path)) images.set(path, import(url(path)).then(module => {
                if (typeof module.default !== "function") throw new Error("image must export a default create function");
                if (!wrappers.has(module.default)) wrappers.set(module.default,
                    observeImage(module.default, send, config.allowDegradedTrace, true));
                return Object.freeze({
                    create: wrappers.get(module.default),
                    compile: typeof module.compile === "function" ? module.compile : undefined,
                    locateFile: name => new URL(name.split("/").map(encodeURIComponent).join("/"), url(path)).href,
                });
            }));
            return images.get(path);
        },
        async bytes(path) {
            const response = await fetch(url(path));
            if (!response.ok) throw new Error(`cannot read asset ${path}: HTTP ${response.status}`);
            return new Uint8Array(await response.arrayBuffer());
        },
        gc: () => new Promise((resolve, reject) => {
            const id = ++gcId;
            gcWaiters.set(id, { resolve, reject });
            send({ type: "gc", id });
        }),
    };
    // Do not await this in CDP: a CPU-bound Wasm loop must not block its supervisor.
    execute(config, host).catch(error => failure(classify(error), error, true));
}
