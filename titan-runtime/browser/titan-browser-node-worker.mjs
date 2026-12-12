import { lstat, readFile, readlink, realpath } from "node:fs/promises";
import { registerHooks } from "node:module";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { classify, execute, knownTrap, normalizeProcessesManifest, observeImage, reason, relativePath } from "./titan-browser-page.mjs";

const control = message => process.send?.(message);
const failure = (error, terminal = false) =>
    control({ type: "failure", category: classify(error), reason: reason(error), knownTrap: knownTrap(error), terminal });
process.on("uncaughtException", error => failure(error));
process.on("unhandledRejection", error => control({ type: "failure", category: "unhandled", reason: reason(error) }));

// IPC keeps the worker alive even if an unfinished image has no live JS handles.
process.on("message", message => {
    if (message?.type === "shutdown") {
        process.stdout.write("", () => process.stderr.write("", () => process.exit(0)));
    } else if (message?.type === "start") {
        run(message.config).catch(error => failure(error, true));
    } else {
        control({ type: "failure", category: "harness", reason: "invalid supervisor command" });
    }
});

async function run(config) {
    const root = await realpath(config.root);
    async function asset(path) {
        const file = await realpath(resolve(root, ...relativePath(path).split("/")));
        const rel = relative(root, file);
        if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) throw new Error("asset path escapes --root");
        return file;
    }
    const images = new Map();
    const wrappers = new WeakMap();
    const host = {
        stdout: chunk => { process.stdout.write(Buffer.from(chunk)); },
        stderr: chunk => { process.stderr.write(Buffer.from(chunk)); },
        control,
        module: async path => import(pathToFileURL(await asset(path)).href),
        async processes(path) {
            const manifestFile = await asset(path);
            const baseDir = dirname(manifestFile);
            const mod = await import(pathToFileURL(manifestFile).href);
            const containPath = async targetPath => {
                let current = resolve(targetPath);
                const tail = [];
                let hops = 0;
                while (true) {
                    try {
                        const real = await realpath(current);
                        const finalPath = tail.length ? resolve(real, ...tail.reverse()) : real;
                        const rel = relative(root, finalPath);
                        if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) {
                            throw new Error("process path escapes --root");
                        }
                        return finalPath;
                    } catch (error) {
                        if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") throw error;
                        let isLink = false;
                        try { isLink = (await lstat(current)).isSymbolicLink(); } catch { /* Missing segment. */ }
                        if (isLink) {
                            if (++hops > 40) throw new Error("process path escapes --root");
                            current = resolve(dirname(current), await readlink(current));
                            continue;
                        }
                        const parent = dirname(current);
                        if (parent === current) throw new Error("process path escapes --root");
                        tail.push(basename(current));
                        current = parent;
                    }
                }
            };
            return normalizeProcessesManifest(mod.default, async specifier => {
                if (specifier instanceof URL) specifier = specifier.href;
                if (typeof specifier !== "string" || !specifier || specifier.includes("\0")) return specifier;
                if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(specifier) && !specifier.startsWith("file:")) {
                    throw new Error("process path escapes --root");
                }
                const targetPath = specifier.startsWith("file:") ? fileURLToPath(specifier) : resolve(baseDir, specifier);
                return pathToFileURL(await containPath(targetPath)).href;
            });
        },
        url: async path => pathToFileURL(await asset(path)).href,
        image(path) {
            if (!images.has(path)) images.set(path, (async () => {
                const file = await asset(path);
                const module = await import(pathToFileURL(file).href);
                if (typeof module.default !== "function") throw new Error("image must export a default create function");
                if (!wrappers.has(module.default)) wrappers.set(module.default,
                    observeImage(module.default, control, config.allowDegradedTrace));
                return Object.freeze({
                    create: wrappers.get(module.default),
                    compile: typeof module.compile === "function" ? module.compile : undefined,
                    locateFile: name => resolve(dirname(file), name),
                });
            })());
            return images.get(path);
        },
        bytes: async path => new Uint8Array(await readFile(await asset(path))),
        async gc() {
            if (typeof globalThis.gc !== "function") throw new Error("Node garbage collection is unavailable");
            globalThis.gc();
        },
    };
    let importHooks;
    if (config.importMap && typeof config.importMap === "object") {
        const mappedImports = new Map();
        for (const [spec, rel] of Object.entries(config.importMap)) {
            mappedImports.set(spec, pathToFileURL(await asset(rel)).href);
        }
        importHooks = registerHooks({
            resolve(specifier, context, nextResolve) {
                const mapped = mappedImports.get(specifier);
                if (mapped !== undefined) return { url: mapped, shortCircuit: true };
                return nextResolve(specifier, context);
            },
        });
    }
    try {
        await execute(config, host);
    } finally {
        importHooks?.deregister?.();
    }
}
